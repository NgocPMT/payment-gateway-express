import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import * as idempotencyMiddleware from '../../../src/middleware/idempotency.middleware.js';
import { PaymentsController } from '../../../src/modules/payments/payments.controller.js';
import type {
  PaginatedPaymentsResponse,
  PaymentDTO,
} from '../../../src/modules/payments/payments.schemas.js';
import type {
  PaymentsService,
  PreparedPaymentCreation,
} from '../../../src/modules/payments/payments.service.js';
import { HTTP_STATUS } from '../../../src/shared/constants/http-status.js';
import { createHttpError } from '../../../src/shared/errors/http-error.js';

function createPaymentDtoFixture(overrides: Partial<PaymentDTO> = {}): PaymentDTO {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    orderId: '11111111-1111-4111-8111-111111111111',
    orderCode: 123456,
    paymentLinkId: 'payos-link-1',
    checkoutUrl: 'https://pay.payos.vn/web/123456',
    qrCode: '000201010212',
    amount: 50000,
    status: 'PENDING',
    expiresAt: '2026-11-29T12:00:00.000Z',
    paidAt: null,
    cancelledAt: null,
    createdAt: '2026-11-29T11:00:00.000Z',
    updatedAt: '2026-11-29T11:00:00.000Z',
    ...overrides,
  };
}

function createPreparedFixture(): PreparedPaymentCreation {
  return {
    userId: 'user-1',
    orderId: '11111111-1111-4111-8111-111111111111',
    orderCode: 123456,
    paymentLinkId: 'payos-link-1',
    checkoutUrl: 'https://pay.payos.vn/web/123456',
    qrCode: '000201010212',
    amount: 50000,
    expiresAt: new Date('2026-11-29T12:00:00.000Z'),
    lockKey: 'lock:order:1',
    lockToken: 'token-1',
  };
}

function createMockResponse(validated?: Record<string, unknown>): Response {
  const res = {
    locals: { validated },
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res as unknown as Response;
}

describe('PaymentsController', () => {
  it('createPayment prepares, commits, and returns 201 via executeExternalIdempotent', async () => {
    const payment = createPaymentDtoFixture();
    const prepared = createPreparedFixture();
    const preparePaymentCreation = vi.fn().mockResolvedValue(prepared);
    const commitPaymentCreation = vi.fn().mockResolvedValue(payment);
    const compensatePaymentCreation = vi.fn().mockResolvedValue(undefined);
    const releasePreparedOrderLock = vi.fn().mockResolvedValue(undefined);

    const spy = vi
      .spyOn(idempotencyMiddleware, 'executeExternalIdempotent')
      .mockImplementation(async (_res, _status, prepare, commit, _compensate, finalize) => {
        const prep = await prepare();
        const committed = await commit(prep, undefined as never);
        await finalize?.(prep);
        return committed;
      });

    const controller = new PaymentsController({
      preparePaymentCreation,
      commitPaymentCreation,
      compensatePaymentCreation,
      releasePreparedOrderLock,
    } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const res = createMockResponse({
      body: { orderId: payment.orderId, expiresInSeconds: 300 },
    });
    const next = vi.fn() as NextFunction;

    await controller.createPayment(req, res, next);

    expect(preparePaymentCreation).toHaveBeenCalledWith('user-1', {
      orderId: payment.orderId,
      expiresInSeconds: 300,
    });
    expect(commitPaymentCreation).toHaveBeenCalledWith(prepared, undefined);
    expect(releasePreparedOrderLock).toHaveBeenCalledWith(prepared);
    expect(spy.mock.calls[0]?.length).toBe(6);
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.HTTP_201_CREATED);
    expect(res.json).toHaveBeenCalledWith(payment);
    expect(next).not.toHaveBeenCalled();

    spy.mockRestore();
  });

  it('createPayment invokes compensatePaymentCreation when commit fails and forwards error', async () => {
    const prepared = createPreparedFixture();
    const commitError = createHttpError(HTTP_STATUS.HTTP_409_CONFLICT, 'Conflict');
    const preparePaymentCreation = vi.fn().mockResolvedValue(prepared);
    const commitPaymentCreation = vi.fn().mockRejectedValue(commitError);
    const compensatePaymentCreation = vi.fn().mockResolvedValue(undefined);

    const spy = vi
      .spyOn(idempotencyMiddleware, 'executeExternalIdempotent')
      .mockImplementation(async (_res, _status, prepare, commit, compensate) => {
        const prep = await prepare();
        try {
          return await commit(prep, undefined as never);
        } catch (error) {
          await compensate?.(prep, error);
          throw error;
        }
      });

    const controller = new PaymentsController({
      preparePaymentCreation,
      commitPaymentCreation,
      compensatePaymentCreation,
    } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const res = createMockResponse({ body: { orderId: prepared.orderId } });
    const next = vi.fn() as NextFunction;

    await controller.createPayment(req, res, next);

    expect(compensatePaymentCreation).toHaveBeenCalledWith(prepared);
    expect(next).toHaveBeenCalledWith(commitError);

    spy.mockRestore();
  });

  it('forwards 401 when req.user is missing across core endpoints', async () => {
    const controller = new PaymentsController({} as PaymentsService);
    const nextCreate = vi.fn() as NextFunction;
    await controller.createPayment(
      {} as Request,
      createMockResponse({ body: { orderId: '11111111-1111-4111-8111-111111111111' } }),
      nextCreate,
    );
    expect(nextCreate).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: HTTP_STATUS.HTTP_401_UNAUTHORIZED }),
    );

    const nextList = vi.fn() as NextFunction;
    await controller.listPayments(
      {} as Request,
      createMockResponse({ query: { page: 1, limit: 20 } }),
      nextList,
    );
    expect(nextList).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: HTTP_STATUS.HTTP_401_UNAUTHORIZED }),
    );

    const nextGet = vi.fn() as NextFunction;
    await controller.getPaymentById(
      {} as Request,
      createMockResponse({ params: { id: '22222222-2222-4222-8222-222222222222' } }),
      nextGet,
    );
    expect(nextGet).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: HTTP_STATUS.HTTP_401_UNAUTHORIZED }),
    );
  });

  it('forwards preparePaymentCreation errors to next without calling commit', async () => {
    const notFoundError = createHttpError(HTTP_STATUS.HTTP_404_NOT_FOUND, 'Order not found');
    const preparePaymentCreation = vi.fn().mockRejectedValue(notFoundError);
    const commitPaymentCreation = vi.fn();
    const compensatePaymentCreation = vi.fn();

    const spy = vi
      .spyOn(idempotencyMiddleware, 'executeExternalIdempotent')
      .mockImplementation(async (_res, _status, prepare) => {
        const prep = await prepare();
        return commitPaymentCreation(prep);
      });

    const controller = new PaymentsController({
      preparePaymentCreation,
      commitPaymentCreation,
      compensatePaymentCreation,
    } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const res = createMockResponse({
      body: { orderId: '11111111-1111-4111-8111-111111111111' },
    });
    const next = vi.fn() as NextFunction;

    await controller.createPayment(req, res, next);

    expect(commitPaymentCreation).not.toHaveBeenCalled();
    expect(compensatePaymentCreation).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(notFoundError);

    spy.mockRestore();
  });

  it('listPayments delegates validated query and returns 200', async () => {
    const paginated: PaginatedPaymentsResponse = {
      items: [createPaymentDtoFixture()],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
    };
    const listPayments = vi.fn().mockResolvedValue(paginated);
    const controller = new PaymentsController({ listPayments } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const query = { page: 1, limit: 20, status: 'PENDING' as const };
    const res = createMockResponse({ query });
    const next = vi.fn() as NextFunction;

    await controller.listPayments(req, res, next);

    expect(listPayments).toHaveBeenCalledWith('user-1', query);
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.HTTP_200_OK);
    expect(res.json).toHaveBeenCalledWith(paginated);
    expect(next).not.toHaveBeenCalled();
  });

  it('listPayments forwards service errors to next', async () => {
    const dbError = new Error('DB failure');
    const listPayments = vi.fn().mockRejectedValue(dbError);
    const controller = new PaymentsController({ listPayments } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const res = createMockResponse({ query: { page: 1, limit: 20 } });
    const next = vi.fn() as NextFunction;

    await controller.listPayments(req, res, next);

    expect(next).toHaveBeenCalledWith(dbError);
  });

  it('getPaymentById delegates validated param id and returns 200', async () => {
    const payment = createPaymentDtoFixture();
    const getPaymentById = vi.fn().mockResolvedValue(payment);
    const controller = new PaymentsController({ getPaymentById } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const res = createMockResponse({ params: { id: payment.id } });
    const next = vi.fn() as NextFunction;

    await controller.getPaymentById(req, res, next);

    expect(getPaymentById).toHaveBeenCalledWith('user-1', payment.id);
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.HTTP_200_OK);
    expect(res.json).toHaveBeenCalledWith(payment);
    expect(next).not.toHaveBeenCalled();
  });

  it('getPaymentById forwards service errors to next', async () => {
    const notFoundError = createHttpError(HTTP_STATUS.HTTP_404_NOT_FOUND, 'Payment not found');
    const getPaymentById = vi.fn().mockRejectedValue(notFoundError);
    const controller = new PaymentsController({ getPaymentById } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const res = createMockResponse({
      params: { id: '22222222-2222-4222-8222-222222222222' },
    });
    const next = vi.fn() as NextFunction;

    await controller.getPaymentById(req, res, next);

    expect(next).toHaveBeenCalledWith(notFoundError);
  });

  it('syncPayment delegates validated param id and returns 200', async () => {
    const payment = createPaymentDtoFixture({ status: 'PAID' });
    const syncPayment = vi.fn().mockResolvedValue(payment);
    const controller = new PaymentsController({ syncPayment } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const res = createMockResponse({ params: { id: payment.id } });
    const next = vi.fn() as NextFunction;

    await controller.syncPayment(req, res, next);

    expect(syncPayment).toHaveBeenCalledWith('user-1', payment.id);
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.HTTP_200_OK);
    expect(res.json).toHaveBeenCalledWith(payment);
    expect(next).not.toHaveBeenCalled();
  });

  it('syncPayment forwards 401 when req.user is missing and forwards service errors', async () => {
    const notFoundError = createHttpError(HTTP_STATUS.HTTP_404_NOT_FOUND, 'Payment not found');
    const syncPayment = vi.fn().mockRejectedValue(notFoundError);
    const controller = new PaymentsController({ syncPayment } as unknown as PaymentsService);

    const nextUnauth = vi.fn() as NextFunction;
    await controller.syncPayment(
      {} as Request,
      createMockResponse({ params: { id: '22222222-2222-4222-8222-222222222222' } }),
      nextUnauth,
    );
    expect(nextUnauth).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: HTTP_STATUS.HTTP_401_UNAUTHORIZED }),
    );

    const nextErr = vi.fn() as NextFunction;
    await controller.syncPayment(
      { user: { id: 'user-1' } } as Request,
      createMockResponse({ params: { id: '22222222-2222-4222-8222-222222222222' } }),
      nextErr,
    );
    expect(nextErr).toHaveBeenCalledWith(notFoundError);
  });

  it('cancelPayment delegates reason or defaults omitted body to {} and returns 200', async () => {
    const payment = createPaymentDtoFixture({ status: 'CANCELLED' });
    const cancelPayment = vi.fn().mockResolvedValue(payment);
    const controller = new PaymentsController({ cancelPayment } as unknown as PaymentsService);

    const req = { user: { id: 'user-1' } } as Request;
    const resWithBody = createMockResponse({
      params: { id: payment.id },
      body: { reason: 'Customer cancelled' },
    });
    const nextWithBody = vi.fn() as NextFunction;
    await controller.cancelPayment(req, resWithBody, nextWithBody);
    expect(cancelPayment).toHaveBeenCalledWith('user-1', payment.id, {
      reason: 'Customer cancelled',
    });
    expect(resWithBody.status).toHaveBeenCalledWith(HTTP_STATUS.HTTP_200_OK);
    expect(resWithBody.json).toHaveBeenCalledWith(payment);
    expect(nextWithBody).not.toHaveBeenCalled();

    const resNoBody = createMockResponse({ params: { id: payment.id } });
    const nextNoBody = vi.fn() as NextFunction;
    await controller.cancelPayment(req, resNoBody, nextNoBody);
    expect(cancelPayment).toHaveBeenCalledWith('user-1', payment.id, {});
    expect(resNoBody.status).toHaveBeenCalledWith(HTTP_STATUS.HTTP_200_OK);
    expect(nextNoBody).not.toHaveBeenCalled();
  });

  it('cancelPayment forwards 401 when req.user is missing and forwards service errors', async () => {
    const conflictError = createHttpError(HTTP_STATUS.HTTP_409_CONFLICT, 'Already paid');
    const cancelPayment = vi.fn().mockRejectedValue(conflictError);
    const controller = new PaymentsController({ cancelPayment } as unknown as PaymentsService);

    const nextUnauth = vi.fn() as NextFunction;
    await controller.cancelPayment(
      {} as Request,
      createMockResponse({ params: { id: '22222222-2222-4222-8222-222222222222' } }),
      nextUnauth,
    );
    expect(nextUnauth).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: HTTP_STATUS.HTTP_401_UNAUTHORIZED }),
    );

    const nextErr = vi.fn() as NextFunction;
    await controller.cancelPayment(
      { user: { id: 'user-1' } } as Request,
      createMockResponse({ params: { id: '22222222-2222-4222-8222-222222222222' }, body: {} }),
      nextErr,
    );
    expect(nextErr).toHaveBeenCalledWith(conflictError);
  });
});
