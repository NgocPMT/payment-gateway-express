import type { RequestHandler } from 'express';

import { HTTP_STATUS } from '../../shared/constants/http-status.js';
import type { PayosWebhookPayload } from './webhooks.schemas.js';
import { webhooksService, type WebhooksService } from './webhooks.service.js';

export class WebhooksController {
  constructor(
    private readonly service: Pick<WebhooksService, 'handlePayosWebhook'> = webhooksService,
  ) {}

  handlePayosWebhook: RequestHandler = async (_req, res, next) => {
    try {
      const payload = res.locals.validated?.body as PayosWebhookPayload;
      const result = await this.service.handlePayosWebhook(payload);
      res.status(HTTP_STATUS.HTTP_200_OK).json(result);
    } catch (error) {
      next(error);
    }
  };
}

export const webhooksController = new WebhooksController();
