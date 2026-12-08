export const MERCHANT_DISPLAY_FIELDS = [
  'merchantName',
  'providerTransactionName',
  'originalDescription',
] as const;

type MerchantDisplaySource = {
  [Field in (typeof MERCHANT_DISPLAY_FIELDS)[number]]: string | null;
};

export function getMerchantDisplayName(
  source: MerchantDisplaySource,
): string | null {
  for (const field of MERCHANT_DISPLAY_FIELDS) {
    const value = source[field]?.trim();
    if (value) return value;
  }
  return null;
}

// PostgreSQL btrim defaults to ordinary spaces only. Pass the whitespace
// and line terminators recognized by String.prototype.trim for search parity.
export const MERCHANT_DISPLAY_WHITESPACE =
  '\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';

export const MERCHANT_DISPLAY_SQL = `COALESCE(${MERCHANT_DISPLAY_FIELDS.map(
  (field) =>
    `NULLIF(BTRIM(transaction."${field}", :merchantDisplayWhitespace), '')`,
).join(', ')})`;
