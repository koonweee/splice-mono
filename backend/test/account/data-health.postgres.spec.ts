import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { AccountType, AccountSubtype } from 'plaid';
import { AccountEntity } from '../../src/account/account.entity';
import { AccountService } from '../../src/account/account.service';
import { BalanceSnapshotEntity } from '../../src/balance-snapshot/balance-snapshot.entity';
import { BankLinkEntity } from '../../src/bank-link/bank-link.entity';
import { HoldingsSnapshotHeaderEntity } from '../../src/investment/holdings-snapshot-header.entity';
import { InvestmentSyncStateEntity } from '../../src/investment/investment-sync-state.entity';
import { BalanceSnapshotType } from '../../src/types/BalanceSnapshot';
import { MoneySign } from '../../src/types/MoneyWithSign';
import { UserEntity } from '../../src/user/user.entity';
import { isolatedPostgres, postgresSuite } from '../helpers/isolated-postgres';

postgresSuite('data health evidence and migration', () => {
  it('preserves unknown existing cursor times and reads only successful owned evidence', async () => {
    const h = await isolatedPostgres('data_health', 1794565000000);
    try {
      const db = h.database;
      const user = await db
        .getRepository(UserEntity)
        .save(
          UserEntity.fromGoogleIdentity({
            email: randomUUID() + '@example.test',
            googleSubject: randomUUID(),
          }),
        );
      const other = await db
        .getRepository(UserEntity)
        .save(
          UserEntity.fromGoogleIdentity({
            email: randomUUID() + '@example.test',
            googleSubject: randomUUID(),
          }),
        );
      const link = randomUUID();
      await db.query(
        `INSERT INTO bank_link_entity (id,"userId","providerName",authentication,"accountIds") VALUES ($1,$2,'plaid','{}','')`,
        [link, user.id],
      );
      await db.runMigrations({ transaction: 'all' });
      expect(
        await db.query(
          'SELECT "lastTransactionsSyncAt" FROM bank_link_entity WHERE id = $1',
          [link],
        ),
      ).toEqual([{ lastTransactionsSyncAt: null }]);
      const account = await db
        .getRepository(AccountEntity)
        .save(
          AccountEntity.fromDto(
            {
              name: 'Fixture',
              type: AccountType.Depository,
              subType: AccountSubtype.Checking,
              bankLinkId: link,
              currentBalance: {
                money: { amount: '100', currency: 'USD' },
                sign: MoneySign.POSITIVE,
              },
              availableBalance: {
                money: { amount: '100', currency: 'USD' },
                sign: MoneySign.POSITIVE,
              },
            },
            user.id,
          ),
        );
      const balance = {
        money: { amount: '100', currency: 'USD' },
        sign: MoneySign.POSITIVE,
      };
      const sync = new Date('2026-12-21T01:00:00Z');
      const later = new Date('2026-12-28T01:00:00Z');
      for (const [type, date] of [
        [BalanceSnapshotType.SYNC, sync],
        [BalanceSnapshotType.FORWARD_FILL, later],
      ] as const) {
        const snapshot = BalanceSnapshotEntity.fromDto(
          {
            accountId: account.id,
            snapshotDate: date.toISOString().slice(0, 10),
            currentBalance: balance,
            availableBalance: balance,
            snapshotType: type,
          },
          user.id,
        );
        snapshot.updatedAt = date;
        await db.getRepository(BalanceSnapshotEntity).save(snapshot);
      }
      await db
        .getRepository(HoldingsSnapshotHeaderEntity)
        .save({
          accountId: account.id,
          userId: user.id,
          provider: 'plaid',
          snapshotDate: '2026-12-28',
          completedAt: later,
        });
      await db
        .getRepository(InvestmentSyncStateEntity)
        .save({
          bankLinkId: link,
          userId: user.id,
          kind: 'transactions',
          completedAt: later,
        });
      const service = new AccountService(
        db.getRepository(AccountEntity),
        db.getRepository(BalanceSnapshotEntity),
        db.getRepository(BankLinkEntity),
        new EventEmitter2(),
        {} as never,
      );
      const [evidence] = await service.getDataHealthEvidence(user.id, [
        account.id,
      ]);
      expect(evidence).toEqual({
        accountId: account.id,
        lastBalanceSyncAt: sync,
        lastTransactionsSyncAt: null,
        lastHoldingsSyncAt: later,
        lastInvestmentActivitySyncAt: later,
      });
      expect(
        await service.getDataHealthEvidence(other.id, [account.id]),
      ).toEqual([]);
      await db
        .getRepository(BankLinkEntity)
        .update(link, { lastTransactionsSyncAt: later });
      expect(
        (await service.getDataHealthEvidence(user.id, [account.id]))[0]
          .lastTransactionsSyncAt,
      ).toEqual(later);
      await db.undoLastMigration({ transaction: 'all' });
      expect(
        await db.query('SELECT id FROM bank_link_entity WHERE id=$1', [link]),
      ).toEqual([{ id: link }]);
    } finally {
      await h.close();
    }
  }, 120000);
});
