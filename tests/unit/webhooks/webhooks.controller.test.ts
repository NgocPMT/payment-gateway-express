import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import { WebhooksController } from '../../../src/modules/webhooks/webhooks.controller.js';
import {
  WEBHOOK_ERROR_CODES,
  WEBHOOK_ERROR_MESSAGES,
} from '../../../src/modules/webhooks/webhooks.constants.js';
import type { PayosWebhookPayload } from '../../../src/modules/webhooks/webhooks.schemas.js';
import type { WebhooksService } from '../../../src/modules/webhooks/webhooks.service.js';
import { HTTP_STATUS } from '../../../src/shared/constants/http-status.js';
import { createHttpError } from '../../../src/shared/errors/http-error.js';

function createWebhookPayloadFixture(): PayosWebhookPayload {
  return {
    code: '00',
    desc: 'success',
    success: true,
    data: {
      orderCode: 1732690000123,
      amount: 150000,
      description: 'Order #1001',
      accountNumber: '12345678',
      reference: 'TF230204212323',
      transactionDateTime: '2026-11-29 15:30:00',
      currency: 'VND',
      paymentLinkId: 'mock-pl-1',
      code: '00',
      desc: 'Thanh cong',
    },
    signature: 'valid-signature',
  };
}

function createMockResponse(body: PayosWebhookPayload): Response {
  const res = {
    locals: { validated: { body } },
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res as unknown as Response;
}

describe('WebhooksController', () => {
  it('delegates validated webhook payload to WebhooksService and responds 200', async () => {
    const payload = createWebhookPayloadFixture();
    const expected = { received: true, duplicate: false, ignored: false };
    const mockService = {
      handlePayosWebhook: vi.fn().mockResolvedValue(expected),
    };
    const controller = new WebhooksController(
      mockService as unknown as Pick<WebhooksService, 'handlePayosWebhook'>,
    );
    const res = createMockResponse(payload);
    const next = vi.fn() as unknown as NextFunction;

    await controller.handlePayosWebhook({} as Request, res, next);

    expect(mockService.handlePayosWebhook).toHaveBeenCalledWith(payload);
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.HTTP_200_OK);
    expect(res.json).toHaveBeenCalledWith(expected);
    expect(next).not.toHaveBeenCalled();
  });

  it('forwards service errors to next middleware', async () => {
    const payload = createWebhookPayloadFixture();
    const error = createHttpError(
      HTTP_STATUS.HTTP_401_UNAUTHORIZED,
      WEBHOOK_ERROR_MESSAGES.INVALID_SIGNATURE,
      WEBHOOK_ERROR_CODES.INVALID_WEBHOOK_SIGNATURE,
    );
    const mockService = {
      handlePayosWebhook: vi.fn().mockRejectedValue(error),
    };
    const controller = new WebhooksController(
      mockService as unknown as Pick<WebhooksService, 'handlePayosWebhook'>,
    );
    const res = createMockResponse(payload);
    const next = vi.fn() as unknown as NextFunction;

    await controller.handlePayosWebhook({} as Request, res, next);

    expect(next).toHaveBeenCalledWith(error);
    expect(res.status).not.toHaveBeenCalled();
  });
});
