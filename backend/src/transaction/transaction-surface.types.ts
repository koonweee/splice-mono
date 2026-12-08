import type { SerializedMoneyWithSign } from '../types/MoneyWithSign';
import type { Transaction } from '../types/Transaction';

export interface TransactionSurfaceSearchOptions {
  startDate?: string;
  endDate?: string;
  accountIds?: string[];
  categoryPrimary?: string;
  merchantQuery?: string;
  minAmount?: string;
  maxAmount?: string;
  sign?: 'positive' | 'negative';
  includePending?: boolean;
  limit?: number;
}

export interface TransactionSurfaceSearchTransaction
  extends Pick<Transaction, 'merchantName' | 'merchantDisplayName'> {
  id: string;
  accountId: string;
  accountName: string;
  pending: boolean;
  activityDate: string;
  reportingDateOverride: string | null;
  providerDate: string;
  categoryPrimary: string | null;
  amount: SerializedMoneyWithSign;
}

export interface TransactionSurfaceSearchResult {
  matchedCount: number;
  truncated: boolean;
  transactions: TransactionSurfaceSearchTransaction[];
}
