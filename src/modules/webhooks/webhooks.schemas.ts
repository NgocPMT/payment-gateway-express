import { z } from 'zod';

import { WEBHOOK_CONFIG } from './webhooks.constants.js';

/**
 * PayOS webhook `data` object schema.
 * Uses `.passthrough()` so any additional fields sent by PayOS remain intact
 * for HMAC-SHA256 signature verification over sorted `data` keys.
 */
export const payosWebhookDataSchema = z
  .object({
    orderCode: z.number().int().positive(),
    amount: z.number().int().nonnegative(),
    description: z.string(),
    accountNumber: z.string(),
    reference: z.string().trim().min(1).max(WEBHOOK_CONFIG.REFERENCE_MAX_LENGTH),
    transactionDateTime: z.string().trim().min(1),
    currency: z.string().trim().min(1),
    paymentLinkId: z.string().trim().min(1),
    code: z.string().trim().min(1).max(WEBHOOK_CONFIG.CODE_MAX_LENGTH),
    desc: z.string(),
    counterAccountBankId: z.string().nullish(),
    counterAccountBankName: z.string().nullish(),
    counterAccountName: z.string().nullish(),
    counterAccountNumber: z.string().nullish(),
    virtualAccountName: z.string().nullish(),
    virtualAccountNumber: z.string().nullish(),
  })
  .passthrough()
  .openapi('PayosWebhookData');

export const payosWebhookSchema = z
  .object({
    code: z.string().trim().min(1),
    desc: z.string(),
    success: z.boolean(),
    data: payosWebhookDataSchema,
    signature: z.string().trim().min(1),
  })
  .openapi('PayosWebhookPayload');

export const payosWebhookResponseSchema = z
  .object({
    received: z.boolean(),
    duplicate: z.boolean(),
    ignored: z.boolean(),
  })
  .openapi('PayosWebhookResponse');

export type PayosWebhookDataPayload = z.infer<typeof payosWebhookDataSchema>;
export type PayosWebhookPayload = z.infer<typeof payosWebhookSchema>;
export type PayosWebhookResponse = z.infer<typeof payosWebhookResponseSchema>;
