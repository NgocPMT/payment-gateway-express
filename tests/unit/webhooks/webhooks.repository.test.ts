import { describe, expect, it, vi } from 'vitest';

import { webhookEvents, type WebhookEventRecord } from '../../../src/models/webhook-event.model.js';
import {
  WebhooksRepository,
  type InsertWebhookEventInput,
  type WebhookDbExecutor,
} from '../../../src/modules/webhooks/webhooks.repository.js';

function buildWebhookEventInput(): InsertWebhookEventInput {
  return {
    orderCode: 1732800000123,
    reference: 'TF230204212323',
    code: '00',
    amount: 150000,
    payload: {
      code: '00',
      desc: 'success',
      success: true,
      data: {
        orderCode: 1732800000123,
        amount: 150000,
        reference: 'TF230204212323',
        code: '00',
      },
      signature: 'a'.repeat(64),
    },
  };
}

function buildWebhookEventRecord(
  overrides: Partial<WebhookEventRecord> = {},
): WebhookEventRecord {
  const input = buildWebhookEventInput();
  return {
    id: '018f6e72-8888-7e28-9f20-b42e77b4a1d7',
    orderCode: input.orderCode,
    reference: input.reference,
    code: input.code,
    amount: input.amount,
    payload: input.payload,
    processedAt: new Date('2026-11-29T16:00:00.000Z'),
    ...overrides,
  };
}

function createMockExecutor(returningRows: WebhookEventRecord[]): {
  executor: WebhookDbExecutor;
  insertMock: ReturnType<typeof vi.fn>;
  valuesMock: ReturnType<typeof vi.fn>;
  onConflictDoNothingMock: ReturnType<typeof vi.fn>;
  returningMock: ReturnType<typeof vi.fn>;
} {
  const returningMock = vi.fn().mockResolvedValue(returningRows);
  const onConflictDoNothingMock = vi.fn().mockReturnValue({ returning: returningMock });
  const valuesMock = vi.fn().mockReturnValue({ onConflictDoNothing: onConflictDoNothingMock });
  const insertMock = vi.fn().mockReturnValue({ values: valuesMock });

  return {
    executor: { insert: insertMock } as unknown as WebhookDbExecutor,
    insertMock,
    valuesMock,
    onConflictDoNothingMock,
    returningMock,
  };
}

describe('WebhooksRepository', () => {
  const repository = new WebhooksRepository();

  it('inserts a new webhook event with ON CONFLICT DO NOTHING and returns the created record', async () => {
    const input = buildWebhookEventInput();
    const created = buildWebhookEventRecord();
    const {
      executor,
      insertMock,
      valuesMock,
      onConflictDoNothingMock,
      returningMock,
    } = createMockExecutor([created]);

    const result = await repository.insertIfNew(input, executor);

    expect(insertMock).toHaveBeenCalledWith(webhookEvents);
    expect(valuesMock).toHaveBeenCalledWith(input);
    expect(onConflictDoNothingMock).toHaveBeenCalledWith({
      target: [webhookEvents.orderCode, webhookEvents.reference],
    });
    expect(returningMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual(created);
  });

  it('returns null when (orderCode, reference) conflicts and no row is returned', async () => {
    const input = buildWebhookEventInput();
    const { executor } = createMockExecutor([]);

    const result = await repository.insertIfNew(input, executor);

    expect(result).toBeNull();
  });
});
