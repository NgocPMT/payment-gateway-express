import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { app } from '../../src/app.js';
import { db, disconnectDatabase } from '../../src/config/db.js';
import { env } from '../../src/config/env.js';
import { disconnectRedis, requireRedis } from '../../src/config/redis.js';
import {
  accounts,
  idempotencyKeys,
  orders,
  payments,
  users,
} from '../../src/models/index.js';
import { authService } from '../../src/modules/auth/auth.service.js';
import type { OrderDTO } from '../../src/modules/orders/orders.schemas.js';
import { PAYMENT_ERROR_MESSAGES } from '../../src/modules/payments/payments.constants.js';
import type {
  PaginatedPaymentsResponse,
  PaymentDTO,
} from '../../src/modules/payments/payments.schemas.js';
import { HTTP_STATUS } from '../../src/shared/constants/http-status.js';

interface MockStoredPayment {
  id: string;
  orderCode: number;
  amount: number;
  description: string;
  status: string;
  expiredAt?: number;
}

describe('Payments API Integration', () => {
  let server: Server;
  let baseUrl: string;
  let userAId: string;
  let userBId: string;
  let userAToken: string;
  let userBToken: string;
  const createdOrderCodes: number[] = [];

  async function createOrder(
    token: string,
    amount = 50000,
    description = 'Order with a long description for PayOS clamping',
  ): Promise<OrderDTO> {
    const response = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': `order-${randomUUID()}`,
      },
      body: JSON.stringify({ amount, description }),
    });

    const rawBody = await response.text();
    expect(response.status, rawBody).toBe(HTTP_STATUS.HTTP_201_CREATED);
    return JSON.parse(rawBody) as OrderDTO;
  }

  beforeAll(async () => {
    expect(env.PAYOS_MOCK_MODE).toBe(true);

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const address = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });

    const nonce = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const userA = await authService.register({
      email: `payments_a_${nonce}@example.com`,
      username: `payments_a_${nonce}`,
      password: 'Password123!',
    });
    const userB = await authService.register({
      email: `payments_b_${nonce}@example.com`,
      username: `payments_b_${nonce}`,
      password: 'Password123!',
    });

    userAId = userA.user.id;
    userBId = userB.user.id;
    userAToken = userA.tokens.accessToken;
    userBToken = userB.tokens.accessToken;
  });

  afterAll(async () => {
    const redis = await requireRedis().catch(() => undefined);
    if (redis && createdOrderCodes.length > 0) {
      await Promise.all(
        createdOrderCodes.map((orderCode) => redis.del(`mock:payos:payment:${orderCode}`)),
      );
    }

    const testUserIds = [userAId, userBId].filter(Boolean);
    if (testUserIds.length > 0) {
      const userOrders = await db
        .select({ id: orders.id })
        .from(orders)
        .where(inArray(orders.userId, testUserIds));
      const orderIds = userOrders.map((order) => order.id);

      if (orderIds.length > 0) {
        await db.delete(payments).where(inArray(payments.orderId, orderIds));
      }

      await db.delete(idempotencyKeys).where(inArray(idempotencyKeys.userId, testUserIds));
      await db.delete(orders).where(inArray(orders.userId, testUserIds));
      await db.delete(accounts).where(inArray(accounts.userId, testUserIds));
      await db.delete(users).where(inArray(users.id, testUserIds));
    }

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await disconnectRedis();
    await disconnectDatabase();
  });

  describe('POST /api/v1/payments', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: randomUUID() }),
      });

      expect(response.status).toBe(HTTP_STATUS.HTTP_401_UNAUTHORIZED);
    });

    it('rejects missing, blank, or oversized Idempotency-Key header with 400', async () => {
      const missingHeader = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ orderId: randomUUID() }),
      });
      expect(missingHeader.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);

      const blankHeader = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': '   ',
        },
        body: JSON.stringify({ orderId: randomUUID() }),
      });
      expect(blankHeader.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);

      const oversizedHeader = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': 'x'.repeat(129),
        },
        body: JSON.stringify({ orderId: randomUUID() }),
      });
      expect(oversizedHeader.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
    });

    it('rejects invalid orderId or out-of-range expiresInSeconds with 400 and Zod issues', async () => {
      const invalidOrder = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: 'not-a-uuid' }),
      });
      expect(invalidOrder.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
      const invalidOrderJson = (await invalidOrder.json()) as { issues?: unknown[] };
      expect(Array.isArray(invalidOrderJson.issues)).toBe(true);
      expect(invalidOrderJson.issues?.length).toBeGreaterThan(0);

      const lowExpiry = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: randomUUID(), expiresInSeconds: 30 }),
      });
      expect(lowExpiry.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
      const lowExpiryJson = (await lowExpiry.json()) as { issues?: unknown[] };
      expect(Array.isArray(lowExpiryJson.issues)).toBe(true);

      const highExpiry = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: randomUUID(), expiresInSeconds: 86401 }),
      });
      expect(highExpiry.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
      const highExpiryJson = (await highExpiry.json()) as { issues?: unknown[] };
      expect(Array.isArray(highExpiryJson.issues)).toBe(true);
    });

    it('creates a payment link, stores MockPayOS Redis state with clamped description, and returns 201', async () => {
      const order = await createOrder(
        userAToken,
        75000,
        '123456789012345678901234567890',
      );

      const response = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id, expiresInSeconds: 300 }),
      });

      const rawBody = await response.text();
      expect(response.status, rawBody).toBe(HTTP_STATUS.HTTP_201_CREATED);

      const created = JSON.parse(rawBody) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      expect(created.orderId).toBe(order.id);
      expect(created.amount).toBe(75000);
      expect(created.status).toBe('PENDING');
      expect(created.paymentLinkId).toBeTruthy();
      expect(created.checkoutUrl).toBeTruthy();
      expect(created.qrCode).toBeTruthy();
      expect(created.paidAt).toBeNull();
      expect(created.cancelledAt).toBeNull();

      const redis = await requireRedis();
      const storedRaw = await redis.get(`mock:payos:payment:${created.orderCode}`);
      expect(storedRaw).toBeTruthy();
      const stored = JSON.parse(storedRaw as string) as MockStoredPayment;
      expect(stored.description).toBe('1234567890123456789012345');
      expect(stored.description.length).toBeLessThanOrEqual(25);
      expect(stored.status).toBe('PENDING');
    });

    it('replays identical response for same Idempotency-Key and rejects mismatched payload with 422', async () => {
      const order1 = await createOrder(userAToken, 60000, 'Replay order 1');
      const order2 = await createOrder(userAToken, 65000, 'Replay order 2');
      const idempotencyKey = `pay-replay-${randomUUID()}`;

      const firstResponse = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({ orderId: order1.id }),
      });
      const firstBody = await firstResponse.text();
      expect(firstResponse.status, firstBody).toBe(HTTP_STATUS.HTTP_201_CREATED);
      const firstPayment = JSON.parse(firstBody) as PaymentDTO;
      createdOrderCodes.push(firstPayment.orderCode);

      const replayResponse = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({ orderId: order1.id }),
      });
      const replayBody = await replayResponse.text();
      expect(replayResponse.status, replayBody).toBe(HTTP_STATUS.HTTP_201_CREATED);
      expect(JSON.parse(replayBody) as PaymentDTO).toEqual(firstPayment);

      const dbRows = await db.select().from(payments).where(eq(payments.orderId, order1.id));
      expect(dbRows).toHaveLength(1);

      const mismatchOrderResponse = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({ orderId: order2.id }),
      });
      expect(mismatchOrderResponse.status).toBe(HTTP_STATUS.HTTP_422_UNPROCESSABLE_ENTITY);

      const mismatchExpiryResponse = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({ orderId: order1.id, expiresInSeconds: 600 }),
      });
      expect(mismatchExpiryResponse.status).toBe(HTTP_STATUS.HTTP_422_UNPROCESSABLE_ENTITY);
    });

    it('prevents duplicate payments under concurrent requests with the same Idempotency-Key', async () => {
      const order = await createOrder(userAToken, 68000, 'Concurrent payment order');
      const idempotencyKey = `pay-concurrent-${randomUUID()}`;
      const concurrentRequests = 5;

      const responses = await Promise.all(
        Array.from({ length: concurrentRequests }, () =>
          fetch(`${baseUrl}/api/v1/payments`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${userAToken}`,
              'content-type': 'application/json',
              'idempotency-key': idempotencyKey,
            },
            body: JSON.stringify({ orderId: order.id }),
          }),
        ),
      );

      const statuses = responses.map((res) => res.status);
      const createdCount = statuses.filter((s) => s === HTTP_STATUS.HTTP_201_CREATED).length;
      const conflictCount = statuses.filter((s) => s === HTTP_STATUS.HTTP_409_CONFLICT).length;

      expect(createdCount).toBeGreaterThanOrEqual(1);
      expect(createdCount + conflictCount).toBe(concurrentRequests);

      const dbRows = await db.select().from(payments).where(eq(payments.orderId, order.id));
      expect(dbRows).toHaveLength(1);
      if (dbRows[0]) {
        createdOrderCodes.push(dbRows[0].orderCode);
      }
    });

    it('returns 404 when creating a payment for another user order', async () => {
      const foreignOrder = await createOrder(userBToken, 55000, 'Foreign order');

      const response = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: foreignOrder.id }),
      });

      expect(response.status).toBe(HTTP_STATUS.HTTP_404_NOT_FOUND);
    });

    it('returns 409 when order already has an active pending payment', async () => {
      const order = await createOrder(userAToken, 80000, 'Duplicate active payment order');

      const first = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const firstBody = await first.text();
      expect(first.status, firstBody).toBe(HTTP_STATUS.HTTP_201_CREATED);
      const firstPayment = JSON.parse(firstBody) as PaymentDTO;
      createdOrderCodes.push(firstPayment.orderCode);

      const second = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });

      expect(second.status).toBe(HTTP_STATUS.HTTP_409_CONFLICT);
      const secondBody = (await second.json()) as { message: string };
      expect(secondBody.message).toBe(PAYMENT_ERROR_MESSAGES.ACTIVE_PAYMENT_EXISTS);
    });

    it('returns 409 when order is not PENDING (e.g. PAID)', async () => {
      const order = await createOrder(userAToken, 90000, 'Already paid order');
      await db.update(orders).set({ status: 'PAID' }).where(eq(orders.id, order.id));

      const response = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-paid-order-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });

      expect(response.status).toBe(HTTP_STATUS.HTTP_409_CONFLICT);
      const body = (await response.json()) as { message: string };
      expect(body.message).toBe(PAYMENT_ERROR_MESSAGES.ORDER_NOT_PENDING);
    });
  });

  describe('GET /api/v1/payments', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments`);
      expect(response.status).toBe(HTTP_STATUS.HTTP_401_UNAUTHORIZED);
    });

    it('lists only owned payments with pagination envelope, filters, and bounds', async () => {
      const orderA1 = await createOrder(userAToken, 41000, 'List order A1');
      const orderA2 = await createOrder(userAToken, 42000, 'List order A2');
      const orderB = await createOrder(userBToken, 43000, 'List order B');

      const createPaymentForOrder = async (token: string, orderId: string): Promise<PaymentDTO> => {
        const res = await fetch(`${baseUrl}/api/v1/payments`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'idempotency-key': `pay-list-${randomUUID()}`,
          },
          body: JSON.stringify({ orderId }),
        });
        const body = await res.text();
        expect(res.status, body).toBe(HTTP_STATUS.HTTP_201_CREATED);
        const payment = JSON.parse(body) as PaymentDTO;
        createdOrderCodes.push(payment.orderCode);
        return payment;
      };

      const paymentA1 = await createPaymentForOrder(userAToken, orderA1.id);
      const paymentA2 = await createPaymentForOrder(userAToken, orderA2.id);
      const paymentB = await createPaymentForOrder(userBToken, orderB.id);

      const listResponse = await fetch(`${baseUrl}/api/v1/payments?page=1&limit=10`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const listBody = await listResponse.text();
      expect(listResponse.status, listBody).toBe(HTTP_STATUS.HTTP_200_OK);

      const listData = JSON.parse(listBody) as PaginatedPaymentsResponse;
      expect(listData.pagination.page).toBe(1);
      expect(listData.pagination.limit).toBe(10);
      expect(listData.pagination.total).toBeGreaterThanOrEqual(2);
      const listedIds = listData.items.map((item) => item.id);
      expect(listedIds).toContain(paymentA1.id);
      expect(listedIds).toContain(paymentA2.id);
      expect(listedIds).not.toContain(paymentB.id);

      const byOrderResponse = await fetch(
        `${baseUrl}/api/v1/payments?orderId=${orderA1.id}&status=PENDING`,
        {
          headers: { authorization: `Bearer ${userAToken}` },
        },
      );
      const byOrderBody = await byOrderResponse.text();
      expect(byOrderResponse.status, byOrderBody).toBe(HTTP_STATUS.HTTP_200_OK);
      const byOrderData = JSON.parse(byOrderBody) as PaginatedPaymentsResponse;
      expect(byOrderData.items).toHaveLength(1);
      expect(byOrderData.items[0]?.id).toBe(paymentA1.id);

      const invalidPage = await fetch(`${baseUrl}/api/v1/payments?page=0`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(invalidPage.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);

      const outOfRangePage = await fetch(`${baseUrl}/api/v1/payments?page=99`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const outOfRangeBody = await outOfRangePage.text();
      expect(outOfRangePage.status, outOfRangeBody).toBe(HTTP_STATUS.HTTP_200_OK);
      const outOfRangeData = JSON.parse(outOfRangeBody) as PaginatedPaymentsResponse;
      expect(outOfRangeData.items).toEqual([]);
      expect(outOfRangeData.pagination.page).toBe(99);

      const invalidStatus = await fetch(`${baseUrl}/api/v1/payments?status=INVALID`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(invalidStatus.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
      const invalidStatusJson = (await invalidStatus.json()) as { issues?: unknown[] };
      expect(Array.isArray(invalidStatusJson.issues)).toBe(true);

      const crossTenantFilter = await fetch(`${baseUrl}/api/v1/payments?orderId=${orderA1.id}`, {
        headers: { authorization: `Bearer ${userBToken}` },
      });
      const crossTenantBody = await crossTenantFilter.text();
      expect(crossTenantFilter.status, crossTenantBody).toBe(HTTP_STATUS.HTTP_200_OK);
      const crossTenantData = JSON.parse(crossTenantBody) as PaginatedPaymentsResponse;
      expect(crossTenantData.items).toEqual([]);
      expect(crossTenantData.pagination.total).toBe(0);
    });

    it('breaks createdAt ties deterministically by payment id descending across pages', async () => {
      const order1 = await createOrder(userAToken, 44000, 'Tie break 1');
      const order2 = await createOrder(userAToken, 44500, 'Tie break 2');
      const sameTimestamp = new Date('2026-12-01T00:00:00.000Z');
      const smallerId = '01900000-0000-7000-8000-000000000001';
      const largerId = '01900000-0000-7000-8000-000000000002';

      await db.insert(payments).values([
        {
          id: smallerId,
          orderId: order1.id,
          orderCode: Date.now() * 1000 + 1,
          paymentLinkId: 'tie-link-1',
          checkoutUrl: 'https://pay.payos.vn/web/tie-1',
          qrCode: '000201010212',
          amount: 44000,
          status: 'CANCELLED',
          expiresAt: sameTimestamp,
          createdAt: sameTimestamp,
          updatedAt: sameTimestamp,
        },
        {
          id: largerId,
          orderId: order2.id,
          orderCode: Date.now() * 1000 + 2,
          paymentLinkId: 'tie-link-2',
          checkoutUrl: 'https://pay.payos.vn/web/tie-2',
          qrCode: '000201010212',
          amount: 44500,
          status: 'CANCELLED',
          expiresAt: sameTimestamp,
          createdAt: sameTimestamp,
          updatedAt: sameTimestamp,
        },
      ]);

      const page1Res = await fetch(`${baseUrl}/api/v1/payments?status=CANCELLED&page=1&limit=1`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const page2Res = await fetch(`${baseUrl}/api/v1/payments?status=CANCELLED&page=2&limit=1`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });

      expect(page1Res.status).toBe(HTTP_STATUS.HTTP_200_OK);
      expect(page2Res.status).toBe(HTTP_STATUS.HTTP_200_OK);

      const page1 = (await page1Res.json()) as PaginatedPaymentsResponse;
      const page2 = (await page2Res.json()) as PaginatedPaymentsResponse;

      expect(page1.items[0]?.id).toBe(largerId);
      expect(page2.items[0]?.id).toBe(smallerId);
    });
  });

  describe('GET /api/v1/payments/:id', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments/${randomUUID()}`);
      expect(response.status).toBe(HTTP_STATUS.HTTP_401_UNAUTHORIZED);
    });

    it('rejects invalid UUID parameter with 400', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments/not-a-uuid`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(response.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
    });

    it('returns owned payment by id and returns 404 for another user payment', async () => {
      const order = await createOrder(userAToken, 45000, 'Get payment by id order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-get-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const createBody = await createRes.text();
      expect(createRes.status, createBody).toBe(HTTP_STATUS.HTTP_201_CREATED);
      const created = JSON.parse(createBody) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const getOwned = await fetch(`${baseUrl}/api/v1/payments/${created.id}`, {
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const getOwnedBody = await getOwned.text();
      expect(getOwned.status, getOwnedBody).toBe(HTTP_STATUS.HTTP_200_OK);
      expect(JSON.parse(getOwnedBody) as PaymentDTO).toEqual(created);

      const getForeign = await fetch(`${baseUrl}/api/v1/payments/${created.id}`, {
        headers: { authorization: `Bearer ${userBToken}` },
      });
      expect(getForeign.status).toBe(HTTP_STATUS.HTTP_404_NOT_FOUND);
    });
  });

  describe('PATCH /api/v1/payments/:id/sync', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments/${randomUUID()}/sync`, {
        method: 'PATCH',
      });
      expect(response.status).toBe(HTTP_STATUS.HTTP_401_UNAUTHORIZED);
    });

    it('rejects invalid UUID parameter with 400', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments/not-a-uuid/sync`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(response.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
    });

    it('returns 404 for another user payment', async () => {
      const order = await createOrder(userAToken, 51000, 'Sync ownership order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-sync-own-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const created = JSON.parse(await createRes.text()) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const foreignRes = await fetch(`${baseUrl}/api/v1/payments/${created.id}/sync`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userBToken}` },
      });
      expect(foreignRes.status).toBe(HTTP_STATUS.HTTP_404_NOT_FOUND);
    });

    it('syncs EXPIRED MockPayOS status and allows creating a new payment on the same PENDING order', async () => {
      const order = await createOrder(userAToken, 52000, 'Sync expired order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-sync-exp-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const created = JSON.parse(await createRes.text()) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const redis = await requireRedis();
      const rawStored = await redis.get(`mock:payos:payment:${created.orderCode}`);
      const stored = JSON.parse(rawStored as string) as MockStoredPayment;
      expect(stored.status).toBe('PENDING');
      stored.expiredAt = Math.floor(Date.now() / 1000) - 10;
      await redis.set(`mock:payos:payment:${created.orderCode}`, JSON.stringify(stored));

      const syncRes = await fetch(`${baseUrl}/api/v1/payments/${created.id}/sync`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const syncBody = await syncRes.text();
      expect(syncRes.status, syncBody).toBe(HTTP_STATUS.HTTP_200_OK);
      const synced = JSON.parse(syncBody) as PaymentDTO;
      expect(synced.status).toBe('EXPIRED');

      const [orderRow] = await db.select().from(orders).where(eq(orders.id, order.id));
      expect(orderRow?.status).toBe('PENDING');

      const retryRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-sync-exp-retry-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const retryBody = await retryRes.text();
      expect(retryRes.status, retryBody).toBe(HTTP_STATUS.HTTP_201_CREATED);
      const retried = JSON.parse(retryBody) as PaymentDTO;
      createdOrderCodes.push(retried.orderCode);
      expect(retried.id).not.toBe(created.id);
      expect(retried.orderCode).not.toBe(created.orderCode);
      expect(retried.status).toBe('PENDING');
    });

    it('syncs PAID MockPayOS status idempotently, marks order PAID, and rejects retry payment creation with 409', async () => {
      const order = await createOrder(userAToken, 53000, 'Sync paid order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-sync-paid-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const created = JSON.parse(await createRes.text()) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const redis = await requireRedis();
      const rawStored = await redis.get(`mock:payos:payment:${created.orderCode}`);
      const stored = JSON.parse(rawStored as string) as MockStoredPayment;
      stored.status = 'PAID';
      await redis.set(`mock:payos:payment:${created.orderCode}`, JSON.stringify(stored));

      const firstSync = await fetch(`${baseUrl}/api/v1/payments/${created.id}/sync`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const firstBody = await firstSync.text();
      expect(firstSync.status, firstBody).toBe(HTTP_STATUS.HTTP_200_OK);
      const firstSynced = JSON.parse(firstBody) as PaymentDTO;
      expect(firstSynced.status).toBe('PAID');
      expect(firstSynced.paidAt).toBeTruthy();

      const secondSync = await fetch(`${baseUrl}/api/v1/payments/${created.id}/sync`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const secondBody = await secondSync.text();
      expect(secondSync.status, secondBody).toBe(HTTP_STATUS.HTTP_200_OK);
      expect(JSON.parse(secondBody) as PaymentDTO).toEqual(firstSynced);

      const [updatedOrder] = await db.select().from(orders).where(eq(orders.id, order.id));
      expect(updatedOrder?.status).toBe('PAID');

      const retryRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-sync-paid-retry-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      expect(retryRes.status).toBe(HTTP_STATUS.HTTP_409_CONFLICT);
      const retryPaidBody = (await retryRes.json()) as { message: string };
      expect(retryPaidBody.message).toBe(PAYMENT_ERROR_MESSAGES.ORDER_NOT_PENDING);
    });
  });

  describe('PATCH /api/v1/payments/:id/cancel', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments/${randomUUID()}/cancel`, {
        method: 'PATCH',
      });
      expect(response.status).toBe(HTTP_STATUS.HTTP_401_UNAUTHORIZED);
    });

    it('rejects invalid UUID parameter or invalid reason with 400 and Zod issues', async () => {
      const invalidIdRes = await fetch(`${baseUrl}/api/v1/payments/not-a-uuid/cancel`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(invalidIdRes.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);

      for (const invalidBody of [
        { reason: '   ' },
        { reason: 'a'.repeat(256) },
        { reason: 123 },
      ]) {
        const res = await fetch(`${baseUrl}/api/v1/payments/${randomUUID()}/cancel`, {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${userAToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(invalidBody),
        });
        expect(res.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
        const json = (await res.json()) as { issues?: unknown[] };
        expect(Array.isArray(json.issues)).toBe(true);
      }
    });

    it('returns 404 for another user payment', async () => {
      const order = await createOrder(userAToken, 54000, 'Cancel ownership order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-cancel-own-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const created = JSON.parse(await createRes.text()) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const foreignRes = await fetch(`${baseUrl}/api/v1/payments/${created.id}/cancel`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userBToken}` },
      });
      expect(foreignRes.status).toBe(HTTP_STATUS.HTTP_404_NOT_FOUND);
    });

    it('cancels payment with reason, updates MockPayOS Redis, keeps order PENDING, and allows retry', async () => {
      const order = await createOrder(userAToken, 55000, 'Cancel with reason order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-cancel-reason-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const created = JSON.parse(await createRes.text()) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const cancelRes = await fetch(`${baseUrl}/api/v1/payments/${created.id}/cancel`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Customer changed payment method' }),
      });
      const cancelBody = await cancelRes.text();
      expect(cancelRes.status, cancelBody).toBe(HTTP_STATUS.HTTP_200_OK);
      const cancelled = JSON.parse(cancelBody) as PaymentDTO;
      expect(cancelled.status).toBe('CANCELLED');
      expect(cancelled.cancelledAt).toBeTruthy();

      const redis = await requireRedis();
      const rawStored = await redis.get(`mock:payos:payment:${created.orderCode}`);
      const stored = JSON.parse(rawStored as string) as MockStoredPayment & {
        cancellationReason: string | null;
      };
      expect(stored.status).toBe('CANCELLED');
      expect(stored.cancellationReason).toBe('Customer changed payment method');

      const [orderRow] = await db.select().from(orders).where(eq(orders.id, order.id));
      expect(orderRow?.status).toBe('PENDING');

      const retryRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-cancel-retry-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const retryBody = await retryRes.text();
      expect(retryRes.status, retryBody).toBe(HTTP_STATUS.HTTP_201_CREATED);
      const retried = JSON.parse(retryBody) as PaymentDTO;
      createdOrderCodes.push(retried.orderCode);
      expect(retried.id).not.toBe(created.id);
    });

    it('cancels payment without request body (optional body defaults to {})', async () => {
      const order = await createOrder(userAToken, 56000, 'Bodyless cancel order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-cancel-nobody-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const created = JSON.parse(await createRes.text()) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const cancelRes = await fetch(`${baseUrl}/api/v1/payments/${created.id}/cancel`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      const cancelBody = await cancelRes.text();
      expect(cancelRes.status, cancelBody).toBe(HTTP_STATUS.HTTP_200_OK);
      const cancelled = JSON.parse(cancelBody) as PaymentDTO;
      expect(cancelled.status).toBe('CANCELLED');
    });

    it('returns 409 when cancelling already CANCELLED or PAID payment', async () => {
      const order = await createOrder(userAToken, 57000, 'Double cancel order');
      const createRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-cancel-409-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      const created = JSON.parse(await createRes.text()) as PaymentDTO;
      createdOrderCodes.push(created.orderCode);

      const firstCancel = await fetch(`${baseUrl}/api/v1/payments/${created.id}/cancel`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(firstCancel.status).toBe(HTTP_STATUS.HTTP_200_OK);

      const secondCancel = await fetch(`${baseUrl}/api/v1/payments/${created.id}/cancel`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(secondCancel.status).toBe(HTTP_STATUS.HTTP_409_CONFLICT);
      const secondCancelBody = (await secondCancel.json()) as { message: string };
      expect(secondCancelBody.message).toBe(PAYMENT_ERROR_MESSAGES.NOT_PENDING_TO_CANCEL);

      const paidOrder = await createOrder(userAToken, 58000, 'Cancel paid order');
      const createPaidRes = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-cancel-paid-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: paidOrder.id }),
      });
      const createdPaid = JSON.parse(await createPaidRes.text()) as PaymentDTO;
      createdOrderCodes.push(createdPaid.orderCode);

      const redis = await requireRedis();
      const rawStored = await redis.get(`mock:payos:payment:${createdPaid.orderCode}`);
      const stored = JSON.parse(rawStored as string) as MockStoredPayment;
      stored.status = 'PAID';
      await redis.set(`mock:payos:payment:${createdPaid.orderCode}`, JSON.stringify(stored));

      await fetch(`${baseUrl}/api/v1/payments/${createdPaid.id}/sync`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });

      const cancelPaidRes = await fetch(`${baseUrl}/api/v1/payments/${createdPaid.id}/cancel`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${userAToken}` },
      });
      expect(cancelPaidRes.status).toBe(HTTP_STATUS.HTTP_409_CONFLICT);
      const cancelPaidBody = (await cancelPaidRes.json()) as { message: string };
      expect(cancelPaidBody.message).toBe(PAYMENT_ERROR_MESSAGES.ORDER_ALREADY_PAID);
    });
  });

  describe('OpenAPI Contract', () => {
    it('exposes all payments paths and PaginatedPaymentsResponse schema in /openapi.json', async () => {
      const response = await fetch(`${baseUrl}/openapi.json`);
      expect(response.status).toBe(HTTP_STATUS.HTTP_200_OK);

      const doc = (await response.json()) as {
        paths: Record<string, unknown>;
        components?: {
          schemas?: {
            PaginatedPaymentsResponse?: {
              properties?: Record<string, unknown>;
            };
          };
        };
      };

      expect(doc.paths['/api/v1/payments']).toBeDefined();
      expect(doc.paths['/api/v1/payments/{id}']).toBeDefined();
      expect(doc.paths['/api/v1/payments/{id}/sync']).toBeDefined();
      expect(doc.paths['/api/v1/payments/{id}/cancel']).toBeDefined();
      expect(
        doc.components?.schemas?.PaginatedPaymentsResponse?.properties?.pagination,
      ).toBeDefined();
    });
  });
});
