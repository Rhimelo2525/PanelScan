/**
 * The reorder level a product gets unless one is chosen, matching the column
 * default in schema.prisma.
 *
 * 3-tier stock status thresholds (based on Available / On-hand stock):
 * - 51+ stocks (>= 51): In Stock (Green badge)
 * - 31 to 50 stocks (31–50): Low Stock (Amber/Yellow badge)
 * - 30 stocks or below (<= 30): Critical Stock (Red badge)
 */
export const DEFAULT_REORDER_LEVEL = 30;
export const STOCK_CRITICAL_THRESHOLD = 30;
export const STOCK_LOW_THRESHOLD = 50;
export const STOCK_IN_STOCK_MIN = 51;
/** Standard batch size pulled from Reserve Stock when On-hand drops to or below Reorder Threshold. */
export const AUTO_RESTOCK_TRANSFER_QTY = 50;
/** Rolling weekly window (7 days) used to detect in-demand / top-selling products. */
export const WEEKLY_DEMAND_WINDOW_DAYS = 7;
/** Weekly in-demand products automatically scale their effective Reorder Threshold by 2x. */
export const IN_DEMAND_REORDER_MULTIPLIER = 2;

export function computeEffectiveReorderLevel(baseReorderLevel: number, isWeeklyInDemand: boolean): number {
  const safeBase = Math.max(0, Math.trunc(baseReorderLevel));
  if (!isWeeklyInDemand) return safeBase;
  return Math.min(99_999, safeBase * IN_DEMAND_REORDER_MULTIPLIER);
}

export type StockTier = 'IN_STOCK' | 'LOW_STOCK' | 'CRITICAL';

export function getStockTier(quantity: number): StockTier {
  if (quantity <= STOCK_CRITICAL_THRESHOLD) return 'CRITICAL';
  if (quantity <= STOCK_LOW_THRESHOLD) return 'LOW_STOCK';
  return 'IN_STOCK';
}

export interface AutoRestockInput {
  quantity: number;
  reservedQty: number;
  reorderLevel?: number;
}

export interface AutoRestockResult {
  quantity: number;
  reservedQty: number;
  reorderLevel: number;
  transferredFromReserve: number;
  restocked: boolean;
}

/**
 * Whenever Available / On-hand stock (`quantity`) drops to or below Reorder
 * Threshold (`reorderLevel`), automatically transfer 50 units from Reserve Stock
 * (`reservedQty`) into On-hand (`quantity`) (or more if needed to exceed a custom
 * high threshold, capped at whatever remains in Reserve Stock) so the product
 * returns to In Stock (51+). If Reserve Stock is 0, no stock is transferred.
 */
export function computeAutoRestock(input: AutoRestockInput): AutoRestockResult {
  const quantity = Math.max(0, Math.trunc(input.quantity));
  const reservedQty = Math.max(0, Math.trunc(input.reservedQty));
  const reorderLevel = Math.max(0, Math.trunc(input.reorderLevel ?? DEFAULT_REORDER_LEVEL));

  if (quantity <= reorderLevel && reservedQty > 0) {
    const desiredTransfer = Math.max(AUTO_RESTOCK_TRANSFER_QTY, reorderLevel - quantity + 1);
    const maxAllowedAdd = Math.max(0, 99_999 - quantity);
    const transfer = Math.min(reservedQty, desiredTransfer, maxAllowedAdd);
    return {
      quantity: quantity + transfer,
      reservedQty: reservedQty - transfer,
      reorderLevel,
      transferredFromReserve: transfer,
      restocked: transfer > 0,
    };
  }

  return {
    quantity,
    reservedQty,
    reorderLevel,
    transferredFromReserve: 0,
    restocked: false,
  };
}
