import { Router } from 'express';

import { authenticate } from '../../middleware/auth.middleware.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.middleware.js';
import { validateBody } from '../../middleware/validate.js';
import { paymentsController } from './payments.controller.js';
import { createPaymentSchema } from './payments.schemas.js';

export const paymentsRouter = Router();

paymentsRouter.use(authenticate);

paymentsRouter.post(
  '/',
  validateBody(createPaymentSchema),
  requireIdempotencyKey('POST /api/v1/payments'),
  paymentsController.createPayment,
);
