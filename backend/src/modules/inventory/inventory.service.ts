import { Prisma, RequestStatus, RequestType } from '@prisma/client';

import { prisma } from '../../config/database';
import { AppError } from '../../utils/AppError';
import {
  DEFAULT_REORDER_LEVEL,
  IN_DEMAND_REORDER_MULTIPLIER,
  WEEKLY_DEMAND_WINDOW_DAYS,
  computeAutoRestock,
  computeEffectiveReorderLevel,
} from './inventory.constants';
import { notifyStockLevelChange } from '../notifications/notification.triggers';
import { parseDescription } from '../request/request.types';

const inventoryInclude = {
  product: { select: { id: true, name: true, sku: true, slug: true } },
} satisfies Prisma.InventoryInclude;

type RawInventoryWithProduct = Prisma.InventoryGetPayload<{ include: typeof inventoryInclude }>;

export type InventoryWithProduct = RawInventoryWithProduct & {
  /** Stored base Reorder Threshold before any weekly in-demand multiplier. */
  baseReorderLevel?: number;
  /** True when this product is the top-selling / in-demand item over the past 7 days (2x Reorder Threshold). */
  isWeeklyInDemand?: boolean;
  /** Units sold in the last 7 days (non-cancelled orders). */
  weeklyQuantitySold?: number;
  /** Active Reorder Threshold multiplier (2 for weekly in-demand items, 1 otherwise). */
  reorderMultiplier?: number;
  isBestSeller?: boolean;
  quantitySold?: number;
  product: RawInventoryWithProduct['product'] & {
    isBestSeller?: boolean;
    quantitySold?: number;
    isWeeklyInDemand?: boolean;
    weeklyQuantitySold?: number;
  };
};

export interface ProductSalesRank {
  salesByProductId: Map<string, number>;
  bestSellerProductIds: Set<string>;
  maxUnitsSold: number;
  weeklySalesByProductId: Map<string, number>;
  weeklyInDemandProductIds: Set<string>;
  maxWeeklyUnitsSold: number;
}

/**
 * Computes lifetime and rolling 7-day (weekly) non-cancelled units sold per
 * product. Lifetime top-seller(s) receive the Best Seller badge & pinning;
 * weekly top-seller(s) are flagged as in-demand and automatically receive a
 * 2x effective Reorder Threshold (e.g. base 10 -> 20).
 */
export async function getProductSalesMap(client: Pick<typeof prisma, 'orderItem'> = prisma): Promise<ProductSalesRank> {
  const weekStart = new Date(Date.now() - WEEKLY_DEMAND_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const [grouped, weeklyGrouped] = await Promise.all([
    client.orderItem.groupBy({
      by: ['productId'],
      where: { order: { status: { not: 'CANCELLED' } } },
      _sum: { quantity: true },
    }),
    client.orderItem.groupBy({
      by: ['productId'],
      where: { order: { status: { not: 'CANCELLED' }, createdAt: { gte: weekStart } } },
      _sum: { quantity: true },
    }),
  ]);

  const salesByProductId = new Map<string, number>();
  let maxUnitsSold = 0;
  for (const row of grouped) {
    const units = row._sum.quantity ?? 0;
    if (units > 0) {
      salesByProductId.set(row.productId, units);
      if (units > maxUnitsSold) {
        maxUnitsSold = units;
      }
    }
  }
  const bestSellerProductIds = new Set<string>();
  if (maxUnitsSold > 0) {
    for (const [pid, units] of salesByProductId.entries()) {
      if (units === maxUnitsSold) {
        bestSellerProductIds.add(pid);
      }
    }
  }

  const weeklySalesByProductId = new Map<string, number>();
  let maxWeeklyUnitsSold = 0;
  for (const row of weeklyGrouped) {
    const units = row._sum.quantity ?? 0;
    if (units > 0) {
      weeklySalesByProductId.set(row.productId, units);
      if (units > maxWeeklyUnitsSold) {
        maxWeeklyUnitsSold = units;
      }
    }
  }
  const weeklyInDemandProductIds = new Set<string>();
  if (maxWeeklyUnitsSold > 0) {
    for (const [pid, units] of weeklySalesByProductId.entries()) {
      if (units === maxWeeklyUnitsSold) {
        weeklyInDemandProductIds.add(pid);
      }
    }
  }

  return {
    salesByProductId,
    bestSellerProductIds,
    maxUnitsSold,
    weeklySalesByProductId,
    weeklyInDemandProductIds,
    maxWeeklyUnitsSold,
  };
}

function attachSalesAndDemandToInventory(item: RawInventoryWithProduct, sales: ProductSalesRank): InventoryWithProduct {
  const quantitySold = sales.salesByProductId.get(item.productId) ?? 0;
  const isBestSeller = sales.bestSellerProductIds.has(item.productId);
  const weeklyQuantitySold = sales.weeklySalesByProductId.get(item.productId) ?? 0;
  const isWeeklyInDemand = sales.weeklyInDemandProductIds.has(item.productId);
  const baseReorderLevel = item.reorderLevel;
  const effectiveReorderLevel = computeEffectiveReorderLevel(baseReorderLevel, isWeeklyInDemand);
  const reorderMultiplier = isWeeklyInDemand ? IN_DEMAND_REORDER_MULTIPLIER : 1;

  return {
    ...item,
    reorderLevel: effectiveReorderLevel,
    baseReorderLevel,
    isWeeklyInDemand,
    weeklyQuantitySold,
    reorderMultiplier,
    isBestSeller,
    quantitySold,
    product: {
      ...item.product,
      isBestSeller,
      quantitySold,
      isWeeklyInDemand,
      weeklyQuantitySold,
    },
  };
}

export interface InventoryListFilters {
  page?: number;
  limit?: number;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface PaginatedInventory {
  inventory: InventoryWithProduct[];
  pagination: PaginationMeta;
}

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 50;

export class InventoryService {
  private async ensureAutoRestocked(
    item: RawInventoryWithProduct,
    sales: ProductSalesRank,
  ): Promise<RawInventoryWithProduct> {
    const isWeeklyInDemand = sales.weeklyInDemandProductIds.has(item.productId);
    const effectiveReorderLevel = computeEffectiveReorderLevel(item.reorderLevel, isWeeklyInDemand);
    const auto = computeAutoRestock({
      quantity: item.quantity,
      reservedQty: item.reservedQty,
      reorderLevel: effectiveReorderLevel,
    });
    if (!auto.restocked) {
      return item;
    }
    const updated = await prisma.inventory.update({
      where: { productId: item.productId },
      data: {
        quantity: auto.quantity,
        reservedQty: auto.reservedQty,
        lastRestockedAt: new Date(),
      },
      include: inventoryInclude,
    });
    await notifyStockLevelChange({
      productId: item.productId,
      previousQuantity: item.quantity,
      previousReservedQty: item.reservedQty,
      transferredFromReserve: auto.transferredFromReserve,
    });
    return updated;
  }

  async getAllInventory(filters: InventoryListFilters): Promise<PaginatedInventory> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;

    const where: Prisma.InventoryWhereInput = {
      product: { deletedAt: null },
    };

    const [rawInventory, sales] = await Promise.all([
      prisma.inventory.findMany({
        where,
        include: inventoryInclude,
        orderBy: { updatedAt: 'desc' },
      }),
      getProductSalesMap(),
    ]);

    const restocked = await Promise.all(rawInventory.map((item) => this.ensureAutoRestocked(item, sales)));
    const enriched = restocked.map((item) => attachSalesAndDemandToInventory(item, sales));

    // Pin Best Seller(s) at the very top, then sort by recorded sales volume, then by updatedAt desc.
    enriched.sort((a, b) => {
      if (Boolean(a.isBestSeller) !== Boolean(b.isBestSeller)) {
        return a.isBestSeller ? -1 : 1;
      }
      const salesDiff = (b.quantitySold ?? 0) - (a.quantitySold ?? 0);
      if (salesDiff !== 0) return salesDiff;
      return b.updatedAt.getTime() - a.updatedAt.getTime();
    });

    const total = enriched.length;
    const inventory = enriched.slice((page - 1) * limit, (page - 1) * limit + limit);

    return {
      inventory,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getInventoryByProductId(productId: string): Promise<InventoryWithProduct> {
    const [inventory, sales] = await Promise.all([
      prisma.inventory.findUnique({ where: { productId }, include: inventoryInclude }),
      getProductSalesMap(),
    ]);
    if (!inventory) {
      throw new AppError('Inventory record not found for this product.', 404);
    }
    const restocked = await this.ensureAutoRestocked(inventory, sales);
    return attachSalesAndDemandToInventory(restocked, sales);
  }

  /**
   * Products whose on-hand quantity has dropped to or below their effective
   * reorder level (including automatic 2x scaling for weekly in-demand items).
   */
  async getLowStockReport(): Promise<InventoryWithProduct[]> {
    const [rawInventory, sales] = await Promise.all([
      prisma.inventory.findMany({
        where: { product: { deletedAt: null } },
        include: inventoryInclude,
        orderBy: { quantity: 'asc' },
      }),
      getProductSalesMap(),
    ]);
    const allInventory = await Promise.all(rawInventory.map((item) => this.ensureAutoRestocked(item, sales)));
    return allInventory
      .map((item) => attachSalesAndDemandToInventory(item, sales))
      .filter((item) => item.quantity <= item.reorderLevel);
  }

  /**
   * Catalog products that are approved, currently have no live inventory record,
   * and do not have an initial physical stock request currently pending review.
   */
  async getAvailableProductsForInitialStock() {
    const products = await prisma.product.findMany({
      where: {
        deletedAt: null,
        isActive: true,
        inventory: null,
      },
      include: {
        category: { select: { id: true, name: true, slug: true } },
        images: { orderBy: { sortOrder: 'asc' }, take: 1 },
      },
      orderBy: { name: 'asc' },
    });

    const pendingRequests = await prisma.request.findMany({
      where: {
        status: RequestStatus.PENDING,
        type: RequestType.INVENTORY_RESTOCK,
      },
      select: { description: true },
    });

    const pendingProductIds = new Set<string>();
    for (const req of pendingRequests) {
      const { payload } = parseDescription(req.description);
      if (payload?.action === 'ADD_INVENTORY') {
        const pid = payload.productId || payload.productData?.productId;
        if (pid) pendingProductIds.add(pid);
      }
    }

    return products.filter((p) => !pendingProductIds.has(p.id));
  }

  async createInventory(
    productId: string,
    quantity: number,
    reorderLevel = DEFAULT_REORDER_LEVEL,
    warehouseLocation = 'Main Warehouse',
    reservedQty = 0,
  ): Promise<InventoryWithProduct> {
    const product = await prisma.product.findFirst({ where: { id: productId, deletedAt: null } });
    if (!product) {
      throw new AppError('Product not found.', 404);
    }

    const existingInventory = await prisma.inventory.findUnique({ where: { productId } });
    if (existingInventory) {
      throw new AppError('An inventory record already exists for this product. Use Adjust to modify stock.', 400);
    }

    const auto = computeAutoRestock({ quantity, reservedQty, reorderLevel });

    const created = await prisma.inventory.create({
      data: {
        productId,
        quantity: auto.quantity,
        reservedQty: auto.reservedQty,
        reorderLevel: auto.reorderLevel,
        warehouseLocation,
        lastRestockedAt: new Date(),
      },
      include: inventoryInclude,
    });
    await notifyStockLevelChange({
      productId,
      previousQuantity: null,
      previousReservedQty: reservedQty,
      transferredFromReserve: auto.transferredFromReserve,
    });
    return created;
  }

  async adjustStock(
    productId: string,
    targetQuantity: number,
    options?: { reorderLevel?: number; reservedQty?: number },
  ): Promise<InventoryWithProduct> {
    const sales = await getProductSalesMap();
    const isWeeklyInDemand = sales.weeklyInDemandProductIds.has(productId);
    const { updated, previousQuantity, previousReservedQty, transferredFromReserve } = await prisma.$transaction(async (tx) => {
      const inventory = await tx.inventory.findUnique({ where: { productId } });
      if (!inventory) {
        throw new AppError('Inventory record not found for this product.', 404);
      }

      const baseReorderLevel = options?.reorderLevel ?? inventory.reorderLevel;
      const effectiveReorderLevel = computeEffectiveReorderLevel(baseReorderLevel, isWeeklyInDemand);
      const inputReservedQty = options?.reservedQty ?? inventory.reservedQty;
      const auto = computeAutoRestock({
        quantity: targetQuantity,
        reservedQty: inputReservedQty,
        reorderLevel: effectiveReorderLevel,
      });

      const next = await tx.inventory.update({
        where: { productId },
        data: {
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: baseReorderLevel,
          lastRestockedAt: auto.restocked || auto.quantity > inventory.quantity ? new Date() : undefined,
        },
        include: inventoryInclude,
      });
      return {
        updated: next,
        previousQuantity: inventory.quantity,
        previousReservedQty: inputReservedQty,
        transferredFromReserve: auto.transferredFromReserve,
      };
    });
    await notifyStockLevelChange({ productId, previousQuantity, previousReservedQty, transferredFromReserve });
    return attachSalesAndDemandToInventory(updated, sales);
  }

  async deleteInventory(productId: string): Promise<void> {
    const inventory = await prisma.inventory.findUnique({ where: { productId } });
    if (!inventory) {
      throw new AppError('Inventory record not found for this product.', 404);
    }
    await prisma.inventory.delete({ where: { productId } });
  }

  async addStock(
    productId: string,
    quantity: number,
    options?: { reorderLevel?: number; reservedQty?: number },
  ): Promise<InventoryWithProduct> {
    const sales = await getProductSalesMap();
    const isWeeklyInDemand = sales.weeklyInDemandProductIds.has(productId);
    let previousQuantity = 0;
    let previousReservedQty = 0;
    let transferredFromReserve = 0;
    const updated = await prisma.$transaction(async (tx) => {
      const product = await tx.product.findFirst({ where: { id: productId, deletedAt: null } });
      if (!product) {
        throw new AppError('Product not found.', 404);
      }

      const existing = await tx.inventory.findUnique({ where: { productId } });
      previousQuantity = existing?.quantity ?? 0;
      previousReservedQty = options?.reservedQty ?? existing?.reservedQty ?? 0;

      const baseReorderLevel = options?.reorderLevel ?? existing?.reorderLevel ?? DEFAULT_REORDER_LEVEL;
      const effectiveReorderLevel = computeEffectiveReorderLevel(baseReorderLevel, isWeeklyInDemand);
      const auto = computeAutoRestock({
        quantity: previousQuantity + quantity,
        reservedQty: previousReservedQty,
        reorderLevel: effectiveReorderLevel,
      });
      transferredFromReserve = auto.transferredFromReserve;

      return tx.inventory.upsert({
        where: { productId },
        update: {
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: baseReorderLevel,
          lastRestockedAt: new Date(),
        },
        create: {
          productId,
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: baseReorderLevel,
          warehouseLocation: 'Main Warehouse',
          lastRestockedAt: new Date(),
        },
        include: inventoryInclude,
      });
    });
    await notifyStockLevelChange({ productId, previousQuantity, previousReservedQty, transferredFromReserve });
    return attachSalesAndDemandToInventory(updated, sales);
  }

  async reduceStock(
    productId: string,
    quantity: number,
    options?: { reorderLevel?: number; reservedQty?: number },
  ): Promise<InventoryWithProduct> {
    const sales = await getProductSalesMap();
    const isWeeklyInDemand = sales.weeklyInDemandProductIds.has(productId);
    let previousQuantity = 0;
    let previousReservedQty = 0;
    let transferredFromReserve = 0;
    const updated = await prisma.$transaction(async (tx) => {
      const inventory = await tx.inventory.findUnique({ where: { productId } });
      if (!inventory) {
        throw new AppError('Inventory record not found for this product.', 404);
      }
      if (quantity > inventory.quantity) {
        throw new AppError(`Insufficient stock to reduce. Current quantity: ${inventory.quantity}.`, 400);
      }

      previousQuantity = inventory.quantity;
      previousReservedQty = options?.reservedQty ?? inventory.reservedQty;
      const baseReorderLevel = options?.reorderLevel ?? inventory.reorderLevel;
      const effectiveReorderLevel = computeEffectiveReorderLevel(baseReorderLevel, isWeeklyInDemand);
      const auto = computeAutoRestock({
        quantity: inventory.quantity - quantity,
        reservedQty: previousReservedQty,
        reorderLevel: effectiveReorderLevel,
      });
      transferredFromReserve = auto.transferredFromReserve;

      return tx.inventory.update({
        where: { productId },
        data: {
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: baseReorderLevel,
          lastRestockedAt: auto.restocked ? new Date() : undefined,
        },
        include: inventoryInclude,
      });
    });
    await notifyStockLevelChange({ productId, previousQuantity, previousReservedQty, transferredFromReserve });
    return attachSalesAndDemandToInventory(updated, sales);
  }

  async reserveStock(productId: string, quantity: number): Promise<InventoryWithProduct> {
    return prisma.$transaction(async (tx) => {
      const inventory = await tx.inventory.findUnique({ where: { productId } });
      if (!inventory) {
        throw new AppError('Inventory record not found for this product.', 404);
      }

      const available = inventory.quantity - inventory.reservedQty;
      if (quantity > available) {
        throw new AppError(`Insufficient available stock to reserve. Available: ${available}.`, 400);
      }

      return tx.inventory.update({
        where: { productId },
        data: { reservedQty: { increment: quantity } },
        include: inventoryInclude,
      });
    });
  }

  async releaseReservedStock(productId: string, quantity: number): Promise<InventoryWithProduct> {
    return prisma.$transaction(async (tx) => {
      const inventory = await tx.inventory.findUnique({ where: { productId } });
      if (!inventory) {
        throw new AppError('Inventory record not found for this product.', 404);
      }
      if (quantity > inventory.reservedQty) {
        throw new AppError(`Cannot release more than the currently reserved quantity (${inventory.reservedQty}).`, 400);
      }

      return tx.inventory.update({
        where: { productId },
        data: { reservedQty: { decrement: quantity } },
        include: inventoryInclude,
      });
    });
  }
}

export const inventoryService = new InventoryService();
