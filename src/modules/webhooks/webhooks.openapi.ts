import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { HTTP_STATUS } from '../../shared/constants/http-status.js';
import {
  payosWebhookDataSchema,
  payosWebhookResponseSchema,
  payosWebhookSchema,
} from './webhooks.schemas.js';

export function registerWebhooksOpenApi(registry: OpenAPIRegistry): void {
  registry.register('PayosWebhookData', payosWebhookDataSchema);
  const registeredWebhookPayload = registry.register(
    'PayosWebhookPayload',
    payosWebhookSchema,
  );
  const registeredWebhookResponse = registry.register(
    'PayosWebhookResponse',
    payosWebhookResponseSchema,
  );

  registry.registerPath({
    method: 'post',
    path: '/api/v1/webhooks/payos',
    tags: ['Webhooks'],
    summary: 'Process PayOS payment webhook',
    security: [],
    request: {
      body: {
        content: {
          'application/json': {
            schema: registeredWebhookPayload,
          },
        },
      },
    },
    responses: {
      [HTTP_STATUS.HTTP_200_OK]: {
        description: 'Webhook acknowledged',
        content: {
          'application/json': {
            schema: registeredWebhookResponse,
          },
        },
      },
      [HTTP_STATUS.HTTP_400_BAD_REQUEST]: {
        description: 'Malformed payload or webhook amount mismatch',
      },
      [HTTP_STATUS.HTTP_401_UNAUTHORIZED]: {
        description: 'Invalid PayOS HMAC webhook signature',
      },
    },
  });
}
