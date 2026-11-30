import { Prisma, RequestStatus, RequestType } from '@prisma/client';

import { prisma } from '../../config/database';
import { AppError } from '../../utils/AppError';
import { DEFAULT_REORDER_LEVEL, computeAutoRestock } from './inventory.constants';
import { notifyStockLevelChange } from '../notifications/notification.triggers';
import { parseDescription } from '../request/request.types';

const inventoryInclude = {
  product: { select: { id: true, name: true, sku: true, slug: true } },
} satisfies Prisma.InventoryInclude;

type RawInventoryWithProduct = Prisma.InventoryGetPayload<{ include: typeof inventoryInclude }>;

export type InventoryWithProduct = RawInventoryWithProduct & {
  isBestSeller?: boolean;
  quantitySold?: number;
  product: RawInventoryWithProduct['product'] & {
    isBestSeller?: boolean;
    quantitySold?: number;
  };
};

export interface ProductSalesRank {
  salesByProductId: Map<string, number>;
  bestSellerProductIds: Set<string>;
  maxUnitsSold: number;
}

/**
 * Computes lifetime non-cancelled units sold per product and identifies the
 * top/best-selling product(s) with the highest sales volume (> 0).
 */
export async function getProductSalesMap(): Promise<ProductSalesRank> {
  const grouped = await prisma.orderItem.groupBy({
    by: ['productId'],
    where: { order: { status: { not: 'CANCELLED' } } },
    _sum: { quantity: true },
  });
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
  return { salesByProductId, bestSellerProductIds, maxUnitsSold };
}

function attachBestSellerToInventory(item: RawInventoryWithProduct, sales: ProductSalesRank): InventoryWithProduct {
  const quantitySold = sales.salesByProductId.get(item.productId) ?? 0;
  const isBestSeller = sales.bestSellerProductIds.has(item.productId);
  return {
    ...item,
    isBestSeller,
    quantitySold,
    product: {
      ...item.product,
      isBestSeller,
      quantitySold,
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
  private async ensureAutoRestocked(item: InventoryWithProduct): Promise<InventoryWithProduct> {
    const auto = computeAutoRestock({
      quantity: item.quantity,
      reservedQty: item.reservedQty,
      reorderLevel: item.reorderLevel,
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
    await notifyStockLevelChange({ productId: item.productId, previousQuantity: item.quantity });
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

    const restocked = await Promise.all(rawInventory.map((item) => this.ensureAutoRestocked(item)));
    const enriched = restocked.map((item) => attachBestSellerToInventory(item, sales));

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
    const restocked = await this.ensureAutoRestocked(inventory);
    return attachBestSellerToInventory(restocked, sales);
  }

  /**
   * Products whose on-hand quantity has dropped to or below their reorder
   * level. Filtered in application code rather than a `where` clause because
   * Prisma cannot compare two columns of the same row (quantity <=
   * reorderLevel) without a raw query.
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
    const allInventory = await Promise.all(rawInventory.map((item) => this.ensureAutoRestocked(item)));
    return allInventory
      .filter((item) => item.quantity <= item.reorderLevel)
      .map((item) => attachBestSellerToInventory(item, sales));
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
    await notifyStockLevelChange({ productId, previousQuantity: null });
    return created;
  }

  async adjustStock(
    productId: string,
    targetQuantity: number,
    options?: { reorderLevel?: number; reservedQty?: number },
  ): Promise<InventoryWithProduct> {
    const { updated, previousQuantity } = await prisma.$transaction(async (tx) => {
      const inventory = await tx.inventory.findUnique({ where: { productId } });
      if (!inventory) {
        throw new AppError('Inventory record not found for this product.', 404);
      }

      const auto = computeAutoRestock({
        quantity: targetQuantity,
        reservedQty: options?.reservedQty ?? inventory.reservedQty,
        reorderLevel: options?.reorderLevel ?? inventory.reorderLevel,
      });

      const next = await tx.inventory.update({
        where: { productId },
        data: {
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: auto.reorderLevel,
          lastRestockedAt: auto.restocked || auto.quantity > inventory.quantity ? new Date() : undefined,
        },
        include: inventoryInclude,
      });
      return { updated: next, previousQuantity: inventory.quantity };
    });
    await notifyStockLevelChange({ productId, previousQuantity });
    return updated;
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
    let previousQuantity = 0;
    const updated = await prisma.$transaction(async (tx) => {
      const product = await tx.product.findFirst({ where: { id: productId, deletedAt: null } });
      if (!product) {
        throw new AppError('Product not found.', 404);
      }

      const existing = await tx.inventory.findUnique({ where: { productId } });
      previousQuantity = existing?.quantity ?? 0;

      const auto = computeAutoRestock({
        quantity: previousQuantity + quantity,
        reservedQty: options?.reservedQty ?? existing?.reservedQty ?? 0,
        reorderLevel: options?.reorderLevel ?? existing?.reorderLevel ?? DEFAULT_REORDER_LEVEL,
      });

      return tx.inventory.upsert({
        where: { productId },
        update: {
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: auto.reorderLevel,
          lastRestockedAt: new Date(),
        },
        create: {
          productId,
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: auto.reorderLevel,
          warehouseLocation: 'Main Warehouse',
          lastRestockedAt: new Date(),
        },
        include: inventoryInclude,
      });
    });
    await notifyStockLevelChange({ productId, previousQuantity });
    return updated;
  }

  async reduceStock(
    productId: string,
    quantity: number,
    options?: { reorderLevel?: number; reservedQty?: number },
  ): Promise<InventoryWithProduct> {
    let previousQuantity = 0;
    const updated = await prisma.$transaction(async (tx) => {
      const inventory = await tx.inventory.findUnique({ where: { productId } });
      if (!inventory) {
        throw new AppError('Inventory record not found for this product.', 404);
      }
      if (quantity > inventory.quantity) {
        throw new AppError(`Insufficient stock to reduce. Current quantity: ${inventory.quantity}.`, 400);
      }

      previousQuantity = inventory.quantity;
      const auto = computeAutoRestock({
        quantity: inventory.quantity - quantity,
        reservedQty: options?.reservedQty ?? inventory.reservedQty,
        reorderLevel: options?.reorderLevel ?? inventory.reorderLevel,
      });

      return tx.inventory.update({
        where: { productId },
        data: {
          quantity: auto.quantity,
          reservedQty: auto.reservedQty,
          reorderLevel: auto.reorderLevel,
          lastRestockedAt: auto.restocked ? new Date() : undefined,
        },
        include: inventoryInclude,
      });
    });
    await notifyStockLevelChange({ productId, previousQuantity });
    return updated;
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
