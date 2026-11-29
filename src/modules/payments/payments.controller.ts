import type { Request, RequestHandler } from 'express';

import { executeExternalIdempotent } from '../../middleware/idempotency.middleware.js';
import { HTTP_STATUS } from '../../shared/constants/http-status.js';
import { createHttpError } from '../../shared/errors/http-error.js';
import type {
  CancelPaymentRequest,
  CreatePaymentRequest,
  ListPaymentsQuery,
  PaymentIdParam,
} from './payments.schemas.js';
import { paymentsService, type PaymentsService } from './payments.service.js';

function requireAuthenticatedUserId(req: Request): string {
  if (!req.user) {
    throw createHttpError(HTTP_STATUS.HTTP_401_UNAUTHORIZED, 'Authentication required');
  }
  return req.user.id;
}

export class PaymentsController {
  constructor(private readonly service: PaymentsService = paymentsService) {}

  createPayment: RequestHandler = async (req, res, next) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const input = res.locals.validated?.body as CreatePaymentRequest;
      const result = await executeExternalIdempotent(
        res,
        HTTP_STATUS.HTTP_201_CREATED,
        () => this.service.preparePaymentCreation(userId, input),
        (prepared, tx) => this.service.commitPaymentCreation(prepared, tx),
        (prepared) => this.service.compensatePaymentCreation(prepared),
        (prepared) => this.service.releasePreparedOrderLock(prepared),
      );
      res.status(HTTP_STATUS.HTTP_201_CREATED).json(result);
    } catch (error) {
      next(error);
    }
  };

  listPayments: RequestHandler = async (req, res, next) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const query = res.locals.validated?.query as ListPaymentsQuery;
      const result = await this.service.listPayments(userId, query);
      res.status(HTTP_STATUS.HTTP_200_OK).json(result);
    } catch (error) {
      next(error);
    }
  };

  getPaymentById: RequestHandler = async (req, res, next) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const { id } = res.locals.validated?.params as PaymentIdParam;
      const result = await this.service.getPaymentById(userId, id);
      res.status(HTTP_STATUS.HTTP_200_OK).json(result);
    } catch (error) {
      next(error);
    }
  };

  syncPayment: RequestHandler = async (req, res, next) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const { id } = res.locals.validated?.params as PaymentIdParam;
      const result = await this.service.syncPayment(userId, id);
      res.status(HTTP_STATUS.HTTP_200_OK).json(result);
    } catch (error) {
      next(error);
    }
  };

  cancelPayment: RequestHandler = async (req, res, next) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const { id } = res.locals.validated?.params as PaymentIdParam;
      const input = (res.locals.validated?.body as CancelPaymentRequest | undefined) ?? {};
      const result = await this.service.cancelPayment(userId, id, input);
      res.status(HTTP_STATUS.HTTP_200_OK).json(result);
    } catch (error) {
      next(error);
    }
  };
}

export const paymentsController = new PaymentsController();
