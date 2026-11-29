import type { RequestHandler } from 'express';

import { webhooksService, type WebhooksService } from './webhooks.service.js';

export class WebhooksController {
  constructor(
    private readonly service: Pick<WebhooksService, 'handlePayosWebhook'> = webhooksService,
  ) {}

  handlePayosWebhook: RequestHandler = async (_req, _res, next) => {
    void this.service;
    next(new Error('Not implemented'));
  };
}

export const webhooksController = new WebhooksController();
