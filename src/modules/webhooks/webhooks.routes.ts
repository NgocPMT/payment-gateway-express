import { Router } from 'express';

import { validateBody } from '../../middleware/validate.js';
import { webhooksController } from './webhooks.controller.js';
import { payosWebhookSchema } from './webhooks.schemas.js';

export const webhooksRouter = Router();

webhooksRouter.post(
  '/payos',
  validateBody(payosWebhookSchema),
  webhooksController.handlePayosWebhook,
);
