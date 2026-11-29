import { z } from 'zod';

import { WEBHOOK_CONFIG } from './webhooks.constants.js';

function nonBlankString(maxLength?: number): z.ZodString {
  const base = maxLength !== undefined ? z.string().max(maxLength) : z.string();
  return base.refine((value) => value.trim().length > 0, {
    message: 'String must not be empty',
  });
}

/**
 * PayOS webhook `data` object schema.
 * Uses `.passthrough()` and non-mutating whitespace checks so signed values and
 * any additional fields sent by PayOS remain intact for HMAC-SHA256 verification.
 */
export const payosWebhookDataSchema = z
  .object({
    orderCode: z.number().int().positive(),
    amount: z.number().int().nonnegative().max(WEBHOOK_CONFIG.MAX_AMOUNT),
    description: z.string(),
    accountNumber: z.string(),
    reference: nonBlankString(WEBHOOK_CONFIG.REFERENCE_MAX_LENGTH),
    transactionDateTime: nonBlankString(),
    currency: nonBlankString(),
    paymentLinkId: nonBlankString(),
    code: nonBlankString(WEBHOOK_CONFIG.CODE_MAX_LENGTH),
    desc: z.string(),
    counterAccountBankId: z.string().nullish(),
    counterAccountBankName: z.string().nullish(),
    counterAccountName: z.string().nullish(),
    counterAccountNumber: z.string().nullish(),
    virtualAccountName: z.string().nullish(),
    virtualAccountNumber: z.string().nullish(),
  })
  .passthrough();

export const payosWebhookSchema = z.object({
  code: nonBlankString(),
  desc: z.string(),
  success: z.boolean(),
  data: payosWebhookDataSchema,
  signature: nonBlankString(),
});

export const payosWebhookResponseSchema = z.object({
  received: z.boolean(),
  duplicate: z.boolean(),
  ignored: z.boolean(),
});

export type PayosWebhookDataPayload = z.infer<typeof payosWebhookDataSchema>;
export type PayosWebhookPayload = z.infer<typeof payosWebhookSchema>;
export type PayosWebhookResponse = z.infer<typeof payosWebhookResponseSchema>;
