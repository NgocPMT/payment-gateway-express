import { Router } from 'express';

import { authenticate } from '../../middleware/auth.middleware.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.middleware.js';
import { validateBody, validateParams, validateQuery } from '../../middleware/validate.js';
import { paymentsController } from './payments.controller.js';
import {
  cancelPaymentSchema,
  createPaymentSchema,
  listPaymentsQuerySchema,
  paymentIdParamSchema,
} from './payments.schemas.js';

export const paymentsRouter = Router();

paymentsRouter.use(authenticate);

paymentsRouter.post(
  '/',
  validateBody(createPaymentSchema),
  requireIdempotencyKey('POST /api/v1/payments'),
  paymentsController.createPayment,
);
paymentsRouter.get('/', validateQuery(listPaymentsQuerySchema), paymentsController.listPayments);
paymentsRouter.get('/:id', validateParams(paymentIdParamSchema), paymentsController.getPaymentById);
paymentsRouter.patch(
  '/:id/sync',
  validateParams(paymentIdParamSchema),
  paymentsController.syncPayment,
);
paymentsRouter.patch(
  '/:id/cancel',
  validateParams(paymentIdParamSchema),
  validateBody(cancelPaymentSchema),
  paymentsController.cancelPayment,
);
