import { CircleCheck, OctagonAlert, TriangleAlert } from "lucide-react"

import { availableQuantity, getStockStatus, STOCK_STATUS_LABELS } from "@/lib/stock-status"
import type { StockStatus as StockStatusValue } from "@/lib/stock-status"
import { cn } from "@/lib/utils"
import type { ProductInventory } from "@/types/product"

interface StockStatusProps {
  inventory: ProductInventory | null
  compact?: boolean
}

const icons: Record<StockStatusValue, typeof CircleCheck> = {
  IN_STOCK: CircleCheck,
  LOW_STOCK: TriangleAlert,
  CRITICAL: OctagonAlert,
}

const tones: Record<StockStatusValue, string> = {
  IN_STOCK: "text-emerald-700 dark:text-emerald-400",
  LOW_STOCK: "text-amber-700 dark:text-amber-400",
  CRITICAL: "text-red-700 dark:text-red-400",
}

/**
 * Customer-facing stock badge; the status comes from the shared 3-tier rule in
 * lib/stock-status (51+ In Stock, 31–50 Low Stock, <= 30 Critical Stock).
 */
export function StockStatus({ inventory, compact = false }: StockStatusProps) {
  const status = getStockStatus(inventory)
  const Icon = icons[status]
  const available = availableQuantity(inventory)

  return (
    <span className={cn(
      "inline-flex w-fit items-center gap-1.5 text-xs font-medium",
      tones[status],
      !compact && "rounded-full surface-card px-2.5 py-1.5",
    )}>
      <Icon className="size-3.5" aria-hidden="true" />
      {STOCK_STATUS_LABELS[status]}
      <span className="tabular-nums">· {available.toLocaleString("en-PH")} available</span>
    </span>
  )
}
