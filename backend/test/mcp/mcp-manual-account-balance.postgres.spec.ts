import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  createMcpServer,
  createRequestContext,
  silentLogger,
} from '@koonweee/mcp-kit';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { randomUUID } from 'node:crypto';
import { AccountSubtype, AccountType } from 'plaid';
import { AccountEntity } from '../../src/account/account.entity';
import { AccountService } from '../../src/account/account.service';
import { BalanceSnapshotEntity } from '../../src/balance-snapshot/balance-snapshot.entity';
import { BalanceSnapshotListener } from '../../src/balance-snapshot/balance-snapshot.listener';
import { BalanceSnapshotService } from '../../src/balance-snapshot/balance-snapshot.service';
import { BankLinkEntity } from '../../src/bank-link/bank-link.entity';
import {
  ManualAccountEvents,
  type ManualAccountBalanceUpdatedEvent,
} from '../../src/events/account.events';
import { spliceMcpDefinition } from '../../src/mcp/mcp.definition';
import { BalanceSnapshotType } from '../../src/types/BalanceSnapshot';
import { MoneySign } from '../../src/types/MoneyWithSign';
import { UserEntity } from '../../src/user/user.entity';
import { isolatedPostgres, postgresSuite } from '../helpers/isolated-postgres';

postgresSuite('MCP manual balance PostgreSQL', () => {
  let harness: Awaited<ReturnType<typeof isolatedPostgres>>;
  let service: AccountService;
  let ownerId: string;
  let otherId: string;
  let accountId: string;
  const pending: Promise<void>[] = [];
  const startingBalance = {
    money: { amount: '10000', currency: 'SGD' },
    sign: MoneySign.POSITIVE,
  };
  beforeAll(async () => {
    harness = await isolatedPostgres('mcp_manual_balance');
    const db = harness.database;
    const createUser = async () =>
      (
        await db.getRepository(UserEntity).save(
          UserEntity.fromGoogleIdentity({
            email: randomUUID() + '@example.test',
            googleSubject: randomUUID(),
          }),
        )
      ).id;
    ownerId = await createUser();
    otherId = await createUser();
    accountId = (
      await db.getRepository(AccountEntity).save(
        AccountEntity.fromDto(
          {
            name: 'Fixture Checking',
            type: AccountType.Depository,
            subType: AccountSubtype.Checking,
            currentBalance: startingBalance,
            availableBalance: startingBalance,
          },
          ownerId,
        ),
      )
    ).id;
    const events = new EventEmitter2();
    const userService = {
      getTimezone: jest.fn().mockResolvedValue('Asia/Singapore'),
    };
    const snapshots = new BalanceSnapshotService(
      db.getRepository(BalanceSnapshotEntity),
      events,
    );
    const listener = new BalanceSnapshotListener(
      snapshots,
      userService as never,
    );
    events.on(
      ManualAccountEvents.BALANCE_UPDATED,
      (event: ManualAccountBalanceUpdatedEvent) => {
        pending.push(listener.handleManualAccountUpdate(event));
      },
    );
    service = new AccountService(
      db.getRepository(AccountEntity),
      db.getRepository(BalanceSnapshotEntity),
      db.getRepository(BankLinkEntity),
      events,
      userService as never,
    );
  }, 120000);

  afterAll(async () => harness?.close());

  async function setBalance(userId: string, amount: string) {
    const server = await createMcpServer(
      spliceMcpDefinition,
      createRequestContext({
        requestId: 'mcp-balance-postgres-spec',
        principal: {
          subject: 'google-oauth2|fixture',
          scopes: new Set(['splice:read', 'splice:write']),
        },
        logger: silentLogger,
        dependencies: { userId, accountService: service } as never,
      }),
    );
    const client = new Client({
      name: 'balance-postgres-spec',
      version: '1.0.0',
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      return await client.callTool({
        name: 'set_manual_account_balance',
        arguments: { accountId, amount, currency: 'SGD', sign: 'positive' },
      });
    } finally {
      await client.close();
      await server.close();
      await Promise.all(pending.splice(0));
    }
  }

  it('records exact balance and one user-update snapshot, including same-day repeated observations', async () => {
    const result = await setBalance(ownerId, '123.45');
    expect(result.isError).not.toBe(true);
    const db = harness.database;
    const snapshots = db.getRepository(BalanceSnapshotEntity);
    const first = await snapshots.findBy({ accountId, userId: ownerId });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      currentBalance: { amount: '12345', currency: 'SGD' },
      snapshotType: BalanceSnapshotType.USER_UPDATE,
    });
    expect((await setBalance(ownerId, '123.45')).isError).not.toBe(true);
    expect((await setBalance(ownerId, '124.56')).isError).not.toBe(true);
    const after = await snapshots.findBy({ accountId, userId: ownerId });
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: first[0].id,
      snapshotDate: first[0].snapshotDate,
      currentBalance: { amount: '12456', currency: 'SGD' },
    });
    const account = await db
      .getRepository(AccountEntity)
      .findOneByOrFail({ id: accountId });
    expect(account.currentBalance.amount).toBe('12456');
    expect(account.availableBalance.amount).toBe('12456');
  });

  it('rejects non-owner without adding snapshots or altering the account', async () => {
    const db = harness.database;
    const before = await db
      .getRepository(AccountEntity)
      .findOneByOrFail({ id: accountId });
    const beforeCount = await db
      .getRepository(BalanceSnapshotEntity)
      .countBy({ accountId });
    expect((await setBalance(otherId, '999')).isError).toBe(true);
    const after = await db
      .getRepository(AccountEntity)
      .findOneByOrFail({ id: accountId });
    expect(after.currentBalance).toEqual(before.currentBalance);
    expect(
      await db.getRepository(BalanceSnapshotEntity).countBy({ accountId }),
    ).toBe(beforeCount);
  });
});
