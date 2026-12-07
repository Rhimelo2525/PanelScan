import { BookingStatus, DeliveryApprovalStatus, NotificationType, OrderStatus, PaymentStatus, Prisma, UserRole } from '@prisma/client';

import { prisma } from '../../config/database';
import { createNotification } from '../notifications/notification.service';
import { notifyStaff, notifyStockLevelChanges } from '../notifications/notification.triggers';
import type { StockChange } from '../notifications/notification.triggers';
import { AppError } from '../../utils/AppError';
import { computeAutoRestock, computeEffectiveReorderLevel } from '../inventory/inventory.constants';
import { getProductSalesMap } from '../inventory/inventory.service';
import type { CreateOrderInput } from './order.validation';
import { mirrorOrderToBackup } from './order-backup';
import { orderInclude } from './order.types';
import type { OrderFilters, OrderWithItems, PaginatedOrders } from './order.types';
import { validatePsgcHierarchy } from '../delivery/data/psgc-luzon.data.js';
import { isLocationInPanelScanCoverage } from '../delivery/delivery-coverage.config.js';
import { geocodingService } from '../delivery/services/geocoding.service.js';
import { formatPhilippineDeliveryAddress } from '../delivery/utils/address-formatter.js';
import { normalizePhilippinePhone } from '../delivery/utils/phone-normalizer.js';
import { ORDER_WORKFLOW_STATUSES, PRE_BOOKING_DELIVERY_STATUSES } from '../delivery/utils/lalamove-status.js';

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;

const TERMINAL_STATUSES: ReadonlySet<OrderStatus> = new Set([OrderStatus.DELIVERED, OrderStatus.CANCELLED]);

/** Method recorded on a payment that was settled at delivery rather than online. */
export const PAID_ON_DELIVERY_METHOD = 'Paid on delivery';

/**
 * A delivered order has been paid for: a pending or failed payment becomes
 * PAID, and an order that never had one gets a PAID payment for its total.
 * A payment that is already PAID (or was REFUNDED) is left as it is.
 */
async function markPaidOnDelivery(tx: Prisma.TransactionClient, order: { id: string; totalAmount: Prisma.Decimal }): Promise<void> {
  const payment = await tx.payment.findUnique({ where: { orderId: order.id }, select: { id: true, status: true } });
  if (payment?.status === PaymentStatus.PAID || payment?.status === PaymentStatus.REFUNDED) return;

  const paid = { status: PaymentStatus.PAID, paidAt: new Date() };
  if (payment) {
    await tx.payment.update({ where: { id: payment.id }, data: paid });
  } else {
    await tx.payment.create({ data: { orderId: order.id, method: PAID_ON_DELIVERY_METHOD, amount: order.totalAmount, ...paid } });
  }
}

/**
 * A delivered order's delivery is done too: one that never reached Lalamove
 * (still "awaiting payment", "ready to book"...) shows Delivered, and a
 * pending shipping-fee payment becomes PAID. A Lalamove-booked delivery
 * keeps the status Lalamove reports.
 */
async function completeUnbookedDelivery(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  await tx.delivery.updateMany({
    where: { orderId, lalamoveOrderId: null, OR: [{ deliveryStatus: null }, { deliveryStatus: { in: PRE_BOOKING_DELIVERY_STATUSES } }] },
    data: { deliveryStatus: 'COMPLETED' },
  });
  await tx.deliveryPayment.updateMany({
    where: { delivery: { orderId }, status: { in: [PaymentStatus.PENDING, PaymentStatus.FAILED] } },
    data: { status: PaymentStatus.PAID, paidAt: new Date() },
  });
}

const generateOrderNumber = (): string => {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randomPart = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `PS-${datePart}-${randomPart}`;
};

interface OrderItemDraft {
  productId: string;
  productName: string;
  unitPrice: Prisma.Decimal;
  quantity: number;
  lineTotal: Prisma.Decimal;
}

/**
 * A cancelled order's delivery is cancelled with it - but only while nothing
 * is booked with Lalamove yet. A real Lalamove booking is cancelled
 * explicitly by a moderator (it may already be on the road), never as a side
 * effect of an order status change.
 */
const cancelUnbookedDelivery = async (tx: Prisma.TransactionClient, orderId: string): Promise<void> => {
  await tx.delivery.updateMany({
    where: { orderId, lalamoveOrderId: null, OR: [{ deliveryStatus: null }, { deliveryStatus: { in: PRE_BOOKING_DELIVERY_STATUSES } }] },
    data: { deliveryStatus: 'CANCELED' },
  });
};

/**
 * Restores the ordered quantity of every item back to Inventory. Shared by
 * the CUSTOMER cancel-while-PENDING path and the MODERATOR/OWNER
 * set-status-to-CANCELLED path, so stock is returned identically no matter
 * who cancels. Returns each product's pre-restock quantity so the caller can
 * raise "back in stock" notifications once its transaction has committed.
 */
const restockOrderItems = async (tx: Prisma.TransactionClient, orderId: string): Promise<StockChange[]> => {
  const items = await tx.orderItem.findMany({ where: { orderId } });
  const changes: StockChange[] = [];
  for (const item of items) {
    const updated = await tx.inventory.update({
      where: { productId: item.productId },
      data: { quantity: { increment: item.quantity } },
    });
    changes.push({ productId: item.productId, previousQuantity: updated.quantity - item.quantity });
  }
  return changes;
};

export class OrderService {
  /**
   * Converts the customer's current cart into an Order. Everything below
   * (re-validating each item, creating the order + items, decrementing
   * inventory, clearing the cart) runs inside one transaction: if any item
   * fails availability, nothing is committed - no order, no stock change,
   * no cleared cart. CockroachDB's default SERIALIZABLE isolation protects
   * the inventory reads/writes here from racing a concurrent checkout or
   * inventory adjustment for the same product.
   */
  async createOrderFromCart(customerId: string, input: CreateOrderInput): Promise<OrderWithItems> {
    // Resolved BEFORE the transaction starts, not inside it: this validates
    // static PSGC/coverage data (no DB row involved either way) and, when
    // GOOGLE_MAPS_API_KEY is configured, calls out to the Google Maps
    // Geocoding API. An external HTTP call has no business holding open a
    // CockroachDB SERIALIZABLE transaction - a slow or failed geocode would
    // otherwise stall or abort checkout, when a geocoding failure should
    // never do either (coordinates just stay null/"pending", exactly as
    // before a geocoder existed at all - see geocoding.service.ts).
    const { finalShippingAddress, deliveryLocationSnapshot } = input.addressId
      ? await this.snapshotSavedAddress(customerId, input.addressId)
      : await this.resolveDeliveryLocation(input);
    let stockChanges: StockChange[] = [];

    const order = await prisma.$transaction(async (tx) => {
      // Reset on every attempt - Prisma may retry this callback on a serialization conflict.
      stockChanges = [];
      let subtotal = new Prisma.Decimal(0);
      const orderItemsData: OrderItemDraft[] = [];
      const inventoryDecrements: { productId: string; quantity: number }[] = [];
      const cartItemIdsToDelete: string[] = [];
      let cartIdForDeletion: string | null = null;

      if (input.directItem) {
        const product = await tx.product.findUnique({
          where: { id: input.directItem.productId },
          include: { inventory: true },
        });

        if (!product || product.deletedAt || !product.isActive) {
          throw new AppError('The selected product is no longer available and cannot be ordered.', 400);
        }

        const available = product.inventory ? Math.max(0, product.inventory.quantity) : 0;
        if (input.directItem.quantity > available) {
          throw new AppError('The selected product has limited availability. Please update your quantity before checkout.', 400);
        }

        const lineTotal = product.price.mul(input.directItem.quantity);
        subtotal = lineTotal;

        orderItemsData.push({
          productId: product.id,
          productName: product.name,
          unitPrice: product.price,
          quantity: input.directItem.quantity,
          lineTotal,
        });

        inventoryDecrements.push({
          productId: product.id,
          quantity: input.directItem.quantity,
        });
      } else {
        const cart = await tx.cart.findUnique({
          where: { customerId },
          include: { items: { include: { product: { include: { inventory: true } } } } },
        });

        if (!cart || cart.items.length === 0) {
          throw new AppError('Your cart is empty.', 400);
        }

        let itemsToCheckout = cart.items;
        if (input.selectedItemIds && input.selectedItemIds.length > 0) {
          itemsToCheckout = itemsToCheckout.filter((item) => input.selectedItemIds!.includes(item.id));
        }
        if (input.selectedProductIds && input.selectedProductIds.length > 0) {
          itemsToCheckout = itemsToCheckout.filter((item) => input.selectedProductIds!.includes(item.productId));
        }

        if (itemsToCheckout.length === 0) {
          throw new AppError('No selected items found in your cart.', 400);
        }

        cartIdForDeletion = cart.id;
        for (const cartItem of itemsToCheckout) {
          const { product } = cartItem;

          if (product.deletedAt || !product.isActive) {
            throw new AppError(`"${product.name}" is no longer available and cannot be ordered.`, 400);
          }

          const available = product.inventory ? Math.max(0, product.inventory.quantity) : 0;
          if (cartItem.quantity > available) {
            throw new AppError('Some items in your cart have limited availability. Please update your quantity before checkout.', 400);
          }

          const lineTotal = product.price.mul(cartItem.quantity);
          subtotal = subtotal.add(lineTotal);

          orderItemsData.push({
            productId: product.id,
            productName: product.name,
            unitPrice: product.price,
            quantity: cartItem.quantity,
            lineTotal,
          });

          inventoryDecrements.push({
            productId: cartItem.productId,
            quantity: cartItem.quantity,
          });
          cartItemIdsToDelete.push(cartItem.id);
        }
      }

      const shippingFee = new Prisma.Decimal(0);
      const totalAmount = subtotal.add(shippingFee);

      const order = await tx.order.create({
        data: {
          orderNumber: generateOrderNumber(),
          customerId,
          status: OrderStatus.PENDING,
          subtotal,
          shippingFee,
          totalAmount,
          shippingAddress: finalShippingAddress,
          deliveryLocation: deliveryLocationSnapshot ?? Prisma.JsonNull,
          notes: input.notes,
          items: { createMany: { data: orderItemsData } },
        },
      });

      // Delivery is part of the order: the record exists from checkout on,
      // so the customer never requests delivery separately. It waits for
      // the moderator to approve the order, then for a shipping quote.
      await tx.delivery.create({
        data: {
          orderId: order.id,
          address: finalShippingAddress,
          approvalStatus: DeliveryApprovalStatus.PENDING_APPROVAL,
          requestedAt: order.createdAt,
          deliveryStatus: ORDER_WORKFLOW_STATUSES.AWAITING_ORDER_APPROVAL,
          deliveryProvider: 'LALAMOVE',
        },
      });

      const sales = await getProductSalesMap(tx);
      for (const item of inventoryDecrements) {
        const current = await tx.inventory.findUniqueOrThrow({ where: { productId: item.productId } });
        const afterOrderQty = Math.max(0, current.quantity - item.quantity);
        const effectiveReorderLevel = computeEffectiveReorderLevel(
          current.reorderLevel,
          sales.weeklyInDemandProductIds.has(item.productId),
        );
        const auto = computeAutoRestock({
          quantity: afterOrderQty,
          reservedQty: current.reservedQty,
          reorderLevel: effectiveReorderLevel,
        });
        await tx.inventory.update({
          where: { productId: item.productId },
          data: {
            quantity: auto.quantity,
            reservedQty: auto.reservedQty,
            lastRestockedAt: auto.restocked ? new Date() : undefined,
          },
        });
        stockChanges.push({
          productId: item.productId,
          previousQuantity: current.quantity,
          previousReservedQty: current.reservedQty,
          transferredFromReserve: auto.transferredFromReserve,
        });
      }

      if (cartIdForDeletion && cartItemIdsToDelete.length > 0) {
        await tx.cartItem.deleteMany({
          where: {
            cartId: cartIdForDeletion,
            id: { in: cartItemIdsToDelete },
          },
        });
      }

      await createNotification(
        {
          userId: customerId,
          type: NotificationType.ORDER,
          title: 'Order submitted',
          message: `Your order ${order.orderNumber} has been submitted and is waiting for approval. Once it is approved, we will calculate your delivery fee.`,
          metadata: { orderId: order.id, orderNumber: order.orderNumber },
        },
        tx,
      );

      if (input.installation) {
        await tx.booking.create({
          data: {
            customerId,
            orderId: order.id,
            scheduledDate: input.installation.scheduledDate,
            address: input.installation.address,
            notes: input.installation.notes,
            status: BookingStatus.PENDING,
          },
        });

        await createNotification(
          {
            userId: customerId,
            type: NotificationType.BOOKING,
            title: 'Installation requested',
            message: `Installation for order ${order.orderNumber} was requested and is pending confirmation.`,
            metadata: { orderId: order.id, orderNumber: order.orderNumber },
          },
          tx,
        );
      }

      return tx.order.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });

    // Staff notifications fan out only after checkout has committed - they
    // are informational, and must never be able to fail or roll back an order.
    const customerName = `${order.customer.firstName} ${order.customer.lastName}`.trim();
    await notifyStaff({
      type: NotificationType.ORDER,
      title: 'New order placed',
      message: `${customerName} placed order ${order.orderNumber}.`,
      metadata: { orderId: order.id, orderNumber: order.orderNumber, event: 'ORDER_CREATED' },
      byRole: {
        [UserRole.MODERATOR]: {
          title: 'New order received',
          message: `Order ${order.orderNumber} from ${customerName} is awaiting your approval.`,
        },
      },
    });
    if (order.booking) {
      await notifyStaff({
        type: NotificationType.BOOKING,
        title: 'New installation request',
        message: `${customerName} requested installation with order ${order.orderNumber}.`,
        metadata: { bookingId: order.booking.id, orderId: order.id, orderNumber: order.orderNumber, event: 'INSTALLATION_REQUESTED' },
      });
    }
    await notifyStockLevelChanges(stockChanges);

    // Real-time backup sync of the order, its delivery record and the
    // customer - only after the main database transaction above has fully
    // committed (see order-backup.ts for the failure-handling contract).
    await mirrorOrderToBackup(order.id, customerId, 'order creation');

    return order;
  }

  /**
   * The order's delivery destination from one of the customer's saved
   * addresses. Everything - recipient, PSGC-coded address, and the
   * customer's own pinned coordinates - is COPIED into the order's
   * deliveryLocation JSON, so the order never depends on the saved address
   * afterwards: editing or deleting it later can't change this order.
   * Re-checks coverage in case it has changed since the address was saved.
   */
  private async snapshotSavedAddress(
    customerId: string,
    addressId: string,
  ): Promise<{ finalShippingAddress: string; deliveryLocationSnapshot: Prisma.InputJsonValue }> {
    const address = await prisma.customerAddress.findUnique({ where: { id: addressId } });
    if (!address || address.customerId !== customerId) {
      throw new AppError('The selected shipping address could not be found. Choose another address.', 400);
    }
    if (!isLocationInPanelScanCoverage(address.regionCode, address.provinceCode)) {
      throw new AppError('The selected address is outside PanelScan delivery coverage.', 400);
    }

    return {
      finalShippingAddress: address.formattedAddress,
      deliveryLocationSnapshot: {
        addressLine1: address.addressLine1,
        regionCode: address.regionCode,
        regionName: address.regionName,
        provinceCode: address.provinceCode,
        provinceName: address.provinceName,
        cityMunicipalityCode: address.cityMunicipalityCode,
        cityMunicipalityName: address.cityMunicipalityName,
        barangayCode: address.barangayCode,
        barangayName: address.barangayName,
        postalCode: address.postalCode,
        formattedAddress: address.formattedAddress,
        recipientName: address.recipientName,
        recipientPhone: address.recipientPhone,
        latitude: address.latitude,
        longitude: address.longitude,
        geocodingStatus: 'completed',
        geocodingProvider: 'customer-pin',
        geocodingPlaceId: null,
        // Provenance only - which saved address this was copied from, and its label at the time.
        savedAddressId: address.id,
        savedAddressLabel: address.label,
      },
    };
  }

  /**
   * Validates and formats a customer's checkout delivery location, then
   * attempts to geocode it (see geocoding.service.ts - never throws, never
   * invents coordinates, and returns "pending" untouched when no geocoder is
   * configured). Deliberately outside the checkout transaction - see the
   * comment at its call site in createOrderFromCart.
   */
  private async resolveDeliveryLocation(
    input: CreateOrderInput,
  ): Promise<{ finalShippingAddress: string; deliveryLocationSnapshot: Prisma.InputJsonValue | undefined }> {
    if (!input.deliveryLocation) {
      return { finalShippingAddress: input.shippingAddress || '', deliveryLocationSnapshot: undefined };
    }

    const { regionCode, provinceCode, cityMunicipalityCode, barangayCode } = input.deliveryLocation;

    // 1. Validate PSGC Hierarchy
    const hierarchyCheck = validatePsgcHierarchy({ regionCode, provinceCode: provinceCode ?? null, cityMunicipalityCode, barangayCode });
    if (!hierarchyCheck.isValid) {
      throw new AppError(hierarchyCheck.error || 'Invalid delivery location hierarchy.', 400);
    }

    // 2. Validate preliminary coverage
    if (!isLocationInPanelScanCoverage(regionCode, provinceCode)) {
      throw new AppError('The selected location is outside PanelScan preliminary delivery coverage.', 400);
    }

    // 3. Format address via canonical single formatter
    const formattedAddress = formatPhilippineDeliveryAddress(input.deliveryLocation);

    // 4. Normalize phone if present
    const normalizedPhone = input.deliveryLocation.recipientPhone ? normalizePhilippinePhone(input.deliveryLocation.recipientPhone) : undefined;
    const recipientPhone = normalizedPhone || input.deliveryLocation.recipientPhone;

    // 5. Coordinates. If the customer already confirmed an exact map pin
    // (checkout-page.tsx's delivery-map-picker.tsx), trust it directly -
    // it's the customer's own dropped point, not a guess, so there is
    // nothing for a geocoder to improve on. Only when no pin was provided
    // does this fall back to the backend's own forward-geocoding attempt
    // (unchanged from before - never invents coordinates, leaves them
    // null/"pending"/"failed" on any failure; PanelScan staff can still set
    // them manually later, and checkout is never blocked on this either way).
    const hasConfirmedPin = input.deliveryLocation.latitude != null && input.deliveryLocation.longitude != null;

    const resolvedCoordinates = hasConfirmedPin
      ? {
          latitude: input.deliveryLocation.latitude!,
          longitude: input.deliveryLocation.longitude!,
          geocodingStatus: 'completed' as const,
          geocodingProvider: 'customer-pin',
          geocodingPlaceId: null,
        }
      : await geocodingService.resolveDeliveryCoordinates({
          ...input.deliveryLocation,
          provinceCode: input.deliveryLocation.provinceCode ?? null,
          provinceName: input.deliveryLocation.provinceName ?? null,
          formattedAddress,
          recipientPhone,
        });

    return {
      finalShippingAddress: formattedAddress,
      deliveryLocationSnapshot: {
        ...input.deliveryLocation,
        formattedAddress,
        recipientPhone,
        latitude: resolvedCoordinates.latitude,
        longitude: resolvedCoordinates.longitude,
        geocodingStatus: resolvedCoordinates.geocodingStatus,
        geocodingProvider: resolvedCoordinates.geocodingProvider,
        geocodingPlaceId: resolvedCoordinates.geocodingPlaceId,
      } as unknown as Prisma.InputJsonValue,
    };
  }

  /** CUSTOMER's own orders. */
  async getOrders(customerId: string, filters: OrderFilters): Promise<PaginatedOrders> {
    return this.listOrders({ ...filters, customerId });
  }

  /** MODERATOR/OWNER view of every order. */
  async getAllOrders(filters: OrderFilters): Promise<PaginatedOrders> {
    return this.listOrders(filters);
  }

  private async listOrders(filters: OrderFilters & { customerId?: string }): Promise<PaginatedOrders> {
    const page = filters.page ?? DEFAULT_PAGE;
    const limit = filters.limit ?? DEFAULT_LIMIT;

    const where: Prisma.OrderWhereInput = {
      ...(filters.customerId ? { customerId: filters.customerId } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.search
        ? {
            OR: [
              { orderNumber: { contains: filters.search, mode: 'insensitive' } },
              { items: { some: { productName: { contains: filters.search, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: orderInclude,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.order.count({ where }),
    ]);

    return { orders, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
  }

  async getOrderById(orderId: string, requesterId: string, requesterRole: UserRole): Promise<OrderWithItems> {
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
    if (!order) {
      throw new AppError('Order not found.', 404);
    }

    if (requesterRole === UserRole.CUSTOMER && order.customerId !== requesterId) {
      throw new AppError('Order not found.', 404);
    }

    return order;
  }

  async cancelOwnOrder(orderId: string, customerId: string): Promise<OrderWithItems> {
    let stockChanges: StockChange[] = [];
    const cancelled = await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id: orderId } });
      if (!order || order.customerId !== customerId) {
        throw new AppError('Order not found.', 404);
      }
      if (order.status !== OrderStatus.PENDING) {
        throw new AppError('Only pending orders can be cancelled.', 400);
      }

      stockChanges = await restockOrderItems(tx, orderId);
      await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.CANCELLED } });
      await cancelUnbookedDelivery(tx, orderId);

      await createNotification(
        {
          userId: order.customerId,
          type: NotificationType.ORDER,
          title: 'Order status updated',
          message: `Your order ${order.orderNumber} is now cancelled.`,
          metadata: { orderId: order.id, orderNumber: order.orderNumber, status: OrderStatus.CANCELLED },
        },
        tx,
      );

      return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    });

    await notifyStockLevelChanges(stockChanges);
    await mirrorOrderToBackup(orderId, customerId, 'order cancelled by customer');
    return cancelled;
  }

  async updateOrderStatus(orderId: string, status: OrderStatus): Promise<OrderWithItems> {
    let stockChanges: StockChange[] = [];
    const updated = await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id: orderId } });
      if (!order) {
        throw new AppError('Order not found.', 404);
      }
      if (TERMINAL_STATUSES.has(order.status)) {
        throw new AppError(
          `This order is already ${order.status.toLowerCase()} and its status can no longer be changed.`,
          400,
        );
      }

      stockChanges = status === OrderStatus.CANCELLED ? await restockOrderItems(tx, orderId) : [];

      await tx.order.update({ where: { id: orderId }, data: { status } });
      if (status === OrderStatus.CANCELLED) await cancelUnbookedDelivery(tx, orderId);
      if (status === OrderStatus.DELIVERED) {
        await markPaidOnDelivery(tx, order);
        await completeUnbookedDelivery(tx, orderId);
      }

      // Staff cancelling an order they never approved is, from the
      // customer's side, the order being declined - say so plainly.
      const isDeclined = status === OrderStatus.CANCELLED && !order.moderatorApproved;
      await createNotification(
        {
          userId: order.customerId,
          type: NotificationType.ORDER,
          title: isDeclined ? 'Order declined' : 'Order status updated',
          message: isDeclined
            ? `Your order ${order.orderNumber} has been declined. Any stock reserved for it has been released.`
            : `Your order ${order.orderNumber} is now ${status.toLowerCase()}.`,
          metadata: { orderId: order.id, orderNumber: order.orderNumber, status, ...(isDeclined ? { event: 'ORDER_DECLINED' } : {}) },
        },
        tx,
      );

      return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    });

    await notifyStockLevelChanges(stockChanges);
    await mirrorOrderToBackup(orderId, null, `order status changed to ${status}`);
    return updated;
  }

  /**
   * MODERATOR approves the order. Its delivery moves straight on to "awaiting
   * shipping quote" - nobody requests delivery separately. Payment is not
   * available yet: the customer pays products + shipping in one payment, so
   * it opens only once the moderator has quoted the shipping fee (see
   * delivery.service.ts#selectVehicle).
   */
  async approveOrder(orderId: string, moderatorId: string): Promise<OrderWithItems> {
    let justApproved = false;
    const approved = await prisma.$transaction(async (tx) => {
      justApproved = false;
      const order = await tx.order.findUnique({ where: { id: orderId }, include: { delivery: true } });
      if (!order) {
        throw new AppError('Order not found.', 404);
      }
      if (order.status === OrderStatus.CANCELLED) {
        throw new AppError('Cannot approve a cancelled order.', 400);
      }
      if (order.moderatorApproved) {
        return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
      }

      await tx.order.update({
        where: { id: orderId },
        data: { moderatorApproved: true },
      });

      // Orders placed before delivery became part of checkout may have no
      // delivery record yet - create it here so every approved order has one.
      const approval = {
        approvalStatus: DeliveryApprovalStatus.APPROVED,
        approvedAt: new Date(),
        approvedById: moderatorId,
        declinedAt: null,
        declineReason: null,
        deliveryStatus: ORDER_WORKFLOW_STATUSES.AWAITING_QUOTE,
      };
      if (!order.delivery) {
        await tx.delivery.create({ data: { orderId, address: order.shippingAddress, requestedAt: order.createdAt, deliveryProvider: 'LALAMOVE', ...approval } });
      } else if (!order.delivery.lalamoveOrderId) {
        await tx.delivery.update({ where: { id: order.delivery.id }, data: approval });
      }

      await createNotification(
        {
          userId: order.customerId,
          type: NotificationType.ORDER,
          title: 'Order approved',
          message: `Your order ${order.orderNumber} has been approved. We are calculating your delivery fee. Payment will be available once the estimated shipping fee is ready.`,
          metadata: { orderId: order.id, orderNumber: order.orderNumber, event: 'ORDER_APPROVED' },
        },
        tx,
      );

      justApproved = true;
      return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    });

    if (justApproved) {
      await mirrorOrderToBackup(orderId, moderatorId, 'order approval');
      await notifyStaff({
        type: NotificationType.ORDER,
        title: 'Order approved',
        message: `Order ${approved.orderNumber} was approved. Next: get the Lalamove shipping quote so the customer can pay.`,
        metadata: { orderId, orderNumber: approved.orderNumber, deliveryId: approved.delivery?.id, event: 'ORDER_APPROVED' },
        excludeUserIds: [moderatorId],
      });
    }
    return approved;
  }
}

export const orderService = new OrderService();
