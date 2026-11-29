import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { app } from '../../src/app.js';
import { db, disconnectDatabase } from '../../src/config/db.js';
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

    it('rejects missing Idempotency-Key header with 400', async () => {
      const response = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ orderId: randomUUID() }),
      });

      expect(response.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
    });

    it('rejects invalid orderId or out-of-range expiresInSeconds with 400', async () => {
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

      const invalidExpiry = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-${randomUUID()}`,
        },
        body: JSON.stringify({ orderId: randomUUID(), expiresInSeconds: 30 }),
      });
      expect(invalidExpiry.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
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

      const mismatchResponse = await fetch(`${baseUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({ orderId: order2.id }),
      });
      expect(mismatchResponse.status).toBe(HTTP_STATUS.HTTP_422_UNPROCESSABLE_ENTITY);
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
});
