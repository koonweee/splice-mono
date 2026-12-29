import { CurrencyConversionService } from '../currency-exchange/currency-conversion.service';
import { fxRequestKey } from '../currency-exchange/currency-exchange.service';
import { buildBalanceWithConversion } from '../balance-query/balance-projection';
import type { RateWithSource } from '../types/ExchangeRate';
import { calculateEffectiveBalance } from '../common/effective-balance';
import { BadRequestException, Injectable } from '@nestjs/common';
import {
  formatAccountLabel,
  getAccountGrouping,
  getAccountGroupingLabel,
  type AccountGrouping,
} from './account-labels';
import { AccountService } from './account.service';
import {
  type AccountDataHealth,
  type DataHealth,
  type DataProduct,
  buildAccountDataHealth,
  dataHealthNotice,
  summarizeDataHealth,
} from './data-health';
import type { Account } from '../types/Account';
import type { SerializedMoneyWithSign } from '../types/MoneyWithSign';

export interface AccountsSurfaceAccount {
  id: string;
  name: string | null;
  displayName: string;
  type: string;
  typeLabel: string;
  subType: string | null;
  subTypeLabel: string | null;
  grouping: AccountGrouping;
  groupingLabel: string;
  institutionName: string | null;
  manualBalanceEditable: boolean;
  balance: SerializedMoneyWithSign;
  currentBalance: SerializedMoneyWithSign;
  expectedValuePercent: string;
  expectedTaxPercent: string;
  reportingBalance: SerializedMoneyWithSign | null;
  exchangeRate: RateWithSource | null;
  reportingCoverage: 'available' | 'missing_fx';
  dataHealth: AccountDataHealth;
}

export interface AccountsSurfaceSnapshot {
  matchedCount: number;
  truncated: boolean;
  accounts: AccountsSurfaceAccount[];
  reportingCurrency: string;
  fxReferenceDate: string;
  dateBasis: 'current_account_record_with_UTC_date_FX';
  dataHealth: ReturnType<typeof dataHealthNotice>;
}

@Injectable()
export class AccountsSurfaceService {
  constructor(
    private readonly accountService: AccountService,
    private readonly conversion: CurrencyConversionService,
  ) {}

  async findAll(userId: string): Promise<Account[]> {
    return this.accountService.findAll(userId);
  }

  async findOne(id: string, userId: string): Promise<Account | null> {
    return this.accountService.findOne(id, userId);
  }

  private async accountHealth(
    userId: string,
    accounts: Account[],
    now: Date,
  ): Promise<AccountDataHealth[]> {
    const evidence = await this.accountService.getDataHealthEvidence(
      userId,
      accounts.map((account) => account.id),
    );
    const byAccount = new Map(evidence.map((row) => [row.accountId, row]));
    return accounts.map((account) =>
      buildAccountDataHealth(account, byAccount.get(account.id), now),
    );
  }

  async getDataHealth(
    userId: string,
    accountIds?: string[],
  ): Promise<DataHealth> {
    const accounts = (await this.findAll(userId)).filter(
      (account) => !accountIds || accountIds.includes(account.id),
    );
    if (
      accountIds?.some((id) => !accounts.some((account) => account.id === id))
    ) {
      throw new BadRequestException('A requested account is unavailable');
    }
    const now = new Date();
    return summarizeDataHealth(
      await this.accountHealth(userId, accounts, now),
      now,
    );
  }

  async getDataHealthNotice(
    userId: string,
    products: DataProduct[],
    accountIds?: string[],
  ): Promise<ReturnType<typeof dataHealthNotice>> {
    const accounts = (await this.findAll(userId)).filter(
      (account) => !accountIds || accountIds.includes(account.id),
    );
    const now = new Date();
    return dataHealthNotice(
      await this.accountHealth(userId, accounts, now),
      now,
      products,
    );
  }

  async getAccountsSnapshot(userId: string): Promise<AccountsSurfaceSnapshot> {
    const accounts = await this.findAll(userId);
    const now = new Date();
    const health = await this.accountHealth(userId, accounts, now);
    const healthByAccount = new Map(health.map((row) => [row.accountId, row]));

    const reportingCurrency =
      await this.conversion.getPreferredCurrency(userId);
    const fxReferenceDate = now.toISOString().slice(0, 10);
    const requests = accounts
      .filter(
        (account) =>
          account.currentBalance.money.currency !== reportingCurrency &&
          account.currentBalance.money.amount !== '0',
      )
      .map((account) => ({
        baseCurrency: account.currentBalance.money.currency,
        targetCurrency: reportingCurrency,
        requestedDate: fxReferenceDate,
      }));
    const resolved = await this.conversion.getResolvedRates(
      requests,
      undefined,
      { allowMissing: true },
    );
    return {
      reportingCurrency,
      fxReferenceDate,
      dateBasis: 'current_account_record_with_UTC_date_FX',
      dataHealth: dataHealthNotice(health, now),
      matchedCount: accounts.length,
      truncated: false,
      accounts: accounts.map((account) => {
        const rate = resolved.get(
          fxRequestKey({
            baseCurrency: account.currentBalance.money.currency,
            targetCurrency: reportingCurrency,
            requestedDate: fxReferenceDate,
          }),
        );
        const missing =
          account.currentBalance.money.currency !== reportingCurrency &&
          account.currentBalance.money.amount !== '0' &&
          !rate;
        const converted = missing
          ? null
          : buildBalanceWithConversion(
              calculateEffectiveBalance(account.currentBalance, account),
              reportingCurrency,
              rate
                ? new Map([
                    [`${rate.baseCurrency}:${rate.targetCurrency}`, rate],
                  ])
                : undefined,
              fxReferenceDate,
            );
        return {
          ...this.toSurfaceAccount(account),
          dataHealth: healthByAccount.get(account.id)!,
          reportingBalance: converted?.reportingBalance ?? null,
          exchangeRate: converted?.exchangeRate ?? null,
          reportingCoverage: missing
            ? ('missing_fx' as const)
            : ('available' as const),
        };
      }),
    };
  }

  private toSurfaceAccount(
    account: Account,
  ): Omit<
    AccountsSurfaceAccount,
    'reportingBalance' | 'exchangeRate' | 'reportingCoverage' | 'dataHealth'
  > {
    const grouping = getAccountGrouping(String(account.type));
    const balance = calculateEffectiveBalance(account.currentBalance, account);

    return {
      id: account.id,
      name: account.name,
      displayName: account.customName ?? account.name ?? 'Account',
      type: String(account.type),
      typeLabel: formatAccountLabel(String(account.type)),
      subType: account.subType ?? null,
      subTypeLabel: account.subType
        ? formatAccountLabel(String(account.subType))
        : null,
      grouping,
      groupingLabel: getAccountGroupingLabel(grouping),
      institutionName: account.bankLink?.institutionName ?? null,
      manualBalanceEditable:
        !account.bankLinkId &&
        !account.externalAccountId &&
        !account.archivedAt &&
        account.valuationMode === 'balance',
      balance,
      currentBalance: account.currentBalance,
      expectedValuePercent: account.expectedValuePercent ?? '100',
      expectedTaxPercent: account.expectedTaxPercent ?? '0',
    };
  }
}
