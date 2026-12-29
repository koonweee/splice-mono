import { z } from 'zod';
import { CryptoAccountType } from '../types/AccountType';
import type { Account } from '../types/Account';
import { BankLinkStatusEnum } from '../types/BankLink';
import { BankLinkHealthSchema } from '../types/BankLinkHealth';

/** Recorded successful imports, never inferred from transaction activity dates. */
export interface AccountHealthEvidence {
  accountId: string;
  lastBalanceSyncAt: Date | null;
  lastTransactionsSyncAt: Date | null;
  lastHoldingsSyncAt: Date | null;
  lastInvestmentActivitySyncAt: Date | null;
}

const Timestamp = z.string().datetime().nullable();
export const ConnectionHealthOutputSchema = z.object({
  connectionId: z.string().nullable(),
  provider: z.string().nullable(),
  status: BankLinkStatusEnum.nullable(),
  state: z.enum(['healthy', 'needs_attention', 'unknown', 'manual']),
  reason: z
    .enum([
      'accounts_missing',
      'login_required',
      'consent_required',
      'check_failed',
      'status_error',
      'check_stale',
      'not_checked',
      'missing_link',
    ])
    .nullable(),
  checkedAt: Timestamp,
  statusChangedAt: Timestamp,
  lastImportedAt: Timestamp,
  providerUpdates: BankLinkHealthSchema.shape.providerUpdates,
});

export const FreshnessOutputSchema = z.object({
  state: z.enum(['fresh', 'stale', 'unknown', 'manual', 'not_applicable']),
  lastRecordedAt: Timestamp,
  lastSuccessfulImportAt: Timestamp,
  providerLastSuccessfulUpdateAt: Timestamp,
  providerLastFailedUpdateAt: Timestamp,
  staleAfterHours: z.number().positive().nullable(),
  reason: z.string().nullable(),
});
const DataProductSchema = z.enum([
  'balance',
  'transactions',
  'investmentHoldings',
  'investmentActivity',
]);
export type DataProduct = z.infer<typeof DataProductSchema>;
export const AccountDataHealthSchema = z.object({
  accountId: z.string(),
  accountName: z.string(),
  institutionName: z.string().nullable(),
  connection: ConnectionHealthOutputSchema,
  balance: FreshnessOutputSchema,
  transactions: FreshnessOutputSchema,
  investmentHoldings: FreshnessOutputSchema,
  investmentActivity: FreshnessOutputSchema,
});
export type AccountDataHealth = z.infer<typeof AccountDataHealthSchema>;
type Freshness = z.infer<typeof FreshnessOutputSchema>;
type Connection = z.infer<typeof ConnectionHealthOutputSchema>;
export const DataHealthWarningSchema = z.object({
  code: z.enum([
    'connection_needs_attention',
    'connection_health_unknown',
    'data_stale',
    'data_freshness_unknown',
    'health_unavailable',
  ]),
  product: DataProductSchema.nullable(),
  connectionId: z.string().nullable(),
  institutionName: z.string().nullable(),
  accountIds: z.array(z.string()),
  message: z.string(),
});
export type DataHealthWarning = z.infer<typeof DataHealthWarningSchema>;
export const DataHealthNoticeSchema = z.object({
  asOf: z.string().datetime(),
  warnings: z.array(DataHealthWarningSchema),
  limitation: z.string(),
});
export const DataHealthOutputSchema = DataHealthNoticeSchema.extend({
  institutions: z.array(
    z.object({
      institutionName: z.string().nullable(),
      connections: z.array(
        z.object({
          connection: ConnectionHealthOutputSchema,
          accounts: z.array(AccountDataHealthSchema),
        }),
      ),
    }),
  ),
});
export type DataHealth = z.infer<typeof DataHealthOutputSchema>;

const HOUR = 60 * 60 * 1000;
const HEALTH_CHECK_MAX_AGE_HOURS = 48;
const PLAID_BALANCE_AND_TRANSACTION_HOURS = 72;
const PLAID_INVESTMENT_HOURS = 120;
const CRYPTO_BALANCE_HOURS = 3;

function iso(date?: Date | string | null): string | null {
  if (!date) return null;
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function ageHours(value: string, now: Date): number {
  return Math.max(0, (now.getTime() - Date.parse(value)) / HOUR);
}

function buildConnection(account: Account, now: Date): Connection {
  const link = account.bankLink;
  if (!link) {
    const manual = !account.bankLinkId && !account.externalAccountId;
    return {
      connectionId: account.bankLinkId ?? null,
      provider: null,
      status: null,
      state: manual ? 'manual' : 'unknown',
      reason: manual ? null : 'missing_link',
      checkedAt: null,
      statusChangedAt: null,
      lastImportedAt: null,
      providerUpdates: [],
    };
  }
  const health = link.health;
  const checkedAt = iso(health?.checkedAt);
  // Do not expose provider authentication, arbitrary error bodies or account IDs.
  const providerUpdates = (health?.providerUpdates ?? []).map((update) => ({
    product: update.product,
    lastSuccessfulUpdateAt: iso(update.lastSuccessfulUpdateAt),
    lastFailedUpdateAt: iso(update.lastFailedUpdateAt),
  }));
  const common = {
    connectionId: link.id ?? account.bankLinkId ?? null,
    provider: link.providerName ?? null,
    status: link.status ?? null,
    checkedAt,
    statusChangedAt: iso(link.statusDate),
    lastImportedAt: iso(health?.lastImportedAt),
    providerUpdates,
  };
  if (link.status === 'ERROR' || link.status === 'PENDING_REAUTH') {
    const reason = health?.state === 'needs_attention' ? health.reason : null;
    return {
      ...common,
      state: 'needs_attention',
      reason: reason ?? 'status_error',
    };
  }
  if (health?.state === 'needs_attention')
    return { ...common, state: 'needs_attention', reason: health.reason };
  if (!checkedAt) return { ...common, state: 'unknown', reason: 'not_checked' };
  if (ageHours(checkedAt, now) > HEALTH_CHECK_MAX_AGE_HOURS)
    return { ...common, state: 'unknown', reason: 'check_stale' };
  if (health?.state === 'healthy' && link.status === 'OK')
    return { ...common, state: 'healthy', reason: null };
  return {
    ...common,
    state: 'unknown',
    reason: health?.reason ?? 'not_checked',
  };
}

function freshness(
  now: Date,
  options: {
    applicable: boolean;
    manual: boolean;
    lastRecordedAt?: string | null;
    lastSuccessfulImportAt?: string | null;
    providerUpdate?: Connection['providerUpdates'][number];
    expectsProviderUpdate?: boolean;
    staleAfterHours?: number;
    // A quiet transaction feed does not need an import for every provider check.
    webhookActivity?: boolean;
  },
): Freshness {
  const importedAt = options.lastSuccessfulImportAt ?? null;
  const success = options.providerUpdate?.lastSuccessfulUpdateAt ?? null;
  const failure = options.providerUpdate?.lastFailedUpdateAt ?? null;
  const threshold = options.staleAfterHours ?? null;
  const common = {
    lastRecordedAt: options.lastRecordedAt ?? importedAt,
    lastSuccessfulImportAt: importedAt,
    providerLastSuccessfulUpdateAt: success,
    providerLastFailedUpdateAt: failure,
    staleAfterHours: threshold,
  };
  if (!options.applicable)
    return { ...common, state: 'not_applicable', reason: null };
  if (options.manual)
    return { ...common, state: 'manual', reason: 'not_automatically_synced' };
  if (!threshold)
    return { ...common, state: 'unknown', reason: 'provider_cadence_unknown' };
  if (failure && (!success || failure > success))
    return {
      ...common,
      state: 'unknown',
      reason: 'latest_provider_update_failed',
    };
  if (success && ageHours(success, now) > threshold)
    return { ...common, state: 'stale', reason: 'provider_update_old' };
  if (!importedAt) {
    return {
      ...common,
      state: 'unknown',
      reason: 'no_successful_import_recorded',
    };
  }
  // For webhooks, an old import is only stale when a newer provider result
  // has been waiting beyond the tolerance. Zero changes is not a failure.
  if (options.webhookActivity) {
    if (!success)
      return { ...common, state: 'unknown', reason: 'provider_update_unknown' };
    if (Date.parse(success) - Date.parse(importedAt) > threshold * HOUR)
      return { ...common, state: 'unknown', reason: 'possible_import_lag' };
  } else if (ageHours(importedAt, now) > threshold) {
    return { ...common, state: 'stale', reason: 'successful_import_old' };
  }
  if (options.expectsProviderUpdate && !success)
    return { ...common, state: 'unknown', reason: 'provider_update_unknown' };
  return { ...common, state: 'fresh', reason: null };
}

export function buildAccountDataHealth(
  account: Account,
  evidence: AccountHealthEvidence | undefined,
  now: Date,
): AccountDataHealth {
  const connection = buildConnection(account, now);
  const investment = ['investment', 'brokerage'].includes(account.type);
  const crypto = account.type === CryptoAccountType.CRYPTO_WALLET;
  const manual = connection.state === 'manual';
  const plaid = connection.provider === 'plaid';
  const lastRecordedAt = iso(account.syncedAt);
  const providerTx = connection.providerUpdates.find(
    (update) => update.product === 'transactions',
  );
  const providerInvestments = connection.providerUpdates.find(
    (update) => update.product === 'investments',
  );
  const balanceThreshold =
    crypto && connection.provider === 'crypto'
      ? CRYPTO_BALANCE_HOURS
      : plaid
        ? investment
          ? PLAID_INVESTMENT_HOURS
          : PLAID_BALANCE_AND_TRANSACTION_HOURS
        : undefined;

  return {
    accountId: account.id,
    accountName: account.customName ?? account.name ?? 'Account',
    institutionName: account.bankLink?.institutionName ?? null,
    connection,
    balance: freshness(now, {
      applicable: true,
      manual,
      lastRecordedAt,
      lastSuccessfulImportAt: iso(evidence?.lastBalanceSyncAt),
      staleAfterHours: balanceThreshold,
    }),
    transactions: freshness(now, {
      applicable: !investment && !crypto,
      manual,
      lastSuccessfulImportAt: iso(evidence?.lastTransactionsSyncAt),
      providerUpdate: providerTx,
      expectsProviderUpdate: true,
      staleAfterHours: plaid ? PLAID_BALANCE_AND_TRANSACTION_HOURS : undefined,
      webhookActivity: true,
    }),
    investmentHoldings: freshness(now, {
      applicable: investment,
      manual,
      lastSuccessfulImportAt: iso(evidence?.lastHoldingsSyncAt),
      providerUpdate: providerInvestments,
      expectsProviderUpdate: true,
      staleAfterHours: plaid ? PLAID_INVESTMENT_HOURS : undefined,
    }),
    investmentActivity: freshness(now, {
      applicable: investment,
      manual,
      lastSuccessfulImportAt: iso(evidence?.lastInvestmentActivitySyncAt),
      providerUpdate: providerInvestments,
      expectsProviderUpdate: true,
      staleAfterHours: plaid ? PLAID_INVESTMENT_HOURS : undefined,
      webhookActivity: true,
    }),
  };
}

const PRODUCTS: DataProduct[] = [
  'balance',
  'transactions',
  'investmentHoldings',
  'investmentActivity',
];
const LABELS: Record<DataProduct, string> = {
  balance: 'Balance',
  transactions: 'Banking transactions',
  investmentHoldings: 'Investment holdings',
  investmentActivity: 'Investment activity',
};
export const DATA_HEALTH_LIMITATION =
  'Current recorded health and freshness, not a guarantee of provider completeness or historical coverage. Manual accounts are not monitored for automatic freshness. Provider update time and successful local import time are separate; quiet transaction feeds are not disconnected.';

export function dataHealthNotice(
  accounts: AccountDataHealth[],
  now: Date,
  products: DataProduct[] = PRODUCTS,
): z.infer<typeof DataHealthNoticeSchema> {
  const warnings = new Map<string, DataHealthWarning>();
  const add = (
    account: AccountDataHealth,
    code: DataHealthWarning['code'],
    product: DataProduct | null,
    message: string,
  ) => {
    // Balance/holdings evidence is per account; transaction delivery and
    // connection evidence are shared across a connection.
    const group =
      product === 'balance' || product === 'investmentHoldings'
        ? account.accountId
        : (account.connection.connectionId ?? account.accountId);
    const key = JSON.stringify([code, product, group, message]);
    const existing = warnings.get(key);
    if (existing) existing.accountIds.push(account.accountId);
    else
      warnings.set(key, {
        code,
        product,
        connectionId: account.connection.connectionId,
        institutionName: account.institutionName,
        accountIds: [account.accountId],
        message,
      });
  };
  for (const account of accounts) {
    const relevant = products.filter(
      (product) => account[product].state !== 'not_applicable',
    );
    if (!relevant.length) continue;
    const connection = account.connection;
    if (connection.state === 'needs_attention')
      add(
        account,
        'connection_needs_attention',
        null,
        'Connection needs attention: ' + (connection.reason ?? 'status_error'),
      );
    else if (connection.state === 'unknown' && connection.provider !== 'crypto')
      add(
        account,
        'connection_health_unknown',
        null,
        'Connection health unverified: ' + (connection.reason ?? 'not_checked'),
      );
    for (const product of relevant) {
      const period = account[product];
      if (period.state !== 'stale' && period.state !== 'unknown') continue;
      add(
        account,
        period.state === 'stale' ? 'data_stale' : 'data_freshness_unknown',
        product,
        LABELS[product] + ': ' + (period.reason ?? period.state),
      );
    }
  }
  return {
    asOf: now.toISOString(),
    warnings: [...warnings.values()],
    limitation: DATA_HEALTH_LIMITATION,
  };
}

export function summarizeDataHealth(
  accounts: AccountDataHealth[],
  now: Date,
): DataHealth {
  const institutions: DataHealth['institutions'] = [];
  for (const account of accounts) {
    let institution = institutions.find(
      (row) => row.institutionName === account.institutionName,
    );
    if (!institution) {
      institution = {
        institutionName: account.institutionName,
        connections: [],
      };
      institutions.push(institution);
    }
    let connection = institution.connections.find(
      (row) =>
        row.connection.connectionId === account.connection.connectionId &&
        row.connection.state === account.connection.state,
    );
    if (!connection) {
      connection = { connection: account.connection, accounts: [] };
      institution.connections.push(connection);
    }
    connection.accounts.push(account);
  }
  return { ...dataHealthNotice(accounts, now), institutions };
}
