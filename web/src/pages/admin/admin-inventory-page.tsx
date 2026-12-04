import { Boxes, Loader2, Minus, Plus, Trash2 } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

import { addStock, adjustStock, createInventory, deleteInventory, getAvailableProductsForRecordStock, getInventory, getInventoryReport, reduceStock } from "@/api/admin"
import { availableStock, formatCount, formatDate, formatMoney } from "@/admin/admin-format"
import { useConfirm } from "@/components/confirm/use-confirm"
import { getStockStatus, previewAutoRestock, STOCK_STATUS_LABELS, STOCK_STATUS_OPTIONS } from "@/lib/stock-status"
import { getAdminErrorMessage, useAdminResource } from "@/admin/use-admin-resource"
import { useAuth } from "@/auth/use-auth"
import { AdminPageHeader } from "@/components/admin/admin-page-header"
import { DataTable, TablePagination } from "@/components/admin/data-table"
import { EmptyState, ErrorState } from "@/components/admin/empty-state"
import { FilterBar, FilterSelect } from "@/components/admin/filter-bar"
import { MetricCard } from "@/components/admin/metric-card"
import { StatusBadge } from "@/components/admin/status-badge"
import { STOCK_QUANTITY_MAX, STOCK_QUANTITY_MESSAGE, StockQuantityInput } from "@/components/admin/stock-quantity-input"
import { BestSellerBadge } from "@/components/products/best-seller-badge"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useDocumentTitle } from "@/hooks/use-document-title"
import { PANEL_TYPES } from "@/products/panel-types"
import type { InventoryRecord } from "@/types/admin"
import type { Product } from "@/types/product"

/**
 * Inventory Assessment (owner) and Inventory Management (moderator) share this
 * screen. Stock modifications (Record Stock, Adjust) are MODERATOR-only and
 * create change requests. OWNER has view, review, and approval responsibilities.
 */
export function AdminInventoryPage() {
  useDocumentTitle("Inventory | PanelScan Admin")
  const { user } = useAuth()
  const isModerator = user?.role === "MODERATOR"
  const canManageStock = isModerator

  const [page, setPage] = useState(1)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState("")
  const [adjusting, setAdjusting] = useState<InventoryRecord | null>(null)
  const [showRecordStock, setShowRecordStock] = useState(false)

  const inventory = useAdminResource((signal) => getInventory({ page, limit: 10 }, signal), [page], { pollIntervalMs: 30_000 })
  // Second read purely for the value/price summary the inventory routes do not carry.
  const report = useAdminResource((signal) => getInventoryReport({ limit: 1 }, signal), [])

  const records = useMemo(() => inventory.data?.inventory ?? [], [inventory.data])
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    const matching = records.filter((record) => {
      const matchesTerm = term === "" || record.product.name.toLowerCase().includes(term) || record.product.sku.toLowerCase().includes(term)
      const matchesStatus = statusFilter === "" || getStockStatus(record) === statusFilter
      return matchesTerm && matchesStatus
    })
    return [...matching].sort((a, b) => {
      const aBest = Boolean(a.isBestSeller || a.product?.isBestSeller)
      const bBest = Boolean(b.isBestSeller || b.product?.isBestSeller)
      if (aBest !== bBest) return aBest ? -1 : 1
      const aSold = a.quantitySold ?? a.product?.quantitySold ?? 0
      const bSold = b.quantitySold ?? b.product?.quantitySold ?? 0
      return bSold - aSold
    })
  }, [records, search, statusFilter])

  const summary = report.data?.summary
  const inStockCount = summary?.inStockCount ?? records.filter((r) => getStockStatus(r) === "IN_STOCK").length
  const lowStockTierCount = summary?.lowStockTierCount ?? records.filter((r) => getStockStatus(r) === "LOW_STOCK").length
  const criticalStockCount = summary?.criticalStockCount ?? records.filter((r) => getStockStatus(r) === "CRITICAL").length

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Stock control"
        title="Inventory"
        actions={
          canManageStock ? (
            <Button onClick={() => setShowRecordStock(true)}>
              <Plus className="size-4" data-icon="inline-start" aria-hidden="true" />
              Record stock
            </Button>
          ) : undefined
        }
      />

      {inventory.error ? <ErrorState message={inventory.error} onRetry={inventory.reload} /> : (
        <>
          <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="Inventory summary">
            <MetricCard label="Tracked products" value={formatCount(summary?.totalItems ?? records.length)} isLoading={report.isLoading} icon={Boxes} />
            <MetricCard label="In Stock" value={formatCount(inStockCount)} hint="51+ stocks available" isLoading={report.isLoading && inventory.isLoading} />
            <MetricCard label="Low Stock" value={formatCount(lowStockTierCount)} hint="31 to 50 stocks (≤ 50)" isLoading={report.isLoading && inventory.isLoading} />
            <MetricCard label="Critical Stock" value={formatCount(criticalStockCount)} hint="30 stocks or below (≤ 30)" isLoading={report.isLoading && inventory.isLoading} />
            <MetricCard label="Inventory value" value={formatMoney(summary?.totalInventoryValue)} isLoading={report.isLoading} restricted={!report.isLoading && summary?.totalInventoryValue === undefined} />
          </section>

          <FilterBar
            searchValue={search}
            searchPlaceholder="Search product or product code"
            onSearchChange={setSearch}
            hasActiveFilters={Boolean(search || statusFilter)}
            onClear={() => { setSearch(""); setStatusFilter("") }}
          >
            <FilterSelect
              label="Stock status"
              value={statusFilter}
              allLabel="All stock levels"
              options={STOCK_STATUS_OPTIONS}
              onChange={setStatusFilter}
            />
          </FilterBar>

          <div key={`${search}|${statusFilter}|${page}`} className="motion-swap">
          <DataTable
            caption="Inventory levels by product"
            isLoading={inventory.isLoading}
            rows={filtered}
            getRowId={(row) => row.id}
            empty={
              <EmptyState
                icon={Boxes}
                title={records.length === 0 ? "No inventory yet" : "No inventory matches these filters"}
                description={
                  records.length === 0
                    ? "Inventory will appear when products are added and stock is recorded."
                    : "Adjust the search or stock-level filter to see tracked products."
                }
              />
            }
            columns={[
              {
                key: "product",
                header: "Product",
                primary: true,
                cell: (row) => {
                  const isBestSeller = Boolean(row.isBestSeller || row.product?.isBestSeller)
                  return (
                    <div>
                      <span className="flex flex-wrap items-center gap-1.5 font-medium">
                        <span>{row.product.name}</span>
                        {isBestSeller && <BestSellerBadge />}
                      </span>
                      <span className="block text-xs text-muted-foreground">{row.product.sku}</span>
                    </div>
                  )
                },
              },
              { key: "type", header: "Type", cell: (row) => <span className="text-muted-foreground">{panelLineForSku(row.product.sku)}</span> },
              { key: "location", header: "Location", cell: (row) => <span className="text-muted-foreground">{row.warehouseLocation ?? "—"}</span> },
              { key: "status", header: "Status", cell: (row) => { const status = getStockStatus(row); return <StatusBadge status={status} label={STOCK_STATUS_LABELS[status]} /> } },
              { key: "quantity", header: "On hand", numeric: true, cell: (row) => formatCount(row.quantity) },
              { key: "available", header: "Available", numeric: true, cell: (row) => <span className="font-medium">{formatCount(availableStock(row))}</span> },
              { key: "reserved", header: "Reserve Stock", numeric: true, secondary: true, cell: (row) => formatCount(row.reservedQty) },
              {
                key: "reorder",
                header: "Reorder Threshold",
                numeric: true,
                secondary: true,
                cell: (row) => {
                  const base = row.baseReorderLevel ?? row.reorderLevel
                  if (row.isWeeklyInDemand) {
                    return (
                      <div
                        className="inline-flex flex-col items-end"
                        title={`Weekly in-demand item (${formatCount(row.weeklyQuantitySold ?? 0)} sold this week): Base ${formatCount(base)} × 2 = ${formatCount(row.reorderLevel)}`}
                      >
                        <span className="font-medium tabular-nums">{formatCount(row.reorderLevel)}</span>
                        <span className="text-[10px] font-medium text-amber-600 dark:text-amber-400">
                          ×2 In-Demand ({formatCount(base)})
                        </span>
                      </div>
                    )
                  }
                  return formatCount(row.reorderLevel)
                },
              },
              { key: "restocked", header: "Last restock", secondary: true, cell: (row) => <span className="text-muted-foreground">{formatDate(row.lastRestockedAt)}</span> },
            ]}
            rowAction={canManageStock ? (row) => <Button variant="outline" size="sm" onClick={() => setAdjusting(row)}>Adjust</Button> : undefined}
          />
          </div>

          <TablePagination pagination={inventory.data?.pagination ?? null} onPageChange={setPage} isLoading={inventory.isLoading} />
        </>
      )}

      {canManageStock && (
        <>
          <StockAdjustSheet record={adjusting} onClose={() => setAdjusting(null)} onDone={() => { setAdjusting(null); inventory.reload(); report.reload() }} />
          <RecordStockSheet open={showRecordStock} onClose={() => setShowRecordStock(false)} onDone={() => { setShowRecordStock(false); inventory.reload(); report.reload() }} />
        </>
      )}
    </div>
  )
}

/** Where recorded stock is kept; the first is the default. */
const WAREHOUSE_LOCATIONS = ["Physical Store", "Main Warehouse"] as const

function RecordStockSheet({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [products, setProducts] = useState<Product[]>([])
  const [isLoadingProducts, setIsLoadingProducts] = useState(false)
  const [productId, setProductId] = useState("")
  const [quantity, setQuantity] = useState("50")
  const [reorderLevel, setReorderLevel] = useState("30")
  const [reserveStock, setReserveStock] = useState("0")
  const [warehouseLocation, setWarehouseLocation] = useState<string>(WAREHOUSE_LOCATIONS[0])
  const [isSaving, setIsSaving] = useState(false)
  const confirm = useConfirm()

  useEffect(() => {
    if (open) {
      setIsLoadingProducts(true)
      getAvailableProductsForRecordStock()
        .then((res) => {
          setProducts(res.products)
          if (res.products.length > 0) {
            setProductId(res.products[0].id)
          } else {
            setProductId("")
          }
        })
        .catch(() => {})
        .finally(() => setIsLoadingProducts(false))
    }
  }, [open])

  const reset = () => {
    setQuantity("50")
    setReorderLevel("30")
    setReserveStock("0")
    setWarehouseLocation(WAREHOUSE_LOCATIONS[0])
    setProductId("")
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!productId) {
      toast.error("Please select a product from the catalogue.")
      return
    }

    const parsedQty = Number(quantity)
    if (!Number.isInteger(parsedQty) || parsedQty < 0) {
      toast.error("Stock quantity must be a non-negative whole number.")
      return
    }
    if (parsedQty > STOCK_QUANTITY_MAX) {
      toast.error(STOCK_QUANTITY_MESSAGE)
      return
    }

    const parsedReorder = Number(reorderLevel)
    if (!Number.isInteger(parsedReorder) || parsedReorder < 0) {
      toast.error("Reorder threshold must be a non-negative whole number.")
      return
    }
    if (parsedReorder > STOCK_QUANTITY_MAX) {
      toast.error(STOCK_QUANTITY_MESSAGE)
      return
    }

    const parsedReserve = Number(reserveStock.trim() === "" ? "0" : reserveStock)
    if (!Number.isInteger(parsedReserve) || parsedReserve < 0) {
      toast.error("Reserve stock must be a non-negative whole number.")
      return
    }
    if (parsedReserve > STOCK_QUANTITY_MAX) {
      toast.error(STOCK_QUANTITY_MESSAGE)
      return
    }

    const auto = previewAutoRestock({
      quantity: parsedQty,
      reservedQty: parsedReserve,
      reorderLevel: parsedReorder,
    })

    if (!(await confirm({
      title: "Record this stock?",
      description: "A stock record is submitted for owner approval before it takes effect.",
      details: [
        { label: "Product", value: products.find((p) => p.id === productId)?.name ?? "—" },
        { label: "On hand / Available", value: auto.restocked ? `${parsedQty} → ${auto.quantity} (Auto-restocked)` : String(parsedQty) },
        { label: "Reserve Stock", value: auto.restocked ? `${parsedReserve} → ${auto.reservedQty}` : String(parsedReserve) },
        { label: "Reorder Threshold", value: String(parsedReorder) },
      ],
      confirmLabel: "Submit",
    }))) return

    setIsSaving(true)
    try {
      const selectedProduct = products.find((p) => p.id === productId)
      await createInventory({
        productId,
        quantity: parsedQty,
        reorderLevel: parsedReorder,
        reservedQty: parsedReserve,
        warehouseLocation,
      })

      toast.success("Stock recording request submitted for owner approval", {
        description: `Request to record ${parsedQty} units for "${selectedProduct?.name ?? 'product'}" has been sent for owner review.`,
      })
      reset()
      onDone()
    } catch (error) {
      toast.error("Could not record physical stock", { description: getAdminErrorMessage(error) })
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Sheet open={open} onOpenChange={(isOpen) => { if (!isOpen) { reset(); onClose() } }}>
      <SheetContent className="admin-surface w-full sm:max-w-lg overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Record Physical Stock</SheetTitle>
          <SheetDescription>Record initial physical inventory for a product in your catalogue.</SheetDescription>
        </SheetHeader>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4 px-4 pb-6">
          <div className="space-y-1.5">
            <Label htmlFor="stock-product">Catalogue Product *</Label>
            {isLoadingProducts ? (
              <p className="text-xs text-muted-foreground">Loading available products...</p>
            ) : products.length === 0 ? (
              <p className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400">
                No products awaiting initial stock. All approved products either have existing inventory records or have initial stock requests pending owner review.
              </p>
            ) : (
              <select
                id="stock-product"
                required
                value={productId}
                onChange={(e) => setProductId(e.target.value)}
                className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {products.map((p) => (
                  <option key={p.id} value={p.id} className="bg-background text-foreground">
                    {p.name} ({p.sku})
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
            <div className="space-y-1.5">
              <Label htmlFor="stock-initial-qty" className="whitespace-nowrap">Initial stock *</Label>
              <StockQuantityInput
                id="stock-initial-qty"
                required
                value={quantity}
                onValueChange={setQuantity}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="stock-reorder-lvl" className="whitespace-nowrap">Reorder Threshold</Label>
              <StockQuantityInput
                id="stock-reorder-lvl"
                value={reorderLevel}
                onValueChange={setReorderLevel}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="stock-reserve-qty" className="whitespace-nowrap">Reserve Stock</Label>
              <StockQuantityInput
                id="stock-reserve-qty"
                value={reserveStock}
                onValueChange={setReserveStock}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="stock-location">Warehouse Location</Label>
            <select
              id="stock-location"
              value={warehouseLocation}
              onChange={(e) => setWarehouseLocation(e.target.value)}
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {WAREHOUSE_LOCATIONS.map((location) => (
                <option key={location} value={location} className="bg-background text-foreground">{location}</option>
              ))}
            </select>
          </div>

          <div className="flex gap-2 pt-4">
            <Button type="button" variant="outline" className="flex-1" onClick={() => { reset(); onClose() }} disabled={isSaving}>Cancel</Button>
            <Button type="submit" className="flex-1" disabled={isSaving || products.length === 0}>
              {isSaving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plus data-icon="inline-start" aria-hidden="true" />}
              Record Stock
            </Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  )
}

/**
 * The inventory routes return only id/name/sku/slug for the product, with no
 * category, so the panel line is derived from the SKU prefix the seed uses
 * (WP- wall, CP- ceiling). Anything else is development stock outside the
 * client's two product lines.
 */
function panelLineForSku(sku: string): string {
  if (sku.startsWith("WP-")) return PANEL_TYPES[0].shortLabel
  if (sku.startsWith("CP-")) return PANEL_TYPES[1].shortLabel
  return "Development stock"
}

function StockAdjustSheet({ record, onClose, onDone }: { record: InventoryRecord | null; onClose: () => void; onDone: () => void }) {
  const [quantity, setQuantity] = useState("1")
  const [reorderLevel, setReorderLevel] = useState("30")
  const [reserveStock, setReserveStock] = useState("0")
  const [isSaving, setIsSaving] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const confirm = useConfirm()

  // Initialize inputs to current inventory values when record is opened.
  // Reorder Threshold input edits the base threshold so weekly 2x in-demand scaling never compounds.
  useEffect(() => {
    if (record) {
      setQuantity(String(record.quantity))
      setReorderLevel(String(record.baseReorderLevel ?? record.reorderLevel))
      setReserveStock(String(record.reservedQty))
    }
  }, [record])

  const demandMultiplier = record?.isWeeklyInDemand ? (record.reorderMultiplier ?? 2) : 1
  const effectiveThresholdFor = (base: number) => Math.min(STOCK_QUANTITY_MAX, base * demandMultiplier)

  function validateThresholdAndReserve(): { parsedReorder: number; parsedReserve: number } | null {
    const parsedReorder = Number(reorderLevel.trim() === "" ? "0" : reorderLevel)
    if (!Number.isInteger(parsedReorder) || parsedReorder < 0) {
      toast.error("Reorder Threshold must be a non-negative whole number.")
      return null
    }
    if (parsedReorder > STOCK_QUANTITY_MAX) {
      toast.error(STOCK_QUANTITY_MESSAGE)
      return null
    }

    const parsedReserve = Number(reserveStock.trim() === "" ? "0" : reserveStock)
    if (!Number.isInteger(parsedReserve) || parsedReserve < 0) {
      toast.error("Reserve Stock must be a non-negative whole number.")
      return null
    }
    if (parsedReserve > STOCK_QUANTITY_MAX) {
      toast.error(STOCK_QUANTITY_MESSAGE)
      return null
    }

    return { parsedReorder, parsedReserve }
  }

  async function adjust(direction: "add" | "reduce") {
    if (!record) return
    const parsed = Number(quantity)
    if (!Number.isInteger(parsed) || parsed <= 0) {
      toast.error("Enter a whole number greater than zero.")
      return
    }
    if (parsed > STOCK_QUANTITY_MAX || (direction === "add" && record.quantity + parsed > STOCK_QUANTITY_MAX)) {
      toast.error(direction === "add" && parsed <= STOCK_QUANTITY_MAX ? `Adding ${parsed} would bring on-hand stock to ${record.quantity + parsed}. ${STOCK_QUANTITY_MESSAGE}` : STOCK_QUANTITY_MESSAGE)
      return
    }
    const extra = validateThresholdAndReserve()
    if (!extra) return

    const proposedOnHand = direction === "add" ? record.quantity + parsed : Math.max(0, record.quantity - parsed)
    const effectiveReorder = effectiveThresholdFor(extra.parsedReorder)
    const auto = previewAutoRestock({
      quantity: proposedOnHand,
      reservedQty: extra.parsedReserve,
      reorderLevel: effectiveReorder,
    })

    if (!(await confirm({
      title: direction === "add" ? `Add ${parsed} unit(s) of stock?` : `Reduce stock by ${parsed} unit(s)?`,
      description: "The change is sent to the owner for approval before the stock changes.",
      details: [
        { label: "Product", value: record.product.name },
        { label: "On hand now", value: String(record.quantity) },
        {
          label: "After approval",
          value: auto.restocked
            ? `${proposedOnHand} → ${auto.quantity} (Auto-restocked +${auto.transferredFromReserve} from Reserve Stock)`
            : String(proposedOnHand),
        },
        {
          label: "Reserve Stock",
          value: auto.restocked ? `${extra.parsedReserve} → ${auto.reservedQty}` : String(extra.parsedReserve),
        },
        {
          label: "Reorder Threshold",
          value: demandMultiplier > 1 ? `${effectiveReorder} (Base ${extra.parsedReorder} × ${demandMultiplier} In-Demand)` : String(extra.parsedReorder),
        },
      ],
      confirmLabel: "Submit Request",
    }))) return
    setIsSaving(true)
    try {
      const options = { reorderLevel: extra.parsedReorder, reservedQty: extra.parsedReserve }
      if (direction === "add") await addStock(record.productId, parsed, options)
      else await reduceStock(record.productId, parsed, options)
      toast.success("Change request submitted for owner approval", {
        description: `Request to ${direction === "add" ? "add" : "reduce"} ${parsed} unit(s) for "${record.product.name}" has been sent for owner review.`,
      })
      onDone()
    } catch (error) {
      toast.error("Stock not updated", { description: getAdminErrorMessage(error) })
    } finally {
      setIsSaving(false)
    }
  }

  async function handleSetStock() {
    if (!record) return
    const parsed = Number(quantity.trim() === "" ? "0" : quantity)
    if (!Number.isInteger(parsed) || parsed < 0) {
      toast.error("Enter a non-negative whole number (0 or greater).")
      return
    }
    if (parsed > STOCK_QUANTITY_MAX) {
      toast.error(STOCK_QUANTITY_MESSAGE)
      return
    }
    const extra = validateThresholdAndReserve()
    if (!extra) return

    const effectiveReorder = effectiveThresholdFor(extra.parsedReorder)
    const auto = previewAutoRestock({
      quantity: parsed,
      reservedQty: extra.parsedReserve,
      reorderLevel: effectiveReorder,
    })

    if (!(await confirm({
      title: `Save inventory adjustment for ${record.product.name}?`,
      description: "The change is sent to the owner for approval before the stock changes.",
      details: [
        { label: "Product", value: record.product.name },
        {
          label: "On hand / Available",
          value: auto.restocked
            ? `${record.quantity} → ${parsed} → ${auto.quantity} (Auto-restocked +${auto.transferredFromReserve} from Reserve Stock)`
            : `${record.quantity} → ${parsed}`,
        },
        {
          label: "Reserve Stock",
          value: auto.restocked
            ? `${record.reservedQty} → ${extra.parsedReserve} → ${auto.reservedQty}`
            : `${record.reservedQty} → ${extra.parsedReserve}`,
        },
        {
          label: "Reorder Threshold",
          value: demandMultiplier > 1
            ? `${record.reorderLevel} → ${effectiveReorder} (Base ${extra.parsedReorder} × ${demandMultiplier} In-Demand)`
            : `${record.reorderLevel} → ${extra.parsedReorder}`,
        },
      ],
      confirmLabel: "Submit Request",
    }))) return
    setIsSaving(true)
    try {
      await adjustStock(record.productId, parsed, {
        reorderLevel: extra.parsedReorder,
        reservedQty: extra.parsedReserve,
      })
      toast.success("Change request submitted for owner approval", {
        description: `Inventory adjustment request for "${record.product.name}" has been sent for owner review.`,
      })
      onDone()
    } catch (error) {
      toast.error("Stock not updated", { description: getAdminErrorMessage(error) })
    } finally {
      setIsSaving(false)
    }
  }

  async function handleDelete() {
    if (!record) return
    setIsDeleting(true)
    try {
      await deleteInventory(record.productId)
      toast.success("Removal request submitted for owner approval", {
        description: `Request to remove inventory record for "${record.product.name}" has been sent for owner review.`,
      })
      setShowDeleteDialog(false)
      onDone()
    } catch (error) {
      toast.error("Could not remove inventory record", { description: getAdminErrorMessage(error) })
      setShowDeleteDialog(false)
    } finally {
      setIsDeleting(false)
    }
  }

  const parsedPreviewQty = Number.isInteger(Number(quantity)) && Number(quantity) >= 0 ? Number(quantity) : (record?.quantity ?? 0)
  const parsedPreviewBaseReorder = Number.isInteger(Number(reorderLevel)) && Number(reorderLevel) >= 0 ? Number(reorderLevel) : (record?.baseReorderLevel ?? record?.reorderLevel ?? 30)
  const parsedPreviewEffectiveReorder = effectiveThresholdFor(parsedPreviewBaseReorder)
  const parsedPreviewReserve = Number.isInteger(Number(reserveStock)) && Number(reserveStock) >= 0 ? Number(reserveStock) : (record?.reservedQty ?? 0)
  const livePreview = previewAutoRestock({
    quantity: parsedPreviewQty,
    reservedQty: parsedPreviewReserve,
    reorderLevel: parsedPreviewEffectiveReorder,
  })
  const isAtOrBelowThreshold = parsedPreviewQty <= parsedPreviewEffectiveReorder

  return (
    <>
      <Sheet open={Boolean(record)} onOpenChange={(open) => { if (!open) onClose() }}>
        <SheetContent className="admin-surface w-full sm:max-w-md overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Adjust stock</SheetTitle>
            <SheetDescription>{record ? `${record.product.name} · ${record.product.sku}` : ""}</SheetDescription>
          </SheetHeader>
          {record && (
            <div className="space-y-5 px-4 pb-6">
              <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 surface-card p-3 text-sm">
                <div><dt className="text-xs text-muted-foreground">On hand</dt><dd className="mt-0.5 font-medium tabular-nums">{formatCount(record.quantity)}</dd></div>
                <div><dt className="text-xs text-muted-foreground">Available</dt><dd className="mt-0.5 font-medium tabular-nums">{formatCount(availableStock(record))}</dd></div>
                <div><dt className="text-xs text-muted-foreground">Reserve Stock</dt><dd className="mt-0.5 font-medium tabular-nums">{formatCount(record.reservedQty)}</dd></div>
                <div>
                  <dt className="text-xs text-muted-foreground">Reorder Threshold</dt>
                  <dd className="mt-0.5 font-medium tabular-nums">
                    {formatCount(record.reorderLevel)}
                    {record.isWeeklyInDemand && (
                      <span className="block text-[10px] font-medium text-amber-600 dark:text-amber-400">
                        Base {formatCount(record.baseReorderLevel ?? record.reorderLevel)} × 2
                      </span>
                    )}
                  </dd>
                </div>
              </dl>

              <div className="space-y-2">
                <Label htmlFor="stock-quantity">Stock quantity / Units</Label>
                <StockQuantityInput id="stock-quantity" value={quantity} onValueChange={setQuantity} disabled={isSaving || isDeleting} />
                <p className="text-xs text-muted-foreground">Set new target on-hand stock directly, or add/reduce by units.</p>
              </div>

              <div className="grid grid-cols-2 gap-3 items-start">
                <div className="space-y-1.5">
                  <Label htmlFor="stock-reorder-threshold" className="whitespace-nowrap">Reorder Threshold</Label>
                  <StockQuantityInput
                    id="stock-reorder-threshold"
                    value={reorderLevel}
                    onValueChange={setReorderLevel}
                    disabled={isSaving || isDeleting}
                  />
                  {record.isWeeklyInDemand ? (
                    <p className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                      In-Demand ×2 → Effective: {formatCount(parsedPreviewEffectiveReorder)}
                    </p>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">Auto-restock trigger level</p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="stock-reserve-safety" className="whitespace-nowrap">Reserve Stock</Label>
                  <StockQuantityInput
                    id="stock-reserve-safety"
                    value={reserveStock}
                    onValueChange={setReserveStock}
                    disabled={isSaving || isDeleting}
                  />
                  <p className="text-[11px] text-muted-foreground">Safety stock (separate)</p>
                </div>
              </div>

              {isAtOrBelowThreshold && (
                livePreview.restocked ? (
                  <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300">
                    <p className="font-medium">Auto-Restock on Low Stock active</p>
                    <p className="mt-0.5">
                      Available stock ({formatCount(parsedPreviewQty)}) is at or below Reorder Threshold ({formatCount(parsedPreviewEffectiveReorder)}).{" "}
                      <strong>{formatCount(livePreview.transferredFromReserve)} unit(s)</strong> will automatically transfer from Reserve Stock into On hand (resulting in{" "}
                      <strong>{formatCount(livePreview.quantity)} On hand / Available</strong> and{" "}
                      <strong>{formatCount(livePreview.reservedQty)} Reserve Stock</strong>) and update Last restock.
                    </p>
                  </div>
                ) : (
                  <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
                    <p className="font-medium">Low Stock (Reserve Stock is 0)</p>
                    <p className="mt-0.5">
                      Available stock ({formatCount(parsedPreviewQty)}) is at or below Reorder Threshold ({formatCount(parsedPreviewEffectiveReorder)}) and Reserve Stock is 0. No stock will be added and status will remain Low Stock.
                    </p>
                  </div>
                )
              )}

              <div className="space-y-2">
                <Button className="w-full" variant="secondary" onClick={() => void handleSetStock()} disabled={isSaving || isDeleting}>
                  Set On-Hand Stock to {quantity.trim() || "0"} &amp; Save Settings
                </Button>
                <div className="flex gap-2">
                  <Button className="flex-1" variant="outline" onClick={() => void adjust("add")} disabled={isSaving || isDeleting}>
                    {isSaving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plus data-icon="inline-start" aria-hidden="true" />}Add units
                  </Button>
                  <Button variant="outline" className="flex-1" onClick={() => void adjust("reduce")} disabled={isSaving || isDeleting}>
                    <Minus data-icon="inline-start" aria-hidden="true" />Reduce units
                  </Button>
                </div>
              </div>

              <div className="border-t border-border pt-4">
                <Button
                  type="button"
                  variant="destructive"
                  className="w-full"
                  onClick={() => setShowDeleteDialog(true)}
                  disabled={isSaving || isDeleting}
                >
                  <Trash2 className="size-3.5" data-icon="inline-start" aria-hidden="true" />
                  Remove Inventory Record
                </Button>
              </div>

              <p className="text-xs leading-5 text-muted-foreground">
                Stock adjustments are submitted for owner approval. Live inventory remains unchanged until an owner approves the request.
              </p>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {record && (
        <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove Inventory Record?</AlertDialogTitle>
              <AlertDialogDescription>
                Are you sure you want to remove the inventory record for &ldquo;{record.product.name}&rdquo; ({record.product.sku})? The product will remain in the catalogue with 0 stock.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={isDeleting}
                onClick={(e) => {
                  e.preventDefault()
                  void handleDelete()
                }}
              >
                {isDeleting ? "Removing…" : "Remove Record"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  )
}
