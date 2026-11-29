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
import {
  WEBHOOK_CONFIG,
  WEBHOOK_ERROR_CODES,
} from '../../src/modules/webhooks/webhooks.constants.js';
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
  expiredAt?: number;
}

describe('Webhooks API Integration', () => {
  let server: Server;
  let baseUrl: string;
  let userId: string;
  let token: string;
  const trackedOrderCodes: number[] = [];

  async function createOrderAndPayment(
    amount = 120000,
  ): Promise<{ order: OrderDTO; payment: PaymentDTO }> {
    const orderRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': `order-${randomUUID()}`,
      },
      body: JSON.stringify({ amount, description: 'Webhook integration order' }),
    });
    const orderRaw = await orderRes.text();
    expect(orderRes.status, orderRaw).toBe(HTTP_STATUS.HTTP_201_CREATED);
    const order = JSON.parse(orderRaw) as OrderDTO;

    const paymentRes = await fetch(`${baseUrl}/api/v1/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': `pay-${randomUUID()}`,
      },
      body: JSON.stringify({ orderId: order.id }),
    });
    const paymentRaw = await paymentRes.text();
    expect(paymentRes.status, paymentRaw).toBe(HTTP_STATUS.HTTP_201_CREATED);
    const payment = JSON.parse(paymentRaw) as PaymentDTO;
    trackedOrderCodes.push(payment.orderCode);
    return { order, payment };
  }

  function buildSignedWebhook(
    overrides: {
      success?: boolean;
      code?: string;
      desc?: string;
      data?: Partial<PayosWebhookPayload['data']>;
    } = {},
  ): PayosWebhookPayload {
    const orderCode = overrides.data?.orderCode ?? Date.now();
    const data: PayosWebhookPayload['data'] = {
      orderCode,
      amount: 120000,
      description: 'Order payment',
      accountNumber: '12345678',
      reference: `REF-${randomUUID().slice(0, 12)}`,
      transactionDateTime: '2026-11-29 15:30:00',
      currency: 'VND',
      paymentLinkId: `mock-pl-${orderCode}`,
      code: '00',
      desc: 'Thanh cong',
      counterAccountBankId: '',
      counterAccountBankName: '',
      counterAccountName: '',
      counterAccountNumber: '',
      virtualAccountName: '',
      virtualAccountNumber: '',
      ...overrides.data,
    };

    return {
      code: overrides.code ?? '00',
      desc: overrides.desc ?? 'success',
      success: overrides.success ?? true,
      data,
      signature: signPayosWebhookData(
        data as WebhookData,
        env.PAYOS_CHECKSUM_KEY,
      ),
    };
  }

  async function postWebhook(body: unknown): Promise<Response> {
    return fetch(`${baseUrl}/api/v1/webhooks/payos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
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
    const registered = await authService.register({
      email: `webhooks_${nonce}@example.com`,
      username: `webhooks_${nonce}`,
      password: 'Password123!',
    });
    userId = registered.user.id;
    token = registered.tokens.accessToken;
  });

  afterAll(async () => {
    try {
      if (trackedOrderCodes.length > 0) {
        await db
          .delete(webhookEvents)
          .where(inArray(webhookEvents.orderCode, trackedOrderCodes));
        const redis = await requireRedis();
        await Promise.all(
          trackedOrderCodes.map((orderCode) =>
            redis.del(`mock:payos:payment:${orderCode}`),
          ),
        );
      }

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
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await disconnectRedis();
      await disconnectDatabase();
    }
  });

  it('rejects malformed payload with 400 and Zod issues', async () => {
    const res = await postWebhook({
      code: '00',
      desc: 'success',
      success: true,
      data: { orderCode: -1, amount: -5, reference: '' },
    });
    expect(res.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
    const body = (await res.json()) as { success: boolean; issues: unknown[] };
    expect(body.success).toBe(false);
    expect(Array.isArray(body.issues)).toBe(true);
  });

  it('rejects invalid or tampered HMAC signature with 401 INVALID_WEBHOOK_SIGNATURE', async () => {
    const { order, payment } = await createOrderAndPayment(120000);
    const valid = buildSignedWebhook({
      data: {
        orderCode: payment.orderCode,
        amount: payment.amount,
        paymentLinkId: payment.paymentLinkId,
      },
    });
    const tampered: PayosWebhookPayload = {
      ...valid,
      data: { ...valid.data, amount: 999999 },
    };

    const res = await postWebhook(tampered);
    expect(res.status).toBe(HTTP_STATUS.HTTP_401_UNAUTHORIZED);
    const body = (await res.json()) as { success: boolean; code: string };
    expect(body.success).toBe(false);
    expect(body.code).toBe(WEBHOOK_ERROR_CODES.INVALID_WEBHOOK_SIGNATURE);

    const events = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, payment.orderCode));
    expect(events).toHaveLength(0);
    const [pRow] = await db.select().from(payments).where(eq(payments.id, payment.id));
    const [oRow] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(pRow?.status).toBe('PENDING');
    expect(oRow?.status).toBe('PENDING');
  });

  it('returns ignored: true without persisting rows for PayOS test ping (123) and unknown orderCode', async () => {
    const ping = buildSignedWebhook({
      data: { orderCode: WEBHOOK_CONFIG.PAYOS_TEST_PING_ORDER_CODE, amount: 0 },
    });
    const unknownOrderCode = 999_000_111_222;
    const unknown = buildSignedWebhook({
      data: { orderCode: unknownOrderCode, amount: 50000 },
    });
    trackedOrderCodes.push(WEBHOOK_CONFIG.PAYOS_TEST_PING_ORDER_CODE, unknownOrderCode);

    const firstPing = await postWebhook(ping);
    expect(firstPing.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(await firstPing.json()).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
    });

    const secondPing = await postWebhook(ping);
    expect(secondPing.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(await secondPing.json()).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
    });

    const unknownRes = await postWebhook(unknown);
    expect(unknownRes.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(await unknownRes.json()).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
    });

    const pingRows = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, WEBHOOK_CONFIG.PAYOS_TEST_PING_ORDER_CODE));
    const unknownRows = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, unknownOrderCode));
    expect(pingRows).toHaveLength(0);
    expect(unknownRows).toHaveLength(0);
  });

  it('marks payment and order PAID on valid PAID webhook and deduplicates retries', async () => {
    const { order, payment } = await createOrderAndPayment(120000);
    const payload = buildSignedWebhook({
      data: {
        orderCode: payment.orderCode,
        amount: 120000,
        paymentLinkId: payment.paymentLinkId,
      },
    });

    const res1 = await postWebhook(payload);
    expect(res1.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect((await res1.json()) as PayosWebhookResponse).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });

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

    const getPaymentRes = await fetch(`${baseUrl}/api/v1/payments/${payment.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getPaymentRes.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(((await getPaymentRes.json()) as PaymentDTO).status).toBe('PAID');

    const getOrderRes = await fetch(`${baseUrl}/api/v1/orders/${order.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getOrderRes.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(((await getOrderRes.json()) as OrderDTO).status).toBe('PAID');

    const res2 = await postWebhook(payload);
    expect(res2.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect((await res2.json()) as PayosWebhookResponse).toEqual({
      received: true,
      duplicate: true,
      ignored: false,
    });

    const events = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, payment.orderCode));
    expect(events).toHaveLength(1);
    const [recheckedPayment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, payment.id));
    expect(recheckedPayment?.paidAt?.toISOString()).toBe(
      updatedPayment?.paidAt?.toISOString(),
    );
  });

  it('rejects PAID webhook with 400 WEBHOOK_AMOUNT_MISMATCH and rolls back webhook_events', async () => {
    const { order, payment } = await createOrderAndPayment(150000);
    const payload = buildSignedWebhook({
      data: {
        orderCode: payment.orderCode,
        amount: 99000,
        paymentLinkId: payment.paymentLinkId,
      },
    });

    const res = await postWebhook(payload);
    expect(res.status).toBe(HTTP_STATUS.HTTP_400_BAD_REQUEST);
    const body = (await res.json()) as { success: boolean; code: string };
    expect(body.success).toBe(false);
    expect(body.code).toBe(WEBHOOK_ERROR_CODES.WEBHOOK_AMOUNT_MISMATCH);

    const events = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, payment.orderCode));
    expect(events).toHaveLength(0);
    const [pRow] = await db.select().from(payments).where(eq(payments.id, payment.id));
    const [oRow] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(pRow?.status).toBe('PENDING');
    expect(oRow?.status).toBe('PENDING');
  });

  it('persists non-success webhooks without mutating payment or order status', async () => {
    const { order, payment } = await createOrderAndPayment(150000);
    const failedZeroAmount = buildSignedWebhook({
      success: false,
      data: {
        orderCode: payment.orderCode,
        amount: 0,
        code: '01',
        paymentLinkId: payment.paymentLinkId,
      },
    });
    const nonZeroCode = buildSignedWebhook({
      success: true,
      data: {
        orderCode: payment.orderCode,
        amount: 150000,
        code: '01',
        paymentLinkId: payment.paymentLinkId,
      },
    });

    for (const payload of [failedZeroAmount, nonZeroCode]) {
      const res = await postWebhook(payload);
      expect(res.status).toBe(HTTP_STATUS.HTTP_200_OK);
      expect(await res.json()).toEqual({
        received: true,
        duplicate: false,
        ignored: false,
      });
    }

    const events = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, payment.orderCode));
    expect(events).toHaveLength(2);
    const [pRow] = await db.select().from(payments).where(eq(payments.id, payment.id));
    const [oRow] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(pRow?.status).toBe('PENDING');
    expect(oRow?.status).toBe('PENDING');
  });

  it('returns ignored: true and preserves paidAt when payment was already settled via sync', async () => {
    const { payment } = await createOrderAndPayment(80000);
    const redis = await requireRedis();
    const key = `mock:payos:payment:${payment.orderCode}`;
    const stored = JSON.parse((await redis.get(key)) ?? '{}') as MockStoredPayment;
    await redis.set(key, JSON.stringify({ ...stored, status: 'PAID' }));

    const syncRes = await fetch(`${baseUrl}/api/v1/payments/${payment.id}/sync`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(syncRes.status).toBe(HTTP_STATUS.HTTP_200_OK);
    const synced = (await syncRes.json()) as PaymentDTO;
    expect(synced.status).toBe('PAID');

    const webhookRes = await postWebhook(
      buildSignedWebhook({
        data: {
          orderCode: payment.orderCode,
          amount: 80000,
          paymentLinkId: payment.paymentLinkId,
        },
      }),
    );
    expect(webhookRes.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(await webhookRes.json()).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
    });

    const [pRow] = await db.select().from(payments).where(eq(payments.id, payment.id));
    expect(pRow?.paidAt?.toISOString()).toBe(synced.paidAt);
    const events = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.orderCode, payment.orderCode));
    expect(events).toHaveLength(1);
  });

  it('recovers CANCELLED payment on late PAID webhook and handles already-PAID order', async () => {
    // (a) Cancelled payment -> late PAID webhook settles both payment and order
    const { order: orderA, payment: paymentA } = await createOrderAndPayment(90000);
    const cancelA = await fetch(`${baseUrl}/api/v1/payments/${paymentA.id}/cancel`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cancellationReason: 'Test cancel' }),
    });
    expect(cancelA.status).toBe(HTTP_STATUS.HTTP_200_OK);

    const lateA = await postWebhook(
      buildSignedWebhook({
        data: {
          orderCode: paymentA.orderCode,
          amount: 90000,
          paymentLinkId: paymentA.paymentLinkId,
        },
      }),
    );
    expect(lateA.status).toBe(HTTP_STATUS.HTTP_200_OK);
    expect(await lateA.json()).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });
    const [pA] = await db.select().from(payments).where(eq(payments.id, paymentA.id));
    const [oA] = await db.select().from(orders).where(eq(orders.id, orderA.id));
    expect(pA?.status).toBe('PAID');
    expect(pA?.paidAt).not.toBeNull();
    expect(oA?.status).toBe('PAID');

    // (b) Order already PAID via second payment -> late PAID webhook for cancelled first payment
    const { order: orderB, payment: paymentB1 } = await createOrderAndPayment(100000);
    const cancelB1 = await fetch(`${baseUrl}/api/v1/payments/${paymentB1.id}/cancel`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(cancelB1.status).toBe(HTTP_STATUS.HTTP_200_OK);

    const payB2Res = await fetch(`${baseUrl}/api/v1/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': `pay-${randomUUID()}`,
      },
      body: JSON.stringify({ orderId: orderB.id }),
    });
    expect(payB2Res.status).toBe(HTTP_STATUS.HTTP_201_CREATED);
    const paymentB2 = (await payB2Res.json()) as PaymentDTO;
    trackedOrderCodes.push(paymentB2.orderCode);

    const settleB2 = await postWebhook(
      buildSignedWebhook({
        data: {
          orderCode: paymentB2.orderCode,
          amount: 100000,
          paymentLinkId: paymentB2.paymentLinkId,
        },
      }),
    );
    expect(settleB2.status).toBe(HTTP_STATUS.HTTP_200_OK);

    const lateB1 = await postWebhook(
      buildSignedWebhook({
        data: {
          orderCode: paymentB1.orderCode,
          amount: 100000,
          paymentLinkId: paymentB1.paymentLinkId,
        },
      }),
    );
    expect(lateB1.status).toBe(HTTP_STATUS.HTTP_200_OK);
    const [pB1] = await db.select().from(payments).where(eq(payments.id, paymentB1.id));
    const [oB] = await db.select().from(orders).where(eq(orders.id, orderB.id));
    expect(pB1?.status).toBe('PAID');
    expect(oB?.status).toBe('PAID');
  });

  it('registers POST /api/v1/webhooks/payos in OpenAPI document', async () => {
    const res = await fetch(`${baseUrl}/openapi.json`);
    expect(res.status).toBe(HTTP_STATUS.HTTP_200_OK);
    const doc = (await res.json()) as {
      paths: Record<string, { post?: { security?: unknown[]; responses?: Record<string, unknown> } }>;
      components: { schemas: Record<string, unknown> };
    };
    const pathItem = doc.paths['/api/v1/webhooks/payos']?.post;
    expect(pathItem).toBeDefined();
    expect(pathItem?.security).toEqual([]);
    expect(pathItem?.responses?.['200']).toBeDefined();
    expect(pathItem?.responses?.['400']).toBeDefined();
    expect(pathItem?.responses?.['401']).toBeDefined();
    expect(doc.components.schemas.PayosWebhookPayload).toBeDefined();
    expect(doc.components.schemas.PayosWebhookResponse).toBeDefined();
  });
});
