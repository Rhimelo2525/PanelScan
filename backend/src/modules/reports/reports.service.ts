import { BookingStatus, OrderStatus, PaymentStatus, Prisma, ProjectStatus, UserRole } from '@prisma/client';

import { prisma } from '../../config/database';
import { containsText, searchWords } from '../../utils/searchWhere';
import type {
  BookingReportRow,
  BookingsReport,
  DateRangeFilters,
  InventoryReport,
  InventoryReportRow,
  OrderReportRow,
  OrderStatusFilter,
  OrdersReport,
  PaginatedListFilters,
  ProjectReportRow,
  ProjectsReport,
  SalesReport,
  StatusBreakdown,
} from './reports.types';

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;

const toStatusBreakdown = <TStatus extends string>(
  rows: Array<{ status: TStatus; _count: { _all: number } }>,
): StatusBreakdown[] => rows.map((row) => ({ status: row.status, count: row._count._all }));

/** Every date-filterable model in this module uses `createdAt`, except Inventory (see getInventoryReport). */
const buildCreatedAtWhere = (filters: DateRangeFilters): { createdAt?: { gte?: Date; lte?: Date } } => {
  if (!filters.dateFrom && !filters.dateTo) return {};
  return {
    createdAt: {
      ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
      ...(filters.dateTo ? { lte: filters.dateTo } : {}),
    },
  };
};

const paginationMeta = (page: number, limit: number, total: number) => ({
  page,
  limit,
  total,
  totalPages: Math.max(1, Math.ceil(total / limit)),
});

// Every product's CURRENT primary image (order items snapshot productName/
// unitPrice/quantity at purchase time, but never an image - see the
// OrderReportItem doc comment in reports.types.ts). Same
// `images: { where: { isPrimary: true }, take: 1 }` shape already used by
// cart.service.ts for the same "one thumbnail per line item" purpose.
const orderItemsInclude = {
  select: {
    id: true,
    productId: true,
    productName: true,
    unitPrice: true,
    quantity: true,
    lineTotal: true,
    product: { select: { images: { where: { isPrimary: true }, take: 1, select: { url: true, altText: true } } } },
  },
} satisfies Prisma.Order$itemsArgs;

type OrderWithRelations = Prisma.OrderGetPayload<{
  include: {
    customer: { select: { firstName: true; lastName: true } };
    items: typeof orderItemsInclude;
    payment: { select: { status: true } };
    delivery: {
      select: {
        id: true;
        deliveryStatus: true;
        courierName: true;
        trackingNumber: true;
        approvalStatus: true;
        requestedAt: true;
        approvedAt: true;
        declinedAt: true;
        declineReason: true;
        quotedAt: true;
        vehicleType: true;
        shippingFee: true;
        lalamoveOrderId: true;
        trackingUrl: true;
        providerMetadata: true;
      };
    };
  };
}>;

export class ReportsService {
  /**
   * Financial ("Sales") view: OWNER-only `summary.totalRevenue`/
   * `averageOrderValue` come from PAID payments (`paidAt` filtered) - the
   * same "revenue = money actually collected" definition used by the
   * Analytics module, kept consistent across the API rather than inventing
   * a second meaning of "revenue" here. Per-row `totalAmount` (also
   * OWNER-only) is the order's own value regardless of payment status.
   */
  async getSalesReport(role: UserRole, filters: OrderStatusFilter & { search?: string }): Promise<SalesReport> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;
    // The summary covers every order in the date range; the status filter and
    // the search (order number or customer) only narrow the order list.
    const where: Prisma.OrderWhereInput = buildCreatedAtWhere(filters);
    const listWhere: Prisma.OrderWhereInput = {
      ...where,
      ...(filters.status ? { status: filters.status as OrderStatus } : {}),
      ...searchWords<Prisma.OrderWhereInput>(filters.search, (word) => [
        { orderNumber: containsText(word) },
        { customer: { firstName: containsText(word) } },
        { customer: { lastName: containsText(word) } },
        { customer: { email: containsText(word) } },
      ]),
    };

    const [ordersByStatusRaw, orders, listTotal] = await Promise.all([
      prisma.order.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.order.findMany({
        where: listWhere,
        include: {
          customer: { select: { firstName: true, lastName: true } },
          items: orderItemsInclude,
          payment: { select: { status: true } },
          delivery: {
            select: {
              id: true,
              deliveryStatus: true,
              courierName: true,
              trackingNumber: true,
              approvalStatus: true,
              requestedAt: true,
              approvedAt: true,
              declinedAt: true,
              declineReason: true,
              quotedAt: true,
              vehicleType: true,
              shippingFee: true,
              lalamoveOrderId: true,
              trackingUrl: true,
              providerMetadata: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.order.count({ where: listWhere }),
    ]);

    const totalOrders = ordersByStatusRaw.reduce((sum, row) => sum + row._count._all, 0);
    const summary: SalesReport['summary'] = { totalOrders, ordersByStatus: toStatusBreakdown(ordersByStatusRaw) };

    if (role === UserRole.OWNER || role === UserRole.MODERATOR) {
      const paymentWhere: Prisma.PaymentWhereInput = {
        status: PaymentStatus.PAID,
        ...(filters.dateFrom || filters.dateTo
          ? { paidAt: { ...(filters.dateFrom ? { gte: filters.dateFrom } : {}), ...(filters.dateTo ? { lte: filters.dateTo } : {}) } }
          : {}),
      };
      const [revenueAgg, paidCount] = await Promise.all([
        prisma.payment.aggregate({ where: paymentWhere, _sum: { amount: true } }),
        prisma.payment.count({ where: paymentWhere }),
      ]);
      const totalRevenue = Number(revenueAgg._sum.amount ?? 0);
      summary.totalRevenue = totalRevenue;
      summary.averageOrderValue = paidCount > 0 ? totalRevenue / paidCount : 0;
    }

    return {
      summary,
      orders: orders.map((order) => this.toOrderRow(order, role === UserRole.OWNER || role === UserRole.MODERATOR)),
      pagination: paginationMeta(page, limit, listTotal),
    };
  }

  /**
   * Operational ("fulfillment pipeline") view: counts by status only, no
   * revenue figure in the summary at all (unlike /sales) - distinguishing
   * "how much did we sell" (sales report) from "what state is every order
   * in" (this report). Per-row `totalAmount` still follows the same
   * OWNER-only field-hiding rule as everywhere else in this module.
   */
  async getOrdersReport(role: UserRole, filters: OrderStatusFilter): Promise<OrdersReport> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;
    const where: Prisma.OrderWhereInput = {
      ...buildCreatedAtWhere(filters),
      ...(filters.status ? { status: filters.status as OrderStatus } : {}),
    };

    const [ordersByStatusRaw, orders] = await Promise.all([
      prisma.order.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.order.findMany({
        where,
        include: {
          customer: { select: { firstName: true, lastName: true } },
          items: orderItemsInclude,
          payment: { select: { status: true } },
          delivery: {
            select: {
              id: true,
              deliveryStatus: true,
              courierName: true,
              trackingNumber: true,
              approvalStatus: true,
              requestedAt: true,
              approvedAt: true,
              declinedAt: true,
              declineReason: true,
              quotedAt: true,
              vehicleType: true,
              shippingFee: true,
              lalamoveOrderId: true,
              trackingUrl: true,
              providerMetadata: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const totalOrders = ordersByStatusRaw.reduce((sum, row) => sum + row._count._all, 0);

    return {
      summary: { totalOrders, ordersByStatus: toStatusBreakdown(ordersByStatusRaw) },
      orders: orders.map((order) => this.toOrderRow(order, role === UserRole.OWNER)),
      pagination: paginationMeta(page, limit, totalOrders),
    };
  }

  private toOrderRow(order: OrderWithRelations, includeAmount: boolean): OrderReportRow {
    const paymentStatus = order.payment?.status ?? PaymentStatus.PENDING;
    const location = order.deliveryLocation as Record<string, unknown> | null;
    const deliveryMeta = order.delivery?.providerMetadata as Record<string, unknown> | null | undefined;
    const row: OrderReportRow = {
      id: order.id,
      orderNumber: order.orderNumber,
      customerId: order.customerId,
      customerName: `${order.customer.firstName} ${order.customer.lastName}`,
      status: order.status,
      moderatorApproved: Boolean(order.moderatorApproved),
      isPaid: paymentStatus === PaymentStatus.PAID,
      paymentStatus,
      shippingAddress: order.shippingAddress,
      deliveryLatitude: typeof location?.latitude === 'number' ? location.latitude : null,
      deliveryLongitude: typeof location?.longitude === 'number' ? location.longitude : null,
      recipientName: typeof location?.recipientName === 'string' ? location.recipientName : null,
      recipientPhone: typeof location?.recipientPhone === 'string' ? location.recipientPhone : null,
      deliveryStatus: order.delivery?.deliveryStatus ?? null,
      deliveryApprovalStatus: order.delivery?.approvalStatus ?? 'NOT_REQUESTED',
      deliveryRequestedAt: order.delivery?.requestedAt ?? null,
      deliveryApprovedAt: order.delivery?.approvedAt ?? null,
      deliveryDeclinedAt: order.delivery?.declinedAt ?? null,
      deliveryDeclineReason: order.delivery?.declineReason ?? null,
      deliveryId: order.delivery?.id ?? null,
      deliveryQuotedAt: order.delivery?.quotedAt ?? null,
      deliveryVehicleType: order.delivery?.vehicleType ?? null,
      deliveryVehicleLabel: typeof deliveryMeta?.vehicleLabel === 'string' ? deliveryMeta.vehicleLabel : null,
      lalamoveBookingId: order.delivery?.lalamoveOrderId ?? null,
      trackingUrl: order.delivery?.trackingUrl ?? null,
      itemCount: order.items.length,
      items: order.items.map((item) => {
        const primaryImage = item.product.images[0];
        const itemRow: OrderReportRow['items'][number] = {
          id: item.id,
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          productImage: primaryImage ? { url: primaryImage.url, altText: primaryImage.altText } : null,
        };
        if (includeAmount) {
          itemRow.unitPrice = Number(item.unitPrice);
          itemRow.lineTotal = Number(item.lineTotal);
        }
        return itemRow;
      }),
      createdAt: order.createdAt,
    };
    if (includeAmount) {
      row.totalAmount = Number(order.totalAmount);
      row.subtotal = Number(order.subtotal);
      row.shippingFee = Number(order.shippingFee);
      row.finalShippingFee = order.delivery?.shippingFee != null ? Number(order.delivery.shippingFee) : null;
    }
    return row;
  }

  /**
   * Date range filters `lastRestockedAt` (not `createdAt` - inventory rows
   * are created once alongside their product and rarely again, so
   * "restocked in this range" is the operationally meaningful filter here).
   * Low-stock detection can't be a Prisma `where` clause (Prisma can't
   * compare two columns of the same row without a raw query - the same
   * limitation documented on inventory.service.ts's getLowStockReport()
   * and reused again in the Analytics module), so this fetches every
   * matching row and paginates in application code.
   */
  async getInventoryReport(role: UserRole, filters: DateRangeFilters & PaginatedListFilters): Promise<InventoryReport> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;

    const where: Prisma.InventoryWhereInput = {
      product: { deletedAt: null },
      ...(filters.dateFrom || filters.dateTo
        ? {
            lastRestockedAt: {
              ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
              ...(filters.dateTo ? { lte: filters.dateTo } : {}),
            },
          }
        : {}),
    };

    const allInventory = await prisma.inventory.findMany({
      where,
      select: {
        productId: true,
        quantity: true,
        reservedQty: true,
        reorderLevel: true,
        lastRestockedAt: true,
        product: { select: { id: true, name: true, sku: true, price: true } },
      },
      orderBy: { quantity: 'asc' },
    });

    const total = allInventory.length;
    const lowStockCount = allInventory.filter((item) => item.quantity <= item.reorderLevel).length;
    const inStockCount = allInventory.filter((item) => item.quantity >= 51).length;
    const lowStockTierCount = allInventory.filter((item) => item.quantity >= 31 && item.quantity <= 50).length;
    const criticalStockCount = allInventory.filter((item) => item.quantity <= 30).length;
    const pageSlice = allInventory.slice((page - 1) * limit, (page - 1) * limit + limit);

    const inventory: InventoryReportRow[] = pageSlice.map((item) => {
      const row: InventoryReportRow = {
        productId: item.productId,
        productName: item.product.name,
        sku: item.product.sku,
        quantity: item.quantity,
        reservedQty: item.reservedQty,
        available: Math.max(0, item.quantity),
        reorderLevel: item.reorderLevel,
        isLowStock: item.quantity <= item.reorderLevel,
        lastRestockedAt: item.lastRestockedAt,
      };
      if (role === UserRole.OWNER) {
        row.unitPrice = Number(item.product.price);
      }
      return row;
    });

    const summary: InventoryReport['summary'] = {
      totalItems: total,
      lowStockCount,
      inStockCount,
      lowStockTierCount,
      criticalStockCount,
    };
    if (role === UserRole.OWNER) {
      summary.totalInventoryValue = allInventory.reduce((sum, item) => sum + item.quantity * Number(item.product.price), 0);
    }

    return { summary, inventory, pagination: paginationMeta(page, limit, total) };
  }

  /** Booking has no financial columns at all, so this report is identical for OWNER and MODERATOR - no role parameter needed. */
  async getBookingsReport(filters: DateRangeFilters & PaginatedListFilters & { status?: string }): Promise<BookingsReport> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;
    const where: Prisma.BookingWhereInput = {
      ...buildCreatedAtWhere(filters),
      ...(filters.status ? { status: filters.status as BookingStatus } : {}),
    };

    const [bookingsByStatusRaw, bookings] = await Promise.all([
      prisma.booking.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.booking.findMany({
        where,
        include: {
          customer: { select: { firstName: true, lastName: true } },
          installer: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const totalBookings = bookingsByStatusRaw.reduce((sum, row) => sum + row._count._all, 0);

    const bookingRows: BookingReportRow[] = bookings.map((booking) => ({
      id: booking.id,
      customerId: booking.customerId,
      customerName: `${booking.customer.firstName} ${booking.customer.lastName}`,
      installerId: booking.installerId,
      installerName: booking.installer ? `${booking.installer.firstName} ${booking.installer.lastName}` : null,
      status: booking.status,
      scheduledDate: booking.scheduledDate,
      address: booking.address,
      createdAt: booking.createdAt,
    }));

    return {
      summary: { totalBookings, bookingsByStatus: toStatusBreakdown(bookingsByStatusRaw) },
      bookings: bookingRows,
      pagination: paginationMeta(page, limit, totalBookings),
    };
  }

  /** `budget`/`totalBudget`/`averageBudget` are OWNER-only, same field-hiding rule as every other financial figure in this module. */
  async getProjectsReport(role: UserRole, filters: DateRangeFilters & PaginatedListFilters & { status?: string }): Promise<ProjectsReport> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;
    const where: Prisma.ProjectWhereInput = {
      ...buildCreatedAtWhere(filters),
      ...(filters.status ? { status: filters.status as ProjectStatus } : {}),
    };

    const [projectsByStatusRaw, projects] = await Promise.all([
      prisma.project.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.project.findMany({
        where,
        include: {
          customer: { select: { firstName: true, lastName: true } },
          moderator: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const totalProjects = projectsByStatusRaw.reduce((sum, row) => sum + row._count._all, 0);

    const projectRows: ProjectReportRow[] = projects.map((project) => {
      const row: ProjectReportRow = {
        id: project.id,
        name: project.name,
        customerId: project.customerId,
        customerName: `${project.customer.firstName} ${project.customer.lastName}`,
        moderatorId: project.moderatorId,
        moderatorName: project.moderator ? `${project.moderator.firstName} ${project.moderator.lastName}` : null,
        status: project.status,
        startDate: project.startDate,
        endDate: project.endDate,
        createdAt: project.createdAt,
      };
      if (role === UserRole.OWNER) {
        row.budget = project.budget !== null ? Number(project.budget) : undefined;
      }
      return row;
    });

    const summary: ProjectsReport['summary'] = { totalProjects, projectsByStatus: toStatusBreakdown(projectsByStatusRaw) };
    if (role === UserRole.OWNER) {
      const budgetAgg = await prisma.project.aggregate({
        where: { ...where, budget: { not: null } },
        _sum: { budget: true },
        _avg: { budget: true },
      });
      summary.totalBudget = Number(budgetAgg._sum.budget ?? 0);
      summary.averageBudget = Number(budgetAgg._avg.budget ?? 0);
    }

    return { summary, projects: projectRows, pagination: paginationMeta(page, limit, totalProjects) };
  }
}

export const reportsService = new ReportsService();
