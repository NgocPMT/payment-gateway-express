import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

import { IDEMPOTENCY_KEY_MAX_LENGTH } from '../../middleware/idempotency.middleware.js';
import { HTTP_STATUS } from '../../shared/constants/http-status.js';
import {
  cancelPaymentSchema,
  createPaymentSchema,
  listPaymentsQuerySchema,
  paginatedPaymentsResponseSchema,
  paymentDtoSchema,
  paymentIdParamSchema,
} from './payments.schemas.js';

const idempotencyHeaderSchema = z.object({
  'Idempotency-Key': z.string().min(1).max(IDEMPOTENCY_KEY_MAX_LENGTH).openapi({
    description: 'Unique key to guarantee idempotent payment creation across retries',
    example: '018f6e72-5555-7e28-9f20-b42e77b4a1b4',
  }),
});

export function registerPaymentsOpenApi(registry: OpenAPIRegistry): void {
  const registeredCreatePaymentRequest = registry.register(
    'CreatePaymentRequest',
    createPaymentSchema,
  );
  const registeredCancelPaymentRequest = registry.register(
    'CancelPaymentRequest',
    cancelPaymentSchema,
  );
  const registeredPaymentDto = registry.register('PaymentDTO', paymentDtoSchema);
  const registeredPaginatedPaymentsResponse = registry.register(
    'PaginatedPaymentsResponse',
    paginatedPaymentsResponseSchema,
  );

  registry.registerPath({
    method: 'post',
    path: '/api/v1/payments',
    tags: ['Payments'],
    summary: 'Create a PayOS payment link for an order',
    security: [{ bearerAuth: [] }],
    request: {
      headers: idempotencyHeaderSchema,
      body: {
        required: true,
        content: {
          'application/json': {
            schema: registeredCreatePaymentRequest,
          },
        },
      },
    },
    responses: {
      [HTTP_STATUS.HTTP_201_CREATED]: {
        description: 'Payment link created successfully',
        content: {
          'application/json': {
            schema: registeredPaymentDto,
          },
        },
      },
      [HTTP_STATUS.HTTP_400_BAD_REQUEST]: {
        description: 'Invalid payment payload or missing Idempotency-Key header',
      },
      [HTTP_STATUS.HTTP_401_UNAUTHORIZED]: {
        description: 'Authentication required',
      },
      [HTTP_STATUS.HTTP_404_NOT_FOUND]: {
        description: 'Order not found',
      },
      [HTTP_STATUS.HTTP_409_CONFLICT]: {
        description:
          'Order is not pending, already has an active pending payment, or request is in progress',
      },
      [HTTP_STATUS.HTTP_422_UNPROCESSABLE_ENTITY]: {
        description: 'Idempotency-Key reused with a different request payload',
      },
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/payments',
    tags: ['Payments'],
    summary: 'List authenticated user payments',
    security: [{ bearerAuth: [] }],
    request: {
      query: listPaymentsQuerySchema,
    },
    responses: {
      [HTTP_STATUS.HTTP_200_OK]: {
        description: 'Paginated list of user payments',
        content: {
          'application/json': {
            schema: registeredPaginatedPaymentsResponse,
          },
        },
      },
      [HTTP_STATUS.HTTP_400_BAD_REQUEST]: {
        description: 'Invalid pagination or filter query parameters',
      },
      [HTTP_STATUS.HTTP_401_UNAUTHORIZED]: {
        description: 'Authentication required',
      },
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/payments/{id}',
    tags: ['Payments'],
    summary: 'Get a single payment by ID',
    security: [{ bearerAuth: [] }],
    request: {
      params: paymentIdParamSchema,
    },
    responses: {
      [HTTP_STATUS.HTTP_200_OK]: {
        description: 'Payment retrieved successfully',
        content: {
          'application/json': {
            schema: registeredPaymentDto,
          },
        },
      },
      [HTTP_STATUS.HTTP_400_BAD_REQUEST]: {
        description: 'Invalid payment ID format',
      },
      [HTTP_STATUS.HTTP_401_UNAUTHORIZED]: {
        description: 'Authentication required',
      },
      [HTTP_STATUS.HTTP_404_NOT_FOUND]: {
        description: 'Payment not found',
      },
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/api/v1/payments/{id}/sync',
    tags: ['Payments'],
    summary: 'Synchronize payment status with PayOS',
    security: [{ bearerAuth: [] }],
    request: {
      params: paymentIdParamSchema,
    },
    responses: {
      [HTTP_STATUS.HTTP_200_OK]: {
        description: 'Payment synchronized successfully',
        content: {
          'application/json': {
            schema: registeredPaymentDto,
          },
        },
      },
      [HTTP_STATUS.HTTP_400_BAD_REQUEST]: {
        description: 'Invalid payment ID format',
      },
      [HTTP_STATUS.HTTP_401_UNAUTHORIZED]: {
        description: 'Authentication required',
      },
      [HTTP_STATUS.HTTP_404_NOT_FOUND]: {
        description: 'Payment not found',
      },
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/api/v1/payments/{id}/cancel',
    tags: ['Payments'],
    summary: 'Cancel a pending payment',
    security: [{ bearerAuth: [] }],
    request: {
      params: paymentIdParamSchema,
      body: {
        required: false,
        content: {
          'application/json': {
            schema: registeredCancelPaymentRequest,
          },
        },
      },
    },
    responses: {
      [HTTP_STATUS.HTTP_200_OK]: {
        description: 'Payment cancelled successfully',
        content: {
          'application/json': {
            schema: registeredPaymentDto,
          },
        },
      },
      [HTTP_STATUS.HTTP_400_BAD_REQUEST]: {
        description: 'Invalid payment ID or cancel reason',
      },
      [HTTP_STATUS.HTTP_401_UNAUTHORIZED]: {
        description: 'Authentication required',
      },
      [HTTP_STATUS.HTTP_404_NOT_FOUND]: {
        description: 'Payment not found',
      },
      [HTTP_STATUS.HTTP_409_CONFLICT]: {
        description: 'Payment or order is no longer pending',
      },
    },
  });
}
