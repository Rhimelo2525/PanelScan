import { Prisma } from '@prisma/client';

import { prisma } from '../../config/database';
import { AppError } from '../../utils/AppError';
import { slugify } from '../../utils/slugify';
import { getProductSalesMap } from '../inventory/inventory.service';
import type { ProductSalesRank } from '../inventory/inventory.service';
import type { CreateProductInput, UpdateProductInput } from './product.validation';

const productInclude = {
  category: { select: { id: true, name: true, slug: true } },
  images: { orderBy: { sortOrder: 'asc' } },
  inventory: { select: { quantity: true, reservedQty: true, reorderLevel: true } },
} satisfies Prisma.ProductInclude;

export type ProductWithRelations = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

export type PublicProduct = Omit<ProductWithRelations, 'price'> & {
  price: Prisma.Decimal | null;
  isBestSeller?: boolean;
  quantitySold?: number;
};

export const sanitizeProduct = (
  product: ProductWithRelations,
  isAuthenticated: boolean,
  sales?: ProductSalesRank,
): PublicProduct => {
  const quantitySold = sales ? (sales.salesByProductId.get(product.id) ?? 0) : 0;
  const isBestSeller = sales ? sales.bestSellerProductIds.has(product.id) : false;
  if (!isAuthenticated) {
    return {
      ...product,
      price: null,
      isBestSeller,
      quantitySold,
    };
  }
  return {
    ...product,
    isBestSeller,
    quantitySold,
  };
};

export interface ProductFilters {
  page?: number;
  limit?: number;
  search?: string;
  categoryId?: string;
  isFeatured?: boolean;
  minPrice?: number;
  maxPrice?: number;
  sortBy?: 'price' | 'name' | 'createdAt';
  sortOrder?: 'asc' | 'desc';
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface PaginatedProducts {
  products: PublicProduct[];
  pagination: PaginationMeta;
}

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const DEFAULT_FEATURED_LIMIT = 8;

const buildOrderBy = (
  sortBy: ProductFilters['sortBy'],
  sortOrder: ProductFilters['sortOrder'],
): Prisma.ProductOrderByWithRelationInput => {
  const direction = sortOrder ?? 'desc';
  if (sortBy === 'price') return { price: direction };
  if (sortBy === 'name') return { name: direction };
  return { createdAt: direction };
};

export class ProductService {
  async getProducts(filters: ProductFilters, isAuthenticated = false, isStaff = false): Promise<PaginatedProducts> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;

    const where: Prisma.ProductWhereInput = {
      deletedAt: null,
      ...(isStaff ? {} : { isActive: true }),
      ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
      ...(filters.isFeatured !== undefined ? { isFeatured: filters.isFeatured } : {}),
      ...(filters.search
        ? {
            OR: [
              { name: { contains: filters.search, mode: 'insensitive' } },
              { description: { contains: filters.search, mode: 'insensitive' } },
              { sku: { contains: filters.search, mode: 'insensitive' } },
              // The material field holds the panel's colour ("White Oak").
              { material: { contains: filters.search, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(filters.minPrice !== undefined || filters.maxPrice !== undefined
        ? {
            price: {
              ...(filters.minPrice !== undefined ? { gte: filters.minPrice } : {}),
              ...(filters.maxPrice !== undefined ? { lte: filters.maxPrice } : {}),
            },
          }
        : {}),
    };

    const [allProducts, sales] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: buildOrderBy(filters.sortBy, filters.sortOrder),
        include: productInclude,
      }),
      getProductSalesMap(),
    ]);

    const sanitized = allProducts.map((p) => sanitizeProduct(p, isAuthenticated, sales));

    // When not explicitly sorting by price or name, pin the Best Seller(s) to the top of the list.
    if (filters.sortBy !== 'price' && filters.sortBy !== 'name' && sales.maxUnitsSold > 0) {
      sanitized.sort((a, b) => {
        if (Boolean(a.isBestSeller) !== Boolean(b.isBestSeller)) {
          return a.isBestSeller ? -1 : 1;
        }
        return (b.quantitySold ?? 0) - (a.quantitySold ?? 0);
      });
    }

    const total = sanitized.length;
    const products = sanitized.slice((page - 1) * limit, (page - 1) * limit + limit);

    return {
      products,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getFeaturedProducts(limit?: number, isAuthenticated = false): Promise<PaginatedProducts> {
    return this.getProducts({ isFeatured: true, limit: limit ?? DEFAULT_FEATURED_LIMIT }, isAuthenticated);
  }

  async getProductsByCategory(categoryId: string, filters: ProductFilters, isAuthenticated = false): Promise<PaginatedProducts> {
    const category = await prisma.category.findUnique({ where: { id: categoryId } });
    if (!category) {
      throw new AppError('Category not found.', 404);
    }
    return this.getProducts({ ...filters, categoryId }, isAuthenticated);
  }

  async getProductById(id: string, isAuthenticated = false, isStaff = false): Promise<PublicProduct> {
    const [product, sales] = await Promise.all([
      prisma.product.findFirst({
        where: {
          id,
          deletedAt: null,
          ...(isStaff ? {} : { isActive: true }),
        },
        include: productInclude,
      }),
      getProductSalesMap(),
    ]);
    if (!product) {
      throw new AppError('Product not found.', 404);
    }
    return sanitizeProduct(product, isAuthenticated, sales);
  }

  async createProduct(input: CreateProductInput): Promise<ProductWithRelations> {
    const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
    if (!category) {
      throw new AppError('Category not found.', 404);
    }

    const trimmedSku = input.sku.trim();

    // Verify SKU uniqueness against active products
    const skuConflict = await prisma.product.findFirst({
      where: {
        sku: { equals: trimmedSku, mode: 'insensitive' },
        deletedAt: null,
      },
    });
    if (skuConflict) {
      throw new AppError('A product with this name or product code already exists.', 409);
    }

    // Resolve and verify slug
    let slug: string;
    if (input.slug) {
      const trimmedSlug = input.slug.trim().toLowerCase();
      const slugConflict = await prisma.product.findFirst({
        where: {
          slug: { equals: trimmedSlug, mode: 'insensitive' },
          deletedAt: null,
        },
      });
      if (slugConflict) {
        throw new AppError('A product with this name or product code already exists.', 409);
      }
      slug = trimmedSlug;
    } else {
      // Auto-generate slug from name. If taken in database, disambiguate so creation never fails on slug
      const baseSlug = slugify(input.name);
      slug = baseSlug;
      let counter = 1;
      while (true) {
        const existingSlug = await prisma.product.findUnique({
          where: { slug },
          select: { id: true },
        });
        if (!existingSlug) {
          break;
        }
        if (counter === 1) {
          const skuSlug = slugify(trimmedSku);
          slug = skuSlug ? `${baseSlug}-${skuSlug}` : `${baseSlug}-${counter + 1}`;
        } else {
          slug = `${baseSlug}-${counter}`;
        }
        counter++;
      }
    }

    return prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          categoryId: input.categoryId,
          name: input.name,
          slug,
          description: input.description,
          sku: trimmedSku,
          price: input.price,
          width: input.width,
          height: input.height,
          thickness: input.thickness,
          unit: input.unit ?? 'panel',
          material: input.material,
          panelProfile: input.panelProfile,
          grooveCount: input.panelProfile === 'FLAT' ? null : input.grooveCount,
          surfaceImageUrl: input.surfaceImageUrl,
          isActive: input.isActive ?? true,
          isFeatured: input.isFeatured ?? false,
          images: input.images ? { create: input.images } : undefined,
        },
      });

      return tx.product.findUniqueOrThrow({
        where: { id: product.id },
        include: productInclude,
      });
    });
  }

  async updateProduct(id: string, input: UpdateProductInput): Promise<ProductWithRelations> {
    const existing = await prisma.product.findFirst({ where: { id, deletedAt: null } });
    if (!existing) {
      throw new AppError('Product not found.', 404);
    }

    if (input.categoryId) {
      const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
      if (!category) {
        throw new AppError('Category not found.', 404);
      }
    }

    const trimmedSku = input.sku?.trim();
    const trimmedSlug = input.slug?.trim().toLowerCase();

    if (trimmedSlug || trimmedSku) {
      const conflict = await prisma.product.findFirst({
        where: {
          id: { not: id },
          deletedAt: null,
          OR: [
            ...(trimmedSlug ? [{ slug: { equals: trimmedSlug, mode: 'insensitive' as const } }] : []),
            ...(trimmedSku ? [{ sku: { equals: trimmedSku, mode: 'insensitive' as const } }] : []),
          ],
        },
      });
      if (conflict) {
        throw new AppError('A product with this name or product code already exists.', 409);
      }
    }

    const { images, stock: _stock, reorderLevel: _reorderLevel, ...scalarFields } = input;
    if (trimmedSku) {
      scalarFields.sku = trimmedSku;
    }
    if (trimmedSlug) {
      scalarFields.slug = trimmedSlug;
    }

    return prisma.$transaction(async (tx) => {
      if (images) {
        await tx.productImage.deleteMany({ where: { productId: id } });
      }

      return tx.product.update({
        where: { id },
        data: {
          ...scalarFields,
          images: images ? { create: images } : undefined,
        },
        include: productInclude,
      });
    });
  }

  async softDeleteProduct(id: string): Promise<ProductWithRelations> {
    const existing = await prisma.product.findFirst({ where: { id, deletedAt: null } });
    if (!existing) {
      throw new AppError('Product not found.', 404);
    }

    const shortId = id.slice(0, 8);
    const timestamp = Date.now();
    return prisma.product.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        isActive: false,
        sku: `${existing.sku}__archived_${shortId}_${timestamp}`,
        slug: `${existing.slug}--archived-${shortId}-${timestamp}`,
      },
      include: productInclude,
    });
  }
}

export const productService = new ProductService();
