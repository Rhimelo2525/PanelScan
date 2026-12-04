import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { prisma } from '../../src/config/database';
import { createCustomer, createModerator, createOwner, createTestOrder, createTestProduct } from '../helpers/factories';
import app from '../helpers/testApp';

describe('Inventory module', () => {
  describe('access control', () => {
    it('rejects an unauthenticated request with 401', async () => {
      const response = await request(app).get('/api/inventory');
      expect(response.status).toBe(401);
    });

    it('rejects a CUSTOMER with 403', async () => {
      const { token } = await createCustomer();

      const response = await request(app).get('/api/inventory').set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(403);
    });
  });

  describe('GET /api/inventory and /api/inventory/:productId (view inventory)', () => {
    it('lists all inventory records with pagination metadata', async () => {
      const { token } = await createOwner();
      await createTestProduct({ withInventory: true });

      const response = await request(app).get('/api/inventory').set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.data.inventory.length).toBeGreaterThan(0);
      expect(response.body.data.pagination.total).toBeGreaterThan(0);
    });

    it('returns inventory for a single product', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 30 });

      const response = await request(app).get(`/api/inventory/${product.id}`).set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.data.inventory.quantity).toBe(30);
      expect(response.body.data.inventory.product.id).toBe(product.id);
    });

    it('returns 404 for a product with no inventory record', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: false });

      const response = await request(app).get(`/api/inventory/${product.id}`).set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(404);
    });
  });

  describe('PATCH /api/inventory/:productId/add (add stock)', () => {
    it('rejects direct add stock by OWNER with 403', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 10 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/add`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 20 });

      expect(response.status).toBe(403);
    });

    it('creates a Change Request when called by MODERATOR and applies on OWNER approval', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 10 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/add`)
        .set('Authorization', `Bearer ${modToken}`)
        .send({ quantity: 20 });

      expect(response.status).toBe(200);
      expect(response.body.data.request).toBeDefined();
      const requestId = response.body.data.request.id;

      // Unchanged before approval
      const unapproved = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(unapproved?.quantity).toBe(10);

      // Owner approves
      const approveRes = await request(app)
        .patch(`/api/requests/${requestId}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveRes.status).toBe(200);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.quantity).toBe(30);
      expect(dbInventory?.lastRestockedAt).not.toBeNull();
    });
  });

  describe('PATCH /api/inventory/:productId/reduce (reduce stock)', () => {
    it('rejects direct reduce stock by OWNER with 403', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 20 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/reduce`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 5 });

      expect(response.status).toBe(403);
    });

    it('creates a Change Request when called by MODERATOR and applies on OWNER approval', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 20 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/reduce`)
        .set('Authorization', `Bearer ${modToken}`)
        .send({ quantity: 5 });

      expect(response.status).toBe(200);
      const requestId = response.body.data.request.id;

      const approveRes = await request(app)
        .patch(`/api/requests/${requestId}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveRes.status).toBe(200);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.quantity).toBe(15);
    });

    it('clamps proposed quantity to 0 when reducing by more than available, and approval applies that floor', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 5 });

      // reduceStock() clamps the proposed quantity with Math.max(0, current -
      // requested) at request-creation time (inventory.controller.ts) - this
      // is how the system prevents negative inventory, so a reduce-by-10 on
      // a stock of 5 proposes 0, not a rejected/negative value.
      const response = await request(app)
        .patch(`/api/inventory/${product.id}/reduce`)
        .set('Authorization', `Bearer ${modToken}`)
        .send({ quantity: 10 });

      expect(response.status).toBe(200);
      const requestId = response.body.data.request.id;

      const approveRes = await request(app)
        .patch(`/api/requests/${requestId}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveRes.status).toBe(200);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.quantity).toBe(0);
    });
  });

  describe('PATCH /api/inventory/:productId/reserve (reserve stock)', () => {
    it('rejects direct reserve by OWNER with 403 and leaves the row unchanged', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 20, reservedQty: 5 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/reserve`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 2 });

      expect(response.status).toBe(403);
      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.reservedQty).toBe(5);
    });

    it('increases reservedQty when enough stock is available', async () => {
      const { token } = await createModerator();
      const product = await createTestProduct({ withInventory: true, quantity: 20, reservedQty: 0 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/reserve`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 8 });

      expect(response.status).toBe(200);
      expect(response.body.data.inventory.reservedQty).toBe(8);
    });

    it('rejects reserving more than the available quantity and leaves the row unchanged', async () => {
      const { token } = await createModerator();
      // quantity 10, already reservedQty 8 -> only 2 available
      const product = await createTestProduct({ withInventory: true, quantity: 10, reservedQty: 8 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/reserve`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 5 });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.reservedQty).toBe(8);
    });
  });

  describe('PATCH /api/inventory/:productId/release (release reserved stock)', () => {
    it('rejects direct release by OWNER with 403 and leaves the row unchanged', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 20, reservedQty: 5 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/release`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 2 });

      expect(response.status).toBe(403);
      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.reservedQty).toBe(5);
    });

    it('decreases reservedQty', async () => {
      const { token } = await createModerator();
      const product = await createTestProduct({ withInventory: true, quantity: 20, reservedQty: 10 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/release`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 4 });

      expect(response.status).toBe(200);
      expect(response.body.data.inventory.reservedQty).toBe(6);
    });

    it('rejects releasing more than is currently reserved and leaves the row unchanged', async () => {
      const { token } = await createModerator();
      const product = await createTestProduct({ withInventory: true, quantity: 20, reservedQty: 3 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/release`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 5 });

      expect(response.status).toBe(400);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.reservedQty).toBe(3);
    });
  });

  describe('GET /api/inventory/low-stock (low stock report)', () => {
    it('reports only products at or below their reorder level', async () => {
      const { token } = await createOwner();
      const lowStock = await createTestProduct({ withInventory: true, quantity: 5, reorderLevel: 10 });
      await createTestProduct({ withInventory: true, quantity: 100, reorderLevel: 10 });

      const response = await request(app).get('/api/inventory/low-stock').set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      const productIds = (response.body.data.inventory as Array<{ productId: string }>).map((i) => i.productId);
      expect(productIds).toContain(lowStock.id);
      expect(productIds).toHaveLength(1);
    });
  });

  describe('POST /api/inventory (Record Initial Stock)', () => {
    it('rejects direct creation by OWNER with 403', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: false });

      const response = await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${token}`)
        .send({ productId: product.id, quantity: 50, reorderLevel: 5 });

      expect(response.status).toBe(403);
    });

    it('gives stock recorded without a chosen reorder level the default of 30', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({ withInventory: false });

      const response = await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${modToken}`)
        .send({ productId: product.id, quantity: 50 });
      expect(response.status).toBe(201);

      const approved = await request(app)
        .patch(`/api/requests/${response.body.data.request.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approved.status).toBe(200);

      expect((await prisma.inventory.findUnique({ where: { productId: product.id } }))?.reorderLevel).toBe(30);
    });

    it('creates a Change Request when called by MODERATOR and creates live inventory on OWNER approval', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({ withInventory: false });

      const response = await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${modToken}`)
        .send({ productId: product.id, quantity: 50, reorderLevel: 5 });

      expect(response.status).toBe(201);
      expect(response.body.data.request).toBeDefined();
      const requestId = response.body.data.request.id;

      // Unchanged before approval
      const unapproved = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(unapproved).toBeNull();

      // Owner approves
      const approveRes = await request(app)
        .patch(`/api/requests/${requestId}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveRes.status).toBe(200);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.quantity).toBe(50);
      expect(dbInventory?.reorderLevel).toBe(5);
    });

    it('returns 400 when product already has inventory', async () => {
      const { token: modToken } = await createModerator();
      const product = await createTestProduct({ withInventory: true, quantity: 10 });

      const response = await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${modToken}`)
        .send({ productId: product.id, quantity: 20 });

      expect(response.status).toBe(400);
    });

    it('returns 409 when product already has a pending ADD_INVENTORY request', async () => {
      const { token: modToken } = await createModerator();
      const product = await createTestProduct({ withInventory: false });

      // First request
      await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${modToken}`)
        .send({ productId: product.id, quantity: 30 });

      // Second duplicate request
      const response = await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${modToken}`)
        .send({ productId: product.id, quantity: 40 });

      expect(response.status).toBe(409);
    });
  });

  describe('GET /api/inventory/available-products (Record Stock eligible products)', () => {
    it('returns only approved products without inventory and without pending initial stock request', async () => {
      const { token: modToken } = await createModerator();
      const productEligible = await createTestProduct({ withInventory: false });
      const productWithInventory = await createTestProduct({ withInventory: true, quantity: 10 });
      const productPending = await createTestProduct({ withInventory: false });

      // Submit pending initial stock for productPending
      await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${modToken}`)
        .send({ productId: productPending.id, quantity: 25 });

      const response = await request(app)
        .get('/api/inventory/available-products')
        .set('Authorization', `Bearer ${modToken}`);

      expect(response.status).toBe(200);
      const productIds = (response.body.data.products as Array<{ id: string }>).map((p) => p.id);
      expect(productIds).toContain(productEligible.id);
      expect(productIds).not.toContain(productWithInventory.id);
      expect(productIds).not.toContain(productPending.id);
    });
  });

  describe('PATCH /api/inventory/:productId/adjust (adjust stock)', () => {
    it('rejects direct adjust stock by OWNER with 403', async () => {
      const { token } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 20 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/adjust`)
        .set('Authorization', `Bearer ${token}`)
        .send({ targetQuantity: 75 });

      expect(response.status).toBe(403);
    });

    it('creates a Change Request when called by MODERATOR and updates quantity on OWNER approval', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({ withInventory: true, quantity: 20 });

      const response = await request(app)
        .patch(`/api/inventory/${product.id}/adjust`)
        .set('Authorization', `Bearer ${modToken}`)
        .send({ targetQuantity: 75 });

      expect(response.status).toBe(200);
      const requestId = response.body.data.request.id;

      const approveRes = await request(app)
        .patch(`/api/requests/${requestId}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveRes.status).toBe(200);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.quantity).toBe(75);
    });

    it('updates reorderLevel and separate Reserve Stock (reservedQty) in Adjust and auto-restocks 50 units when Available <= Reorder Threshold', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({
        withInventory: true,
        quantity: 60,
        reservedQty: 0,
        reorderLevel: 10,
      });

      // Set on-hand quantity to 10 (at threshold 10) with Reserve Stock = 150 and Reorder Threshold = 10.
      // Auto-restock transfers 50 units from Reserve Stock into On hand -> quantity = 60 (In Stock), reservedQty = 100.
      const response = await request(app)
        .patch(`/api/inventory/${product.id}/adjust`)
        .set('Authorization', `Bearer ${modToken}`)
        .send({ targetQuantity: 10, reorderLevel: 10, reservedQty: 150 });

      expect(response.status).toBe(200);
      const requestId = response.body.data.request.id;

      const approveRes = await request(app)
        .patch(`/api/requests/${requestId}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveRes.status).toBe(200);

      const dbInventory = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(dbInventory?.reorderLevel).toBe(10);
      expect(dbInventory?.quantity).toBe(60);
      expect(dbInventory?.reservedQty).toBe(100);
      expect(dbInventory?.lastRestockedAt).not.toBeNull();
    });

    it('transfers whatever remains in Reserve Stock when Reserve Stock is smaller than the deficit, and does not add stock when Reserve Stock is 0', async () => {
      const { token: modToken } = await createModerator();
      const { token: ownerToken } = await createOwner();
      const product = await createTestProduct({
        withInventory: true,
        quantity: 35,
        reservedQty: 4,
        reorderLevel: 30,
      });

      // Reduce by 10 -> quantity drops from 35 to 25 (<= 30). Only 4 in Reserve Stock -> transfers 4 -> quantity = 29, reservedQty = 0.
      const reduceRes = await request(app)
        .patch(`/api/inventory/${product.id}/reduce`)
        .set('Authorization', `Bearer ${modToken}`)
        .send({ quantity: 10 });
      expect(reduceRes.status).toBe(200);

      const approveReduce = await request(app)
        .patch(`/api/requests/${reduceRes.body.data.request.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveReduce.status).toBe(200);

      const afterPartial = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(afterPartial?.quantity).toBe(29);
      expect(afterPartial?.reservedQty).toBe(0);
      expect(afterPartial?.lastRestockedAt).not.toBeNull();
      const previousRestockTime = afterPartial?.lastRestockedAt?.getTime();

      // Now Reserve Stock is 0. Reducing by 5 -> quantity = 24 (<= 30), Reserve Stock stays 0, no stock added.
      const reduceZeroReserve = await request(app)
        .patch(`/api/inventory/${product.id}/reduce`)
        .set('Authorization', `Bearer ${modToken}`)
        .send({ quantity: 5 });
      expect(reduceZeroReserve.status).toBe(200);

      const approveZeroReserve = await request(app)
        .patch(`/api/requests/${reduceZeroReserve.body.data.request.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(approveZeroReserve.status).toBe(200);

      const afterZero = await prisma.inventory.findUnique({ where: { productId: product.id } });
      expect(afterZero?.quantity).toBe(24);
      expect(afterZero?.reservedQty).toBe(0);
      expect(afterZero?.lastRestockedAt?.getTime()).toBe(previousRestockTime);
    });

    it('identifies the best-selling product by sales volume and pins it at the top of GET /api/inventory', async () => {
      const { token: ownerToken } = await createOwner();
      const customer = await createCustomer();
      const regularProduct = await createTestProduct({ name: 'Regular Wall Panel', withInventory: true, quantity: 60 });
      const topSellerProduct = await createTestProduct({ name: 'Top Seller Wall Panel', withInventory: true, quantity: 60 });

      await createTestOrder({
        customerId: customer.user.id,
        items: [
          { productId: regularProduct.id, quantity: 2, unitPrice: 100 },
          { productId: topSellerProduct.id, quantity: 15, unitPrice: 100 },
        ],
      });

      const listRes = await request(app).get('/api/inventory').set('Authorization', `Bearer ${ownerToken}`);
      expect(listRes.status).toBe(200);
      const rows = listRes.body.data.inventory as Array<{
        productId: string;
        isBestSeller?: boolean;
        quantitySold?: number;
        reorderLevel?: number;
        baseReorderLevel?: number;
        isWeeklyInDemand?: boolean;
        reorderMultiplier?: number;
      }>;
      expect(rows[0]?.productId).toBe(topSellerProduct.id);
      expect(rows[0]?.isBestSeller).toBe(true);
      expect(rows[0]?.quantitySold).toBe(15);
      // Weekly top-selling / in-demand product automatically doubles its Reorder Threshold (10 -> 20)
      expect(rows[0]?.isWeeklyInDemand).toBe(true);
      expect(rows[0]?.baseReorderLevel).toBe(10);
      expect(rows[0]?.reorderLevel).toBe(20);
      expect(rows[0]?.reorderMultiplier).toBe(2);

      const regularRow = rows.find((r) => r.productId === regularProduct.id);
      expect(regularRow?.isWeeklyInDemand).toBe(false);
      expect(regularRow?.reorderLevel).toBe(10);
      expect(regularRow?.reorderMultiplier).toBe(1);
    });

    it('sends Low Stock (<= 50) and Critical Stock (<= 30) notifications to both MODERATOR and OWNER without duplicate spam within the same tier', async () => {
      const moderator = await createModerator();
      const owner = await createOwner();
      const product = await createTestProduct({
        name: 'Notification Test Panel',
        withInventory: true,
        quantity: 60,
        reservedQty: 0,
        reorderLevel: 30,
      });

      // 1. Drop from 60 (In Stock) to 45 (Low Stock, 31-50) -> triggers Low Stock Warning for both Moderator & Owner
      const adjustLow = await request(app)
        .patch(`/api/inventory/${product.id}/adjust`)
        .set('Authorization', `Bearer ${moderator.token}`)
        .send({ targetQuantity: 45 });
      await request(app)
        .patch(`/api/requests/${adjustLow.body.data.request.id}/approve`)
        .set('Authorization', `Bearer ${owner.token}`);

      const modLowNotifs = await prisma.notification.findMany({
        where: { userId: moderator.user.id, title: 'Low Stock Warning' },
      });
      const ownerLowNotifs = await prisma.notification.findMany({
        where: { userId: owner.user.id, title: 'Low Stock Warning' },
      });
      expect(modLowNotifs).toHaveLength(1);
      expect(ownerLowNotifs).toHaveLength(1);

      // 2. Drop from 45 to 35 (still in Low Stock tier 31-50) -> no duplicate Low Stock notification
      const adjustStillLow = await request(app)
        .patch(`/api/inventory/${product.id}/adjust`)
        .set('Authorization', `Bearer ${moderator.token}`)
        .send({ targetQuantity: 35 });
      await request(app)
        .patch(`/api/requests/${adjustStillLow.body.data.request.id}/approve`)
        .set('Authorization', `Bearer ${owner.token}`);

      const modLowAfterSecond = await prisma.notification.count({
        where: { userId: moderator.user.id, title: 'Low Stock Warning' },
      });
      expect(modLowAfterSecond).toBe(1);

      // 3. Drop from 35 (Low Stock) to 25 (Critical Stock, <= 30) -> triggers urgent Critical Stock Alert for both Moderator & Owner
      const adjustCritical = await request(app)
        .patch(`/api/inventory/${product.id}/adjust`)
        .set('Authorization', `Bearer ${moderator.token}`)
        .send({ targetQuantity: 25 });
      await request(app)
        .patch(`/api/requests/${adjustCritical.body.data.request.id}/approve`)
        .set('Authorization', `Bearer ${owner.token}`);

      const modCritNotifs = await prisma.notification.findMany({
        where: { userId: moderator.user.id, title: 'Critical Stock Alert' },
      });
      const ownerCritNotifs = await prisma.notification.findMany({
        where: { userId: owner.user.id, title: 'Critical Stock Alert' },
      });
      expect(modCritNotifs).toHaveLength(1);
      expect(ownerCritNotifs).toHaveLength(1);
    });
  });
});
