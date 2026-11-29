import { db } from '../../config/db.js';
import {
  webhookEvents,
  type WebhookEventRecord,
} from '../../models/webhook-event.model.js';

export type WebhookDbExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface InsertWebhookEventInput {
  orderCode: number;
  reference: string;
  code: string;
  amount: number;
  payload: Record<string, unknown>;
}

export class WebhooksRepository {
  /**
   * Atomically records a webhook delivery keyed by `(orderCode, reference)`.
   * Returns `null` when a duplicate delivery conflicts on the unique index.
   */
  async insertIfNew(
    input: InsertWebhookEventInput,
    executor: WebhookDbExecutor = db,
  ): Promise<WebhookEventRecord | null> {
    const [inserted] = await executor
      .insert(webhookEvents)
      .values(input)
      .onConflictDoNothing({
        target: [webhookEvents.orderCode, webhookEvents.reference],
      })
      .returning();

    return inserted ?? null;
  }
}

export const webhooksRepository = new WebhooksRepository();
