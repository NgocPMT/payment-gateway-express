import type { WebhookData } from '@payos/node';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, inArray } from 'drizzle-orm';
import fc from 'fast-check';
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

interface TrackedPayment {
  id: string;
  orderCode: number;
  paymentLinkId: string;
  status: 'PENDING' | 'CANCELLED' | 'EXPIRED' | 'PAID';
  paidAt: string | null;
}

interface LiveOrderModel {
  orderId: string;
  amount: number;
  orderPaid: boolean;
  payments: TrackedPayment[];
  deliveredPaidRefs: Array<{ orderCode: number; paymentLinkId: string; reference: string }>;
}

interface LiveSystem {
  baseUrl: string;
  token: string;
  trackedOrderCodes: number[];
}

async function assertDbInvariants(model: LiveOrderModel): Promise<void> {
  const [dbOrder] = await db
    .select()
    .from(orders)
    .where(eq(orders.id, model.orderId));
  const dbPayments = await db
    .select()
    .from(payments)
    .where(eq(payments.orderId, model.orderId));

  const pendingPayments = dbPayments.filter((p) => p.status === 'PENDING');
  expect(pendingPayments.length).toBeLessThanOrEqual(1);

  if (model.orderPaid) {
    expect(dbOrder?.status).toBe('PAID');
  }

  for (const tracked of model.payments) {
    const row = dbPayments.find((p) => p.id === tracked.id);
    expect(row).toBeDefined();
    if (tracked.paidAt !== null) {
      expect(row?.status).toBe('PAID');
      expect(row?.paidAt?.toISOString()).toBe(tracked.paidAt);
    }
  }
}

class CreatePaymentCmd implements fc.AsyncCommand<LiveOrderModel, LiveSystem> {
  check(): boolean {
    return true;
  }

  async run(model: LiveOrderModel, real: LiveSystem): Promise<void> {
    const res = await fetch(`${real.baseUrl}/api/v1/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${real.token}`,
        'content-type': 'application/json',
        'idempotency-key': `fuzz-pay-${randomUUID()}`,
      },
      body: JSON.stringify({ orderId: model.orderId }),
    });

    const hasPending = model.payments.some((p) => p.status === 'PENDING');
    if (!model.orderPaid && !hasPending) {
      expect(res.status).toBe(HTTP_STATUS.HTTP_201_CREATED);
      const created = (await res.json()) as PaymentDTO;
      real.trackedOrderCodes.push(created.orderCode);
      model.payments.push({
        id: created.id,
        orderCode: created.orderCode,
        paymentLinkId: created.paymentLinkId,
        status: 'PENDING',
        paidAt: null,
      });
    } else {
      expect(res.status).toBe(HTTP_STATUS.HTTP_409_CONFLICT);
    }

    await assertDbInvariants(model);
  }

  toString(): string {
    return 'CreatePayment';
  }
}

class CancelPaymentCmd implements fc.AsyncCommand<LiveOrderModel, LiveSystem> {
  check(model: Readonly<LiveOrderModel>): boolean {
    return model.payments.length > 0;
  }

  async run(model: LiveOrderModel, real: LiveSystem): Promise<void> {
    const target = model.payments[model.payments.length - 1]!;
    const res = await fetch(`${real.baseUrl}/api/v1/payments/${target.id}/cancel`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${real.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'Fuzz cancel' }),
    });

    if (target.status === 'PENDING') {
      expect(res.status).toBe(HTTP_STATUS.HTTP_200_OK);
      target.status = 'CANCELLED';
    } else {
      expect(res.status).toBe(HTTP_STATUS.HTTP_409_CONFLICT);
    }

    await assertDbInvariants(model);
  }

  toString(): string {
    return 'CancelPayment';
  }
}

class SyncPaymentCmd implements fc.AsyncCommand<LiveOrderModel, LiveSystem> {
  constructor(private readonly mockOutcome: 'KEEP' | 'PAID' | 'EXPIRED') {}

  check(model: Readonly<LiveOrderModel>): boolean {
    return model.payments.length > 0;
  }

  async run(model: LiveOrderModel, real: LiveSystem): Promise<void> {
    const target = model.payments[model.payments.length - 1]!;

    if (this.mockOutcome !== 'KEEP' && target.status === 'PENDING') {
      const redis = await requireRedis();
      const redisKey = `mock:payos:payment:${target.orderCode}`;
      const raw = await redis.get(redisKey);
      if (raw !== null) {
        const stored = JSON.parse(raw) as MockStoredPayment;
        const patched: MockStoredPayment =
          this.mockOutcome === 'PAID'
            ? { ...stored, status: 'PAID' }
            : { ...stored, expiredAt: Math.floor(Date.now() / 1000) - 10 };
        await redis.set(redisKey, JSON.stringify(patched));
      }
    }

    const res = await fetch(`${real.baseUrl}/api/v1/payments/${target.id}/sync`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${real.token}` },
    });
    expect(res.status).toBe(HTTP_STATUS.HTTP_200_OK);
    const synced = (await res.json()) as PaymentDTO;

    target.status = synced.status;
    if (synced.status === 'PAID') {
      if (target.paidAt === null) {
        target.paidAt = synced.paidAt;
      }
      model.orderPaid = true;
    }

    await assertDbInvariants(model);
  }

  toString(): string {
    return `SyncPayment(${this.mockOutcome})`;
  }
}

class DeliverWebhookCmd implements fc.AsyncCommand<LiveOrderModel, LiveSystem> {
  constructor(private readonly kind: 'PAID' | 'NON_PAID' | 'DUPLICATE') {}

  check(model: Readonly<LiveOrderModel>): boolean {
    return model.payments.length > 0;
  }

  async run(model: LiveOrderModel, real: LiveSystem): Promise<void> {
    const target = model.payments[model.payments.length - 1]!;
    const existingRef = model.deliveredPaidRefs.find(
      (r) => r.orderCode === target.orderCode,
    );
    const isDuplicate = this.kind === 'DUPLICATE' && existingRef !== undefined;

    const reference = isDuplicate
      ? existingRef.reference
      : `REF-FUZZ-${randomUUID().slice(0, 10)}`;
    const code = this.kind === 'NON_PAID' ? '01' : WEBHOOK_CONFIG.PAYOS_SUCCESS_CODE;
    const success = this.kind !== 'NON_PAID';

    const data: PayosWebhookPayload['data'] = {
      orderCode: target.orderCode,
      amount: model.amount,
      description: 'Fuzz payment',
      accountNumber: '12345678',
      reference,
      transactionDateTime: '2026-11-30 09:25:00',
      currency: 'VND',
      paymentLinkId: target.paymentLinkId,
      code,
      desc: success ? 'success' : 'failed',
    };

    const payload: PayosWebhookPayload = {
      code,
      desc: success ? 'success' : 'failed',
      success,
      data,
      signature: signPayosWebhookData(data as WebhookData, env.PAYOS_CHECKSUM_KEY),
    };

    const res = await fetch(`${real.baseUrl}/api/v1/webhooks/payos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(HTTP_STATUS.HTTP_200_OK);
    const body = (await res.json()) as PayosWebhookResponse;
    expect(body.received).toBe(true);
    expect(body.duplicate).toBe(isDuplicate);

    if (success && !isDuplicate) {
      model.deliveredPaidRefs.push({
        orderCode: target.orderCode,
        paymentLinkId: target.paymentLinkId,
        reference,
      });
      const wasAlreadyPaid = target.status === 'PAID';
      target.status = 'PAID';
      model.orderPaid = true;

      if (!wasAlreadyPaid) {
        const [dbPayment] = await db
          .select()
          .from(payments)
          .where(eq(payments.id, target.id));
        expect(dbPayment?.paidAt).not.toBeNull();
        target.paidAt = dbPayment?.paidAt?.toISOString() ?? null;
      }
    }

    await assertDbInvariants(model);
  }

  toString(): string {
    return `DeliverWebhook(${this.kind})`;
  }
}

describe('Payment & Webhook Fuzz / State-Machine Integration', () => {
  let server: Server;
  let baseUrl: string;
  let userId: string;
  let token: string;
  const trackedOrderCodes: number[] = [];

  beforeAll(async () => {
    expect(env.PAYOS_MOCK_MODE).toBe(true);

    const nonce = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const registered = await authService.register({
      email: `fuzz_it_${nonce}@example.com`,
      username: `fuzz_it_${nonce}`,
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

  it('fuzzes POST /api/v1/payments with arbitrary JSON and never returns 500', async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), async (body) => {
        const res = await fetch(`${baseUrl}/api/v1/payments`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'idempotency-key': `fuzz-http-${randomUUID()}`,
          },
          body: JSON.stringify(body),
        });

        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }),
      { numRuns: 25 },
    );
  });

  it('fuzzes POST /api/v1/webhooks/payos with arbitrary JSON and never returns 500', async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), async (body) => {
        const res = await fetch(`${baseUrl}/api/v1/webhooks/payos`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }),
      { numRuns: 25 },
    );
  });

  it(
    'preserves payment and order invariants across random live command sequences',
    async () => {
      const commandArb = fc.commands(
        [
          fc.constant(new CreatePaymentCmd()),
          fc.constant(new CancelPaymentCmd()),
          fc.constantFrom('KEEP' as const, 'PAID' as const, 'EXPIRED' as const).map(
            (outcome) => new SyncPaymentCmd(outcome),
          ),
          fc.constantFrom('PAID' as const, 'NON_PAID' as const, 'DUPLICATE' as const).map(
            (kind) => new DeliverWebhookCmd(kind),
          ),
        ],
        { maxCommands: 6 },
      );

      await fc.assert(
        fc.asyncProperty(commandArb, async (cmds) => {
          const amount = 200000;
          const orderRes = await fetch(`${baseUrl}/api/v1/orders`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              'idempotency-key': `fuzz-order-${randomUUID()}`,
            },
            body: JSON.stringify({ amount, description: 'Fuzz state-machine order' }),
          });
          expect(orderRes.status).toBe(HTTP_STATUS.HTTP_201_CREATED);
          const order = (await orderRes.json()) as OrderDTO;

          const model: LiveOrderModel = {
            orderId: order.id,
            amount,
            orderPaid: false,
            payments: [],
            deliveredPaidRefs: [],
          };

          await fc.asyncModelRun(
            () => ({ model, real: { baseUrl, token, trackedOrderCodes } }),
            cmds,
          );
        }),
        { numRuns: 15 },
      );
    },
    30_000,
  );
});
