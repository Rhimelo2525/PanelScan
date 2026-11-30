/**
 * The shared 3-tier stock-status rule for the whole website - customer product
 * cards and detail page, and the moderator/owner Products and Inventory pages
 * all call getStockStatus, so the same quantity always shows the same status:
 *
 *   51+ stocks (>= 51)       -> In Stock       (Green badge)
 *   31 to 50 stocks (31–50)  -> Low Stock      (Amber/Yellow badge)
 *   30 stocks or below (<=30)-> Critical Stock (Red badge)
 */
export type StockStatus = "IN_STOCK" | "LOW_STOCK" | "CRITICAL"

export const STOCK_CRITICAL_MAX = 30
export const STOCK_LOW_MAX = 50
export const STOCK_IN_STOCK_MIN = 51
export const AUTO_RESTOCK_TRANSFER_QTY = 50

export const STOCK_STATUS_LABELS: Record<StockStatus, string> = {
  IN_STOCK: "In Stock",
  LOW_STOCK: "Low Stock",
  CRITICAL: "Critical Stock",
}

/** For stock-status filter dropdowns, most to least available. */
export const STOCK_STATUS_OPTIONS = [
  { value: "IN_STOCK", label: "In Stock (51+)" },
  { value: "LOW_STOCK", label: "Low Stock (31–50)" },
  { value: "CRITICAL", label: "Critical Stock (≤ 30)" },
]

export interface StockLevels {
  quantity: number
  reservedQty?: number
  reorderLevel?: number
}

export function availableQuantity(inventory: Pick<StockLevels, "quantity" | "reservedQty"> | null | undefined): number {
  if (!inventory) return 0
  return Math.max(0, inventory.quantity)
}

export interface AutoRestockPreview {
  quantity: number
  reservedQty: number
  reorderLevel: number
  transferredFromReserve: number
  restocked: boolean
}

/**
 * Computes the automatic transfer of 50 units from Reserve Stock (safety stock)
 * into On-hand whenever Available / On-hand drops to or below Reorder Threshold
 * (or whatever remains in Reserve Stock if < 50), returning the product to In Stock.
 */
export function previewAutoRestock(input: { quantity: number; reservedQty: number; reorderLevel: number }): AutoRestockPreview {
  const quantity = Math.max(0, Math.trunc(input.quantity))
  const reservedQty = Math.max(0, Math.trunc(input.reservedQty))
  const reorderLevel = Math.max(0, Math.trunc(input.reorderLevel))

  if (quantity <= reorderLevel && reservedQty > 0) {
    const desiredTransfer = Math.max(AUTO_RESTOCK_TRANSFER_QTY, reorderLevel - quantity + 1)
    const maxAllowedAdd = Math.max(0, 99_999 - quantity)
    const transfer = Math.min(reservedQty, desiredTransfer, maxAllowedAdd)
    return {
      quantity: quantity + transfer,
      reservedQty: reservedQty - transfer,
      reorderLevel,
      transferredFromReserve: transfer,
      restocked: transfer > 0,
    }
  }

  return {
    quantity,
    reservedQty,
    reorderLevel,
    transferredFromReserve: 0,
    restocked: false,
  }
}

export function criticalStockLevel(_reorderLevel?: number): number {
  return STOCK_CRITICAL_MAX
}

/**
 * 3-tier stock classification based on Available / On-hand stock:
 * - 51+ (>= 51): IN_STOCK (Green)
 * - 31 to 50 (31–50): LOW_STOCK (Amber/Yellow)
 * - 30 or below (<= 30): CRITICAL (Red)
 */
export function getStockStatus(inventory: StockLevels | null | undefined): StockStatus {
  const available = availableQuantity(inventory)
  if (!inventory || available <= STOCK_CRITICAL_MAX) return "CRITICAL"
  if (available <= STOCK_LOW_MAX) return "LOW_STOCK"
  return "IN_STOCK"
}
