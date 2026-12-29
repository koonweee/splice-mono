import { AccountType } from 'plaid';
import { CryptoAccountType } from '../../src/types/AccountType';
import {
  buildAccountDataHealth,
  dataHealthNotice,
  summarizeDataHealth,
  type AccountHealthEvidence,
} from '../../src/account/data-health';
import type { Account } from '../../src/types/Account';

const now = new Date('2026-12-29T07:00:00Z');
const hoursAgo = (hours: number) =>
  new Date(now.getTime() - hours * 60 * 60 * 1000);
const fixtures = (
  overrides: Partial<Account> = {},
  linkOverrides: Partial<NonNullable<Account['bankLink']>> = {},
): Account =>
  ({
    id: 'checking',
    name: 'SoFi Checking',
    type: 'depository',
    syncedAt: hoursAgo(1),
    bankLinkId: 'link-1',
    bankLink: {
      id: 'link-1',
      providerName: 'plaid',
      institutionName: 'SoFi',
      status: 'OK',
      statusDate: hoursAgo(24),
      health: {
        state: 'healthy',
        reason: null,
        message: 'Accessible',
        checkedAt: hoursAgo(1).toISOString(),
        lastImportedAt: hoursAgo(1).toISOString(),
        providerUpdates: [
          {
            product: 'transactions',
            lastSuccessfulUpdateAt: hoursAgo(1).toISOString(),
            lastFailedUpdateAt: null,
          },
          {
            product: 'investments',
            lastSuccessfulUpdateAt: hoursAgo(1).toISOString(),
            lastFailedUpdateAt: null,
          },
        ],
      },
      statusBody: { internalSecret: 'must not leak' },
      ...linkOverrides,
    },
    ...overrides,
  }) as Account;

const evidence = (
  overrides: Partial<AccountHealthEvidence> = {},
): AccountHealthEvidence => ({
  accountId: 'checking',
  lastBalanceSyncAt: hoursAgo(1),
  lastTransactionsSyncAt: hoursAgo(1),
  lastHoldingsSyncAt: hoursAgo(1),
  lastInvestmentActivitySyncAt: hoursAgo(1),
  ...overrides,
});

describe('MCP data health', () => {
  it('separates stale balances (even with a newer record) from healthy access', () => {
    const result = buildAccountDataHealth(
      fixtures(),
      evidence({ lastBalanceSyncAt: hoursAgo(110) }),
      now,
    );
    expect(result.connection.state).toBe('healthy');
    expect(result.balance).toMatchObject({
      state: 'stale',
      reason: 'successful_import_old',
      lastRecordedAt: hoursAgo(1).toISOString(),
      lastSuccessfulImportAt: hoursAgo(110).toISOString(),
    });
    expect(result.transactions.state).toBe('fresh');
    expect(result.investmentActivity.state).toBe('not_applicable');
    expect(JSON.stringify(result)).not.toContain('must not leak');
    expect(dataHealthNotice([result], now, ['transactions']).warnings).toEqual(
      [],
    );
    expect(dataHealthNotice([result], now, ['balance']).warnings).toEqual([
      expect.objectContaining({ code: 'data_stale', product: 'balance' }),
    ]);
  });

  it('keeps missing local sync evidence unknown and does not call quiet accounts broken', () => {
    const older = buildAccountDataHealth(
      fixtures(),
      evidence({ lastTransactionsSyncAt: hoursAgo(200) }),
      now,
    );
    expect(older.connection.state).toBe('healthy');
    expect(older.transactions).toMatchObject({
      state: 'unknown',
      reason: 'possible_import_lag',
    });
    const legacy = buildAccountDataHealth(
      fixtures(),
      evidence({ lastTransactionsSyncAt: null, lastBalanceSyncAt: null }),
      now,
    );
    expect(legacy.transactions.reason).toBe('no_successful_import_recorded');
    expect(legacy.balance.reason).toBe('no_successful_import_recorded');
  });

  it('allows manual records, unsupported products and crypto hourly thresholds', () => {
    const manual = buildAccountDataHealth(
      fixtures({ bankLinkId: null, bankLink: null, externalAccountId: null }),
      undefined,
      now,
    );
    expect(manual.connection.state).toBe('manual');
    expect(manual.balance.state).toBe('manual');
    expect(dataHealthNotice([manual], now).warnings).toEqual([]);
    const crypto = buildAccountDataHealth(
      fixtures(
        { type: CryptoAccountType.CRYPTO_WALLET },
        { providerName: 'crypto', health: null },
      ),
      evidence({ lastBalanceSyncAt: hoursAgo(4) }),
      now,
    );
    expect(crypto.balance.state).toBe('stale');
    expect(crypto.transactions.state).toBe('not_applicable');
    expect(dataHealthNotice([crypto], now).warnings).toHaveLength(1);
  });

  it('reports connection attention independently, grouped and deduplicated by link', () => {
    const broken = buildAccountDataHealth(
      fixtures({}, { status: 'PENDING_REAUTH' }),
      evidence(),
      now,
    );
    const second = { ...broken, accountId: 'savings' };
    const result = summarizeDataHealth([broken, second], now);
    expect(result.institutions[0].connections).toHaveLength(1);
    expect(result.institutions[0].connections[0].accounts).toHaveLength(2);
    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: 'connection_needs_attention',
        accountIds: ['checking', 'savings'],
      }),
    ]);
  });

  it('distinguishes funds positions from activity and tolerates a market holiday', () => {
    const result = buildAccountDataHealth(
      fixtures({ type: AccountType.Investment }),
      evidence({
        lastHoldingsSyncAt: hoursAgo(110),
        lastInvestmentActivitySyncAt: null,
      }),
      now,
    );
    expect(result.balance.state).toBe('fresh');
    expect(result.transactions.state).toBe('not_applicable');
    expect(result.investmentHoldings.state).toBe('fresh');
    expect(result.investmentActivity.state).toBe('unknown');
  });

  it('does not turn transient provider errors into reconnect instructions', () => {
    const account = fixtures();
    account.bankLink!.health!.providerUpdates[0].lastFailedUpdateAt =
      hoursAgo(0).toISOString();
    const result = buildAccountDataHealth(account, evidence(), now);
    expect(result.connection.state).toBe('healthy');
    expect(result.transactions).toMatchObject({
      state: 'unknown',
      reason: 'latest_provider_update_failed',
    });
  });
});
