import type { Webhook } from '@payos/node';

import { db } from '../../config/db.js';
import { getPayosClient, type PayosGatewayClient } from '../../config/payos.js';
import { ordersService, type OrdersService } from '../orders/orders.service.js';
import { paymentsService, type PaymentsService } from '../payments/payments.service.js';
import {
  webhooksRepository,
  type WebhookDbExecutor,
  type WebhooksRepository,
} from './webhooks.repository.js';
import type { PayosWebhookPayload, PayosWebhookResponse } from './webhooks.schemas.js';

export type WebhookDatabase = Pick<typeof db, 'transaction'>;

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
    void (payload as Webhook);
    void this.repository;
    void this.payments;
    void this.orders;
    void this.payosClientFactory;
    void this.database;
    void (null as unknown as WebhookDbExecutor);
    throw new Error('Not implemented');
  }
}

export const webhooksService = new WebhooksService();
