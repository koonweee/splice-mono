import { CurrencyConversionService } from '../../src/currency-exchange/currency-conversion.service';
import { Test, TestingModule } from '@nestjs/testing';
import { AccountService } from '../../src/account/account.service';
import { AccountsSurfaceService } from '../../src/account/accounts-surface.service';
import { MoneySign } from '../../src/types/MoneyWithSign';

const mockUserId = 'user-1';

const createMockAccount = (
  overrides: Partial<Record<string, unknown>> = {},
) => ({
  id: 'account-1',
  userId: mockUserId,
  name: 'Primary Checking',
  customName: 'House Checking',
  mask: '1234',
  availableBalance: {
    money: { amount: '10000', currency: 'USD' },
    sign: MoneySign.POSITIVE,
  },
  currentBalance: {
    money: { amount: '12345', currency: 'USD' },
    sign: MoneySign.POSITIVE,
  },
  type: 'depository',
  subType: 'checking',
  valuationMode: 'balance',
  externalAccountId: null,
  bankLinkId: null,
  bankLink: {
    institutionName: 'Splice Bank',
  },
  createdAt: new Date('2026-03-01T00:00:00Z'),
  updatedAt: new Date('2026-03-01T00:00:00Z'),
  ...overrides,
});

describe('AccountsSurfaceService', () => {
  let service: AccountsSurfaceService;
  const mockAccountService = {
    findAll: jest.fn(),
    findOne: jest.fn(),
    getDataHealthEvidence: jest.fn().mockResolvedValue([]),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccountsSurfaceService,
        {
          provide: CurrencyConversionService,
          useValue: {
            getPreferredCurrency: jest.fn().mockResolvedValue('USD'),
            getResolvedRates: jest.fn().mockResolvedValue(new Map()),
          },
        },
        {
          provide: AccountService,
          useValue: mockAccountService,
        },
      ],
    }).compile();

    service = module.get(AccountsSurfaceService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('identifies only eligible manually balanced accounts', async () => {
    mockAccountService.findAll.mockResolvedValue([
      createMockAccount({ bankLink: null }),
      createMockAccount({ bankLinkId: 'linked' }),
      createMockAccount({ externalAccountId: 'provider' }),
      createMockAccount({ valuationMode: 'holdings' }),
      createMockAccount({ archivedAt: new Date() }),
    ]);
    const result = await service.getAccountsSnapshot(mockUserId);
    expect(
      result.accounts.map((account) => account.manualBalanceEditable),
    ).toEqual([true, false, false, false, false]);
  });

  it('surfaces raw and display account labels with grouped summaries', async () => {
    mockAccountService.findAll.mockResolvedValue([
      createMockAccount(),
      createMockAccount({
        id: 'account-2',
        name: 'Retirement',
        customName: null,
        type: 'investment',
        subType: '401k',
        bankLink: null,
        currentBalance: {
          money: { amount: '54321', currency: 'USD' },
          sign: MoneySign.POSITIVE,
        },
      }),
      createMockAccount({
        id: 'account-3',
        name: 'Rewards Card',
        customName: null,
        type: 'credit',
        subType: 'credit card',
        bankLink: null,
        currentBalance: {
          money: { amount: '76543', currency: 'USD' },
          sign: MoneySign.POSITIVE,
        },
      }),
      createMockAccount({
        id: 'account-4',
        name: 'Mortgage',
        customName: null,
        type: 'loan',
        subType: 'home equity',
        bankLink: null,
        currentBalance: {
          money: { amount: '250000', currency: 'USD' },
          sign: MoneySign.POSITIVE,
        },
      }),
      createMockAccount({
        id: 'account-5',
        name: 'Mystery Account',
        customName: null,
        type: 'another_cool_type',
        subType: 'paypal',
        bankLink: null,
        currentBalance: {
          money: { amount: '1000', currency: 'USD' },
          sign: MoneySign.POSITIVE,
        },
      }),
    ]);

    const result = await service.getAccountsSnapshot(mockUserId);

    expect(mockAccountService.findAll).toHaveBeenCalledWith(mockUserId);
    expect(result.matchedCount).toBe(5);
    expect(result.truncated).toBe(false);
    expect(result.accounts[0].reportingBalance).toEqual(
      result.accounts[0].balance,
    );
    expect(result.accounts[0].exchangeRate?.source).toBe('IDENTITY');
    expect(result.accounts[0]).toMatchObject({
      id: 'account-1',
      name: 'Primary Checking',
      displayName: 'House Checking',
      type: 'depository',
      typeLabel: 'Depository',
      subType: 'checking',
      subTypeLabel: 'Checking',
      grouping: 'cash',
      groupingLabel: 'Cash',
      institutionName: 'Splice Bank',
    });
    expect(result.accounts[1]).toMatchObject({
      id: 'account-2',
      type: 'investment',
      typeLabel: 'Investment',
      subType: '401k',
      subTypeLabel: '401(k)',
      grouping: 'investment',
      groupingLabel: 'Investment',
    });
    expect(result.accounts[2]).toMatchObject({
      id: 'account-3',
      type: 'credit',
      typeLabel: 'Credit',
      subType: 'credit card',
      subTypeLabel: 'Credit Card',
      grouping: 'credit',
      groupingLabel: 'Credit',
    });
    expect(result.accounts[3]).toMatchObject({
      id: 'account-4',
      displayName: 'Mortgage',
      grouping: 'liability',
      groupingLabel: 'Liability',
    });
    expect(result.accounts[4]).toMatchObject({
      id: 'account-5',
      type: 'another_cool_type',
      typeLabel: 'Another cool type',
      subType: 'paypal',
      subTypeLabel: 'PayPal',
      grouping: 'cash',
      groupingLabel: 'Cash',
    });
  });

  it('uses adjusted native/reporting account values and retains base evidence', async () => {
    mockAccountService.findAll.mockResolvedValue([
      createMockAccount({
        expectedValuePercent: '50',
        expectedTaxPercent: '30',
        currentBalance: {
          money: { amount: '10000000', currency: 'USD' },
          sign: MoneySign.POSITIVE,
        },
      }),
    ]);
    const result = await service.getAccountsSnapshot(mockUserId);
    expect(result.accounts[0].balance.money.amount).toBe('3500000');
    expect(result.accounts[0].reportingBalance?.money.amount).toBe('3500000');
    expect(result.accounts[0].currentBalance.money.amount).toBe('10000000');
  });
});
