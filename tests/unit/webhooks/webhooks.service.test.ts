import type { WebhookData } from '@payos/node';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PayosGatewayClient } from '../../../src/config/payos.js';
import type { OrderRecord } from '../../../src/models/order.model.js';
import type { PaymentRecord } from '../../../src/models/payment.model.js';
import type { WebhookEventRecord } from '../../../src/models/webhook-event.model.js';
import type { OrdersService } from '../../../src/modules/orders/orders.service.js';
import type { PaymentsService } from '../../../src/modules/payments/payments.service.js';
import {
  WEBHOOK_CONFIG,
  WEBHOOK_ERROR_CODES,
  WEBHOOK_ERROR_MESSAGES,
} from '../../../src/modules/webhooks/webhooks.constants.js';
import type {
  WebhookDbExecutor,
  WebhooksRepository,
} from '../../../src/modules/webhooks/webhooks.repository.js';
import type { PayosWebhookPayload } from '../../../src/modules/webhooks/webhooks.schemas.js';
import {
  WebhooksService,
  type WebhookDatabase,
} from '../../../src/modules/webhooks/webhooks.service.js';
import { HTTP_STATUS } from '../../../src/shared/constants/http-status.js';
import { isHttpError } from '../../../src/shared/errors/http-error.js';

const USER_ID = '018f6e72-23b0-7e28-9f20-b42e77b4a1a3';
const ORDER_ID = '018f6e72-5555-7e28-9f20-b42e77b4a1b4';
const PAYMENT_ID = '018f6e72-7777-7e28-9f20-b42e77b4a1c6';
const ORDER_CODE = 1732690000123;

function buildOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  const now = new Date('2026-11-29T00:00:00.000Z');
  return {
    id: ORDER_ID,
    userId: USER_ID,
    amount: 150000,
    description: 'Order #1001',
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function buildPayment(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  const now = new Date('2026-11-29T00:00:00.000Z');
  return {
    id: PAYMENT_ID,
    orderId: ORDER_ID,
    orderCode: ORDER_CODE,
    paymentLinkId: 'mock-pl-1',
    checkoutUrl: 'https://pay.payos.vn/web/mock-pl-1',
    qrCode: '000201010212',
    amount: 150000,
    status: 'PENDING',
    expiresAt: new Date(Date.now() + 900_000),
    paidAt: null,
    cancelledAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function buildWebhookPayload(
  overrides: Partial<PayosWebhookPayload> = {},
  dataOverrides: Partial<PayosWebhookPayload['data']> = {},
): PayosWebhookPayload {
  return {
    code: '00',
    desc: 'success',
    success: true,
    data: {
      orderCode: ORDER_CODE,
      amount: 150000,
      description: 'Order #1001',
      accountNumber: '12345678',
      reference: 'TF230204212323',
      transactionDateTime: '2026-11-29 15:30:00',
      currency: 'VND',
      paymentLinkId: 'mock-pl-1',
      code: '00',
      desc: 'Thanh cong',
      counterAccountBankId: '',
      counterAccountBankName: '',
      counterAccountName: '',
      counterAccountNumber: '',
      virtualAccountName: '',
      virtualAccountNumber: '',
      ...dataOverrides,
    },
    signature: 'valid-signature',
    ...overrides,
  };
}

function buildWebhookEvent(
  overrides: Partial<WebhookEventRecord> = {},
): WebhookEventRecord {
  return {
    id: '018f6e72-8888-7e28-9f20-b42e77b4a1d7',
    orderCode: ORDER_CODE,
    reference: 'TF230204212323',
    code: '00',
    amount: 150000,
    payload: buildWebhookPayload() as unknown as Record<string, unknown>,
    processedAt: new Date('2026-11-29T08:30:00.000Z'),
    ...overrides,
  };
}

describe('WebhooksService', () => {
  let mockTx: WebhookDbExecutor;
  let mockDatabase: { transaction: ReturnType<typeof vi.fn> };
  let mockRepository: { insertIfNew: ReturnType<typeof vi.fn> };
  let mockPayments: {
    findByOrderCode: ReturnType<typeof vi.fn>;
    lockByOrderCode: ReturnType<typeof vi.fn>;
    markPaidFromWebhook: ReturnType<typeof vi.fn>;
  };
  let mockOrders: {
    lockOrderById: ReturnType<typeof vi.fn>;
    markOrderPaidIfPending: ReturnType<typeof vi.fn>;
  };
  let mockPayosClient: {
    verifyPaymentWebhookData: ReturnType<typeof vi.fn>;
  };
  let service: WebhooksService;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockTx = {} as WebhookDbExecutor;
    mockDatabase = {
      transaction: vi.fn(async (callback: (tx: WebhookDbExecutor) => Promise<unknown>) =>
        callback(mockTx),
      ),
    };
    mockRepository = {
      insertIfNew: vi.fn(),
    };
    mockPayments = {
      findByOrderCode: vi.fn(),
      lockByOrderCode: vi.fn(),
      markPaidFromWebhook: vi.fn(),
    };
    mockOrders = {
      lockOrderById: vi.fn(),
      markOrderPaidIfPending: vi.fn(),
    };
    mockPayosClient = {
      verifyPaymentWebhookData: vi.fn(async (body: PayosWebhookPayload) => {
        return body.data as unknown as WebhookData;
      }),
    };

    service = new WebhooksService(
      mockRepository as unknown as Pick<WebhooksRepository, 'insertIfNew'>,
      mockPayments as unknown as Pick<
        PaymentsService,
        'findByOrderCode' | 'lockByOrderCode' | 'markPaidFromWebhook'
      >,
      mockOrders as unknown as Pick<
        OrdersService,
        'lockOrderById' | 'markOrderPaidIfPending'
      >,
      () => mockPayosClient as unknown as PayosGatewayClient,
      mockDatabase as unknown as WebhookDatabase,
    );
  });

  it('throws 401 INVALID_WEBHOOK_SIGNATURE without opening DB transaction on invalid signature', async () => {
    mockPayosClient.verifyPaymentWebhookData.mockRejectedValue(
      new Error('Invalid PayOS webhook signature'),
    );

    const payload = buildWebhookPayload({ signature: 'tampered-signature' });

    await expect(service.handlePayosWebhook(payload)).rejects.toSatisfy((error: unknown) => {
      return (
        isHttpError(error) &&
        error.statusCode === HTTP_STATUS.HTTP_401_UNAUTHORIZED &&
        error.code === WEBHOOK_ERROR_CODES.INVALID_WEBHOOK_SIGNATURE &&
        error.message === WEBHOOK_ERROR_MESSAGES.INVALID_SIGNATURE
      );
    });

    expect(mockDatabase.transaction).not.toHaveBeenCalled();
    expect(mockRepository.insertIfNew).not.toHaveBeenCalled();
  });

  it('returns duplicate: true and stops before payment lookup when (orderCode, reference) already exists', async () => {
    mockRepository.insertIfNew.mockResolvedValue(null);

    const payload = buildWebhookPayload();
    const result = await service.handlePayosWebhook(payload);

    expect(result).toEqual({
      received: true,
      duplicate: true,
      ignored: false,
    });
    expect(mockRepository.insertIfNew).toHaveBeenCalledWith(
      {
        orderCode: payload.data.orderCode,
        reference: payload.data.reference,
        code: payload.data.code,
        amount: payload.data.amount,
        payload,
      },
      mockTx,
    );
    expect(mockPayments.findByOrderCode).not.toHaveBeenCalled();
    expect(mockOrders.lockOrderById).not.toHaveBeenCalled();
  });

  it('rolls back webhook_events and returns ignored: true without warning for PayOS test ping (orderCode 123)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const payload = buildWebhookPayload(
      {},
      { orderCode: WEBHOOK_CONFIG.PAYOS_TEST_PING_ORDER_CODE },
    );
    mockRepository.insertIfNew.mockResolvedValue(
      buildWebhookEvent({ orderCode: WEBHOOK_CONFIG.PAYOS_TEST_PING_ORDER_CODE }),
    );
    mockPayments.findByOrderCode.mockResolvedValue(null);

    // Simulate real DB rollback: inner tx throws sentinel, outer transaction rejects, service catches & returns ignored: true
    const result = await service.handlePayosWebhook(payload);

    expect(result).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
    });
    expect(mockDatabase.transaction).toHaveBeenCalledTimes(1);
    await expect(mockDatabase.transaction.mock.results[0]?.value).rejects.toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(mockOrders.lockOrderById).not.toHaveBeenCalled();
  });

  it('rolls back webhook_events, logs warning, and returns ignored: true for unknown non-ping orderCode', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const payload = buildWebhookPayload({}, { orderCode: 999888777 });
    mockRepository.insertIfNew.mockResolvedValue(
      buildWebhookEvent({ orderCode: 999888777 }),
    );
    mockPayments.findByOrderCode.mockResolvedValue(null);

    const result = await service.handlePayosWebhook(payload);

    expect(result).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
    });
    await expect(mockDatabase.transaction.mock.results[0]?.value).rejects.toThrow();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(mockOrders.lockOrderById).not.toHaveBeenCalled();
  });

  it('locks order before locking payment and persists non-success webhook (success: false, amount: 0) without mutating state', async () => {
    const callOrder: string[] = [];
    const payment = buildPayment({ amount: 150000, status: 'PENDING' });
    const order = buildOrder({ amount: 150000, status: 'PENDING' });

    mockRepository.insertIfNew.mockResolvedValue(buildWebhookEvent({ amount: 0, code: '00' }));
    mockPayments.findByOrderCode.mockResolvedValue(payment);
    mockOrders.lockOrderById.mockImplementation(async () => {
      callOrder.push('orders');
      return order;
    });
    mockPayments.lockByOrderCode.mockImplementation(async () => {
      callOrder.push('payments');
      return payment;
    });

    const payload = buildWebhookPayload({ success: false }, { amount: 0 });
    const result = await service.handlePayosWebhook(payload);

    expect(result).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });
    expect(callOrder).toEqual(['orders', 'payments']);
    expect(mockOrders.lockOrderById).toHaveBeenCalledWith(ORDER_ID, mockTx);
    expect(mockPayments.lockByOrderCode).toHaveBeenCalledWith(ORDER_CODE, mockTx);
    expect(mockPayments.markPaidFromWebhook).not.toHaveBeenCalled();
    expect(mockOrders.markOrderPaidIfPending).not.toHaveBeenCalled();
  });

  it('persists non-success webhook when success is true but data.code is not 00 without mutating state', async () => {
    const payment = buildPayment({ amount: 150000, status: 'PENDING' });
    const order = buildOrder({ amount: 150000, status: 'PENDING' });

    mockRepository.insertIfNew.mockResolvedValue(buildWebhookEvent({ code: '01' }));
    mockPayments.findByOrderCode.mockResolvedValue(payment);
    mockOrders.lockOrderById.mockResolvedValue(order);
    mockPayments.lockByOrderCode.mockResolvedValue(payment);

    const payload = buildWebhookPayload({ success: true }, { code: '01', amount: 150000 });
    const result = await service.handlePayosWebhook(payload);

    expect(result).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });
    expect(mockPayments.markPaidFromWebhook).not.toHaveBeenCalled();
    expect(mockOrders.markOrderPaidIfPending).not.toHaveBeenCalled();
  });

  it('throws 400 WEBHOOK_AMOUNT_MISMATCH when PAID webhook amount differs from locked payment amount', async () => {
    const payment = buildPayment({ amount: 150000, status: 'PENDING' });
    const order = buildOrder({ amount: 150000, status: 'PENDING' });

    mockRepository.insertIfNew.mockResolvedValue(buildWebhookEvent({ amount: 99000 }));
    mockPayments.findByOrderCode.mockResolvedValue(payment);
    mockOrders.lockOrderById.mockResolvedValue(order);
    mockPayments.lockByOrderCode.mockResolvedValue(payment);

    const payload = buildWebhookPayload({}, { amount: 99000 });

    await expect(service.handlePayosWebhook(payload)).rejects.toSatisfy((error: unknown) => {
      return (
        isHttpError(error) &&
        error.statusCode === HTTP_STATUS.HTTP_400_BAD_REQUEST &&
        error.code === WEBHOOK_ERROR_CODES.WEBHOOK_AMOUNT_MISMATCH &&
        error.message === WEBHOOK_ERROR_MESSAGES.AMOUNT_MISMATCH
      );
    });

    expect(mockPayments.markPaidFromWebhook).not.toHaveBeenCalled();
    expect(mockOrders.markOrderPaidIfPending).not.toHaveBeenCalled();
  });

  it('returns ignored: true and preserves paidAt when payment is already PAID', async () => {
    const existingPaidAt = new Date('2026-11-29T07:00:00.000Z');
    const payment = buildPayment({
      amount: 150000,
      status: 'PAID',
      paidAt: existingPaidAt,
    });
    const order = buildOrder({ amount: 150000, status: 'PAID' });

    mockRepository.insertIfNew.mockResolvedValue(buildWebhookEvent());
    mockPayments.findByOrderCode.mockResolvedValue(payment);
    mockOrders.lockOrderById.mockResolvedValue(order);
    mockPayments.lockByOrderCode.mockResolvedValue(payment);

    const result = await service.handlePayosWebhook(buildWebhookPayload());

    expect(result).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
    });
    expect(mockPayments.markPaidFromWebhook).not.toHaveBeenCalled();
    expect(mockOrders.markOrderPaidIfPending).not.toHaveBeenCalled();
  });

  it('transitions PENDING payment and PENDING order to PAID on valid PAID webhook', async () => {
    const payment = buildPayment({ amount: 150000, status: 'PENDING' });
    const order = buildOrder({ amount: 150000, status: 'PENDING' });

    mockRepository.insertIfNew.mockResolvedValue(buildWebhookEvent());
    mockPayments.findByOrderCode.mockResolvedValue(payment);
    mockOrders.lockOrderById.mockResolvedValue(order);
    mockPayments.lockByOrderCode.mockResolvedValue(payment);
    mockPayments.markPaidFromWebhook.mockResolvedValue(
      buildPayment({ status: 'PAID', paidAt: new Date() }),
    );
    mockOrders.markOrderPaidIfPending.mockResolvedValue(buildOrder({ status: 'PAID' }));

    const result = await service.handlePayosWebhook(buildWebhookPayload());

    expect(result).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });
    expect(mockPayments.markPaidFromWebhook).toHaveBeenCalledWith(
      PAYMENT_ID,
      expect.any(Date),
      mockTx,
    );
    expect(mockOrders.markOrderPaidIfPending).toHaveBeenCalledWith(ORDER_ID, mockTx);
  });

  it.each(['CANCELLED', 'EXPIRED'] as const)(
    'recovers %s payment to PAID on late PAID webhook and logs warning',
    async (lateStatus) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const payment = buildPayment({ amount: 150000, status: lateStatus });
      const order = buildOrder({ amount: 150000, status: 'PENDING' });

      mockRepository.insertIfNew.mockResolvedValue(buildWebhookEvent());
      mockPayments.findByOrderCode.mockResolvedValue(payment);
      mockOrders.lockOrderById.mockResolvedValue(order);
      mockPayments.lockByOrderCode.mockResolvedValue(payment);
      mockPayments.markPaidFromWebhook.mockResolvedValue(
        buildPayment({ status: 'PAID', paidAt: new Date() }),
      );
      mockOrders.markOrderPaidIfPending.mockResolvedValue(buildOrder({ status: 'PAID' }));

      const result = await service.handlePayosWebhook(buildWebhookPayload());

      expect(result).toEqual({
        received: true,
        duplicate: false,
        ignored: false,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(mockPayments.markPaidFromWebhook).toHaveBeenCalledWith(
        PAYMENT_ID,
        expect.any(Date),
        mockTx,
      );
      expect(mockOrders.markOrderPaidIfPending).toHaveBeenCalledWith(ORDER_ID, mockTx);
    },
  );

  it('logs warning when order was already PAID via another payment and keeps both PAID', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const payment = buildPayment({ amount: 150000, status: 'CANCELLED' });
    const order = buildOrder({ amount: 150000, status: 'PAID' });

    mockRepository.insertIfNew.mockResolvedValue(buildWebhookEvent());
    mockPayments.findByOrderCode.mockResolvedValue(payment);
    mockOrders.lockOrderById.mockResolvedValue(order);
    mockPayments.lockByOrderCode.mockResolvedValue(payment);
    mockPayments.markPaidFromWebhook.mockResolvedValue(
      buildPayment({ status: 'PAID', paidAt: new Date() }),
    );
    mockOrders.markOrderPaidIfPending.mockResolvedValue(null);

    const result = await service.handlePayosWebhook(buildWebhookPayload());

    expect(result).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(mockPayments.markPaidFromWebhook).toHaveBeenCalledTimes(1);
    expect(mockOrders.markOrderPaidIfPending).toHaveBeenCalledWith(ORDER_ID, mockTx);
  });
});
