import type { WebhookData } from '@payos/node';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { app } from '../../src/app.js';
import { db, disconnectDatabase } from '../../src/config/db.js';
import { env } from '../../src/config/env.js';
import { signPayosWebhookData } from '../../src/config/payos.js';
import { disconnectRedis, requireRedis } from '../../src/config/redis.js';
import {
  accounts,
  idempotencyKeys,
  orders,
  payments,
  users,
  webhookEvents,
} from '../../src/models/index.js';
import { authService } from '../../src/modules/auth/auth.service.js';
import type { OrderDTO } from '../../src/modules/orders/orders.schemas.js';
import type { PaymentDTO } from '../../src/modules/payments/payments.schemas.js';
import { WEBHOOK_CONFIG } from '../../src/modules/webhooks/webhooks.constants.js';
import type {
  PayosWebhookPayload,
  PayosWebhookResponse,
} from '../../src/modules/webhooks/webhooks.schemas.js';
import { HTTP_STATUS } from '../../src/shared/constants/http-status.js';

interface MockStoredPayment {
  id: string;
  orderCode: number;
  amount: number;
  description: string;
  status: string;
  createdAt: string;
  expiredAt?: number;
  cancellationReason: string | null;
  canceledAt: string | null;
}

describe('Payment & Webhook Concurrency Integration', () => {
  let server: Server;
  let baseUrl: string;
  let userId: string;
  let token: string;
  const trackedOrderCodes: number[] = [];

  async function createOrder(amount = 150000): Promise<OrderDTO> {
    const res = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': `order-${randomUUID()}`,
      },
      body: JSON.stringify({ amount, description: 'Concurrency integration order' }),
    });
    const raw = await res.text();
    expect(res.status, raw).toBe(HTTP_STATUS.HTTP_201_CREATED);
    return JSON.parse(raw) as OrderDTO;
  }

  async function createPaymentRequest(
    orderId: string,
    idempotencyKey: string,
  ): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`${baseUrl}/api/v1/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({ orderId }),
    });
    const body = (await res.json()) as unknown;
    if (res.status === HTTP_STATUS.HTTP_201_CREATED) {
      const payment = body as PaymentDTO;
      trackedOrderCodes.push(payment.orderCode);
    }
    return { status: res.status, body };
  }

  async function createOrderAndPayment(
    amount = 150000,
  ): Promise<{ order: OrderDTO; payment: PaymentDTO }> {
    const order = await createOrder(amount);
    const created = await createPaymentRequest(order.id, `pay-${randomUUID()}`);
    expect(created.status).toBe(HTTP_STATUS.HTTP_201_CREATED);
    return { order, payment: created.body as PaymentDTO };
  }

  function buildSignedPaidWebhook(
    payment: PaymentDTO,
    reference: string,
  ): PayosWebhookPayload {
    const data: PayosWebhookPayload['data'] = {
      orderCode: payment.orderCode,
      amount: payment.amount,
      description: 'Concurrency order payment',
      accountNumber: '12345678',
      reference,
      transactionDateTime: '2026-11-30 09:00:00',
      currency: 'VND',
      paymentLinkId: payment.paymentLinkId,
      code: WEBHOOK_CONFIG.PAYOS_SUCCESS_CODE,
      desc: 'success',
    };

    return {
      code: WEBHOOK_CONFIG.PAYOS_SUCCESS_CODE,
      desc: 'success',
      success: true,
      data,
      signature: signPayosWebhookData(data as WebhookData, env.PAYOS_CHECKSUM_KEY),
    };
  }

  async function postWebhook(
    payload: PayosWebhookPayload,
  ): Promise<{ status: number; body: PayosWebhookResponse }> {
    const res = await fetch(`${baseUrl}/api/v1/webhooks/payos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as PayosWebhookResponse;
    return { status: res.status, body };
  }

  beforeAll(async () => {
    expect(env.PAYOS_MOCK_MODE).toBe(true);

    const nonce = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const registered = await authService.register({
      email: `concurrency_it_${nonce}@example.com`,
      username: `concurrency_it_${nonce}`,
      password: 'Password123!',
    });
    userId = registered.user.id;
    token = registered.tokens.accessToken;

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    try {
      if (trackedOrderCodes.length > 0) {
        await db
          .delete(webhookEvents)
          .where(inArray(webhookEvents.orderCode, trackedOrderCodes));
        const redis = await requireRedis();
        await Promise.all(
          trackedOrderCodes.map((code) => redis.del(`mock:payos:payment:${code}`)),
        );
      }

      if (userId) {
        const userOrders = await db
          .select({ id: orders.id })
          .from(orders)
          .where(eq(orders.userId, userId));
        const orderIds = userOrders.map((row) => row.id);
        if (orderIds.length > 0) {
          await db.delete(payments).where(inArray(payments.orderId, orderIds));
          await db.delete(orders).where(inArray(orders.id, orderIds));
        }

        await db.delete(idempotencyKeys).where(eq(idempotencyKeys.userId, userId));
        await db.delete(accounts).where(eq(accounts.userId, userId));
        await db.delete(users).where(eq(users.id, userId));
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      await disconnectRedis();
      await disconnectDatabase();
    }
  });

  it('1. concurrent POST /api/v1/payments with distinct Idempotency-Keys allows only 1 PENDING payment', async () => {
    const order = await createOrder(100000);

    const results = await Promise.all([
      createPaymentRequest(order.id, `distinct-1-${randomUUID()}`),
      createPaymentRequest(order.id, `distinct-2-${randomUUID()}`),
      createPaymentRequest(order.id, `distinct-3-${randomUUID()}`),
    ]);

    const created = results.filter((r) => r.status === HTTP_STATUS.HTTP_201_CREATED);
    const conflicts = results.filter((r) => r.status === HTTP_STATUS.HTTP_409_CONFLICT);

    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(2);

    const rows = await db
      .select()
      .from(payments)
      .where(eq(payments.orderId, order.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('PENDING');
  });

  it('2. concurrent POST /api/v1/payments with identical Idempotency-Key rejects in-flight duplicates and replays after commit', async () => {
    const order = await createOrder(110000);
    const sharedKey = `shared-${randomUUID()}`;

    const results = await Promise.all([
      createPaymentRequest(order.id, sharedKey),
      createPaymentRequest(order.id, sharedKey),
      createPaymentRequest(order.id, sharedKey),
    ]);

    const created = results.filter((r) => r.status === HTTP_STATUS.HTTP_201_CREATED);
    const conflicts = results.filter((r) => r.status === HTTP_STATUS.HTTP_409_CONFLICT);

    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(2);

    const winnerPayment = created[0]!.body as PaymentDTO;

    const replay = await createPaymentRequest(order.id, sharedKey);
    expect(replay.status).toBe(HTTP_STATUS.HTTP_201_CREATED);
    expect(replay.body).toEqual(winnerPayment);
  });

  it('3. concurrent duplicate POST /api/v1/webhooks/payos processes exactly once', async () => {
    const { order, payment } = await createOrderAndPayment(125000);
    const sharedReference = `REF-CONC-${randomUUID().slice(0, 10)}`;
    const payload = buildSignedPaidWebhook(payment, sharedReference);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => postWebhook(payload)),
    );

    for (const response of responses) {
      expect(response.status).toBe(HTTP_STATUS.HTTP_200_OK);
      expect(response.body.received).toBe(true);
      expect(response.body.ignored).toBe(false);
    }

    const fresh = responses.filter((r) => !r.body.duplicate);
    const duplicates = responses.filter((r) => r.body.duplicate);
    expect(fresh).toHaveLength(1);
    expect(duplicates).toHaveLength(4);

    const eventRows = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, payment.orderCode));
    expect(eventRows).toHaveLength(1);

    const [updatedPayment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, payment.id));
    const [updatedOrder] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, order.id));

    expect(updatedPayment?.status).toBe('PAID');
    expect(updatedPayment?.paidAt).not.toBeNull();
    expect(updatedOrder?.status).toBe('PAID');
  });

  it('4. race between PAID webhook and PATCH /cancel settles cleanly to PAID without deadlocks', async () => {
    const { order, payment } = await createOrderAndPayment(140000);
    const payload = buildSignedPaidWebhook(
      payment,
      `REF-RACE-CANCEL-${randomUUID().slice(0, 8)}`,
    );

    const [webhookResult, cancelRes] = await Promise.all([
      postWebhook(payload),
      fetch(`${baseUrl}/api/v1/payments/${payment.id}/cancel`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Concurrent cancel race' }),
      }),
    ]);

    expect(webhookResult.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(webhookResult.body).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });
    expect([HTTP_STATUS.HTTP_200_OK, HTTP_STATUS.HTTP_409_CONFLICT]).toContain(
      cancelRes.status,
    );

    const [finalPayment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, payment.id));
    const [finalOrder] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, order.id));

    expect(finalPayment?.status).toBe('PAID');
    expect(finalPayment?.paidAt).not.toBeNull();
    expect(finalOrder?.status).toBe('PAID');
  });

  it('5. race between PATCH /sync and PAID webhook settles cleanly to PAID with paidAt preserved', async () => {
    const { order, payment } = await createOrderAndPayment(160000);

    const redis = await requireRedis();
    const redisKey = `mock:payos:payment:${payment.orderCode}`;
    const rawStored = await redis.get(redisKey);
    expect(rawStored).not.toBeNull();
    const stored = JSON.parse(rawStored!) as MockStoredPayment;
    await redis.set(redisKey, JSON.stringify({ ...stored, status: 'PAID' }));

    const payload = buildSignedPaidWebhook(
      payment,
      `REF-RACE-SYNC-${randomUUID().slice(0, 8)}`,
    );

    const [syncRes, webhookResult] = await Promise.all([
      fetch(`${baseUrl}/api/v1/payments/${payment.id}/sync`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}` },
      }),
      postWebhook(payload),
    ]);

    expect(syncRes.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(webhookResult.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(webhookResult.body.received).toBe(true);
    expect(webhookResult.body.duplicate).toBe(false);

    const [finalPayment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, payment.id));
    const [finalOrder] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, order.id));

    expect(finalPayment?.status).toBe('PAID');
    expect(finalPayment?.paidAt).not.toBeNull();
    expect(finalOrder?.status).toBe('PAID');
  });

  it('6. expired payment synced to EXPIRED allows creating a new payment on the same PENDING order', async () => {
    const { order, payment } = await createOrderAndPayment(180000);

    const redis = await requireRedis();
    const redisKey = `mock:payos:payment:${payment.orderCode}`;
    const rawStored = await redis.get(redisKey);
    expect(rawStored).not.toBeNull();
    const stored = JSON.parse(rawStored!) as MockStoredPayment;
    await redis.set(
      redisKey,
      JSON.stringify({ ...stored, expiredAt: Math.floor(Date.now() / 1000) - 10 }),
    );

    const syncRes = await fetch(`${baseUrl}/api/v1/payments/${payment.id}/sync`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}` },
    });
    const syncedRaw = await syncRes.text();
    expect(syncRes.status, syncedRaw).toBe(HTTP_STATUS.HTTP_200_OK);
    const synced = JSON.parse(syncedRaw) as PaymentDTO;
    expect(synced.status).toBe('EXPIRED');

    const retry = await createPaymentRequest(order.id, `reattempt-${randomUUID()}`);
    expect(retry.status).toBe(HTTP_STATUS.HTTP_201_CREATED);
    const retryPayment = retry.body as PaymentDTO;
    expect(retryPayment.orderId).toBe(order.id);
    expect(retryPayment.orderCode).not.toBe(payment.orderCode);
    expect(retryPayment.status).toBe('PENDING');
  });
});
