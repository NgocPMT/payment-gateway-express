import type { Webhook, WebhookData } from '@payos/node';

import { db } from '../../config/db.js';
import { getPayosClient, type PayosGatewayClient } from '../../config/payos.js';
import { HTTP_STATUS } from '../../shared/constants/http-status.js';
import { createHttpError } from '../../shared/errors/http-error.js';
import { ordersService, type OrdersService } from '../orders/orders.service.js';
import { paymentsService, type PaymentsService } from '../payments/payments.service.js';
import {
  WEBHOOK_CONFIG,
  WEBHOOK_ERROR_CODES,
  WEBHOOK_ERROR_MESSAGES,
} from './webhooks.constants.js';
import {
  webhooksRepository,
  type WebhooksRepository,
} from './webhooks.repository.js';
import type { PayosWebhookPayload, PayosWebhookResponse } from './webhooks.schemas.js';

export type WebhookDatabase = Pick<typeof db, 'transaction'>;

class IgnoredWebhookRollbackError extends Error {
  constructor() {
    super('Ignored PayOS webhook rollback');
    this.name = 'IgnoredWebhookRollbackError';
  }
}

export class WebhooksService {
  constructor(
    private readonly repository: Pick<WebhooksRepository, 'insertIfNew'> = webhooksRepository,
    private readonly payments: Pick<
      PaymentsService,
      'findByOrderCode' | 'lockByOrderCode' | 'markPaidFromWebhook'
    > = paymentsService,
    private readonly orders: Pick<
      OrdersService,
      'lockOrderById' | 'markOrderPaidIfPending'
    > = ordersService,
    private readonly payosClientFactory: () => PayosGatewayClient = getPayosClient,
    private readonly database: WebhookDatabase = db,
  ) {}

  async handlePayosWebhook(payload: PayosWebhookPayload): Promise<PayosWebhookResponse> {
    const verifiedData = await this.verifySignature(payload);

    try {
      return await this.database.transaction(async (tx) => {
        const insertedEvent = await this.repository.insertIfNew(
          {
            orderCode: verifiedData.orderCode,
            reference: verifiedData.reference,
            code: verifiedData.code,
            amount: verifiedData.amount,
            payload: payload as Record<string, unknown>,
          },
          tx,
        );

        if (insertedEvent === null) {
          return { received: true, duplicate: true, ignored: false };
        }

        const paymentMeta = await this.payments.findByOrderCode(verifiedData.orderCode, tx);
        if (paymentMeta === null) {
          if (verifiedData.orderCode !== WEBHOOK_CONFIG.PAYOS_TEST_PING_ORDER_CODE) {
            console.warn(
              `[WebhooksService] Ignoring PayOS webhook for unknown orderCode=${verifiedData.orderCode} reference=${verifiedData.reference}`,
            );
          }
          throw new IgnoredWebhookRollbackError();
        }

        const lockedOrder = await this.orders.lockOrderById(paymentMeta.orderId, tx);
        const lockedPayment = await this.payments.lockByOrderCode(
          verifiedData.orderCode,
          tx,
        );
        if (lockedPayment === null) {
          throw new IgnoredWebhookRollbackError();
        }

        const isPaidEvent =
          payload.success === true &&
          verifiedData.code === WEBHOOK_CONFIG.PAYOS_SUCCESS_CODE;
        if (!isPaidEvent) {
          return { received: true, duplicate: false, ignored: false };
        }

        if (verifiedData.amount !== lockedPayment.amount) {
          throw createHttpError(
            HTTP_STATUS.HTTP_400_BAD_REQUEST,
            WEBHOOK_ERROR_MESSAGES.AMOUNT_MISMATCH,
            WEBHOOK_ERROR_CODES.WEBHOOK_AMOUNT_MISMATCH,
          );
        }

        if (lockedPayment.status === 'PAID') {
          return { received: true, duplicate: false, ignored: true };
        }

        if (lockedPayment.status !== 'PENDING') {
          console.warn(
            `[WebhooksService] Late PAID recovery for payment=${lockedPayment.id} previousStatus=${lockedPayment.status} orderCode=${verifiedData.orderCode}`,
          );
        }

        await this.payments.markPaidFromWebhook(lockedPayment.id, new Date(), tx);

        const updatedOrder = await this.orders.markOrderPaidIfPending(
          lockedPayment.orderId,
          tx,
        );
        if (updatedOrder === null && lockedOrder.status === 'PAID') {
          console.warn(
            `[WebhooksService] Order=${lockedPayment.orderId} already PAID by another payment; payment=${lockedPayment.id} also marked PAID`,
          );
        }

        return { received: true, duplicate: false, ignored: false };
      });
    } catch (error: unknown) {
      if (error instanceof IgnoredWebhookRollbackError) {
        return { received: true, duplicate: false, ignored: true };
      }
      throw error;
    }
  }

  private async verifySignature(payload: PayosWebhookPayload): Promise<WebhookData> {
    try {
      return await this.payosClientFactory().verifyPaymentWebhookData(payload as Webhook);
    } catch {
      throw createHttpError(
        HTTP_STATUS.HTTP_401_UNAUTHORIZED,
        WEBHOOK_ERROR_MESSAGES.INVALID_SIGNATURE,
        WEBHOOK_ERROR_CODES.INVALID_WEBHOOK_SIGNATURE,
      );
    }
  }
}

export const webhooksService = new WebhooksService();
