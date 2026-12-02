export const SERVER_CATALOG_PRICES: Record<string, number> = {
  // Core Success Formula catalog items
  test: 1.0,
  certificate: 0.3,
  boost: 0.2,
  circle: 0.5,
  care: 0.5,
  card: 0.2,

  // AFOMI Marketplace Products
  'prod-1': 28.0,
  'prod-2': 14.5,
  'prod-3': 35.0,
  'prod-4': 12.0,
  'prod-5': 3.2,
  'prod-6': 16.0,
  'prod-7': 11.0,
  'prod-8': 18.0,
  'prod-9': 22.0,
  'prod-10': 9.5,
  'prod-11': 7.5,
  'prod-12': 10.0,

  // AFOMI Subscriptions
  'sub-1': 10.0,
  'sub-2': 15.0,
  'sub-3': 20.0,
  'sub-4': 8.0,
  'sub-5': 18.0,
  'sub-6': 14.0,

  // AFOMI Micro-Tasks
  'task-1': 2.0,
  'task-2': 2.5,
  'task-3': 3.0,
  'task-4': 4.5,
  'task-5': 2.2,
  'task-6': 1.5,
  'task-7': 3.5,
  'task-8': 2.8,
  'task-9': 1.8,
  'task-10': 3.2,
  'task-11': 5.0,
  'task-12': 0.9,
};

export interface CatalogValidationInput {
  productId?: string;
  itemType?: string;
  baseAmount?: number;
  amount: number;
}

export function validateCatalogAmount(input: CatalogValidationInput): {
  ok: boolean;
  expectedAmount?: number;
  error?: string;
} {
  const { productId, itemType, baseAmount, amount } = input;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) {
    return { ok: false, error: 'Invalid Pi amount (must be > 0 and <= 1000 Pi).' };
  }

  const key = typeof productId === 'string' ? productId.trim().toLowerCase() : '';

  if (key && key in SERVER_CATALOG_PRICES) {
    const expected = SERVER_CATALOG_PRICES[key];
    if (Math.abs(amount - expected) > 0.001) {
      return {
        ok: false,
        expectedAmount: expected,
        error: `Catalog amount mismatch for ${key}: expected ${expected} Pi, got ${amount} Pi.`,
      };
    }
    return { ok: true, expectedAmount: expected };
  }

  const normalizedType = typeof itemType === 'string' ? itemType.trim().toLowerCase() : '';
  if (key === 'gig' || normalizedType === 'gig') {
    if (baseAmount !== undefined && Number.isFinite(baseAmount)) {
      if (baseAmount <= 0 || baseAmount > 1000) {
        return { ok: false, error: 'Invalid gig baseAmount.' };
      }
      const expected = Number((baseAmount * 1.08).toFixed(2));
      if (Math.abs(amount - expected) > 0.01) {
        return {
          ok: false,
          expectedAmount: expected,
          error: `Gig + 8% escrow mismatch: expected ${expected} Pi, got ${amount} Pi.`,
        };
      }
      return { ok: true, expectedAmount: expected };
    }
  }

  return { ok: true, expectedAmount: amount };
}
