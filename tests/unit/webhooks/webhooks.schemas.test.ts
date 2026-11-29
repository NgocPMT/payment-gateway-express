import { describe, expect, it } from 'vitest';

import { WEBHOOK_CONFIG } from '../../../src/modules/webhooks/webhooks.constants.js';
import {
  payosWebhookResponseSchema,
  payosWebhookSchema,
} from '../../../src/modules/webhooks/webhooks.schemas.js';

function buildValidWebhookPayload(): Record<string, unknown> {
  return {
    code: '00',
    desc: 'success',
    success: true,
    data: {
      orderCode: 1732800000123,
      amount: 150000,
      description: 'Order payment',
      accountNumber: '12345678',
      reference: 'TF230204212323',
      transactionDateTime: '2026-11-29 15:30:00',
      currency: 'VND',
      paymentLinkId: 'mock-pl-1732800000123',
      code: '00',
      desc: 'Thanh cong',
      counterAccountBankId: '',
      counterAccountBankName: null,
      counterAccountName: '',
      counterAccountNumber: '',
      virtualAccountName: '',
      virtualAccountNumber: null,
    },
    signature: 'a'.repeat(64),
  };
}

describe('webhooks.schemas', () => {
  describe('payosWebhookSchema', () => {
    it('accepts a valid PayOS webhook payload', () => {
      const result = payosWebhookSchema.safeParse(buildValidWebhookPayload());

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.orderCode).toBe(1732800000123);
        expect(result.data.data.reference).toBe('TF230204212323');
      }
    });

    it('preserves unknown extra fields inside data for HMAC verification', () => {
      const payload = buildValidWebhookPayload();
      (payload.data as Record<string, unknown>).extraProviderField = 'keep-me';

      const result = payosWebhookSchema.safeParse(payload);

      expect(result.success).toBe(true);
      if (result.success) {
        expect((result.data.data as Record<string, unknown>).extraProviderField).toBe('keep-me');
      }
    });

    it('rejects whitespace-only required string fields', () => {
      const payload = buildValidWebhookPayload();
      payload.signature = '   ';

      const result = payosWebhookSchema.safeParse(payload);
      expect(result.success).toBe(false);
    });

    it('rejects non-positive orderCode or negative amount', () => {
      const zeroOrderCode = buildValidWebhookPayload();
      (zeroOrderCode.data as Record<string, unknown>).orderCode = 0;
      expect(payosWebhookSchema.safeParse(zeroOrderCode).success).toBe(false);

      const negativeAmount = buildValidWebhookPayload();
      (negativeAmount.data as Record<string, unknown>).amount = -100;
      expect(payosWebhookSchema.safeParse(negativeAmount).success).toBe(false);
    });

    it('rejects reference or data.code exceeding DB column limits', () => {
      const longReference = buildValidWebhookPayload();
      (longReference.data as Record<string, unknown>).reference = 'r'.repeat(
        WEBHOOK_CONFIG.REFERENCE_MAX_LENGTH + 1,
      );
      expect(payosWebhookSchema.safeParse(longReference).success).toBe(false);

      const longCode = buildValidWebhookPayload();
      (longCode.data as Record<string, unknown>).code = 'c'.repeat(
        WEBHOOK_CONFIG.CODE_MAX_LENGTH + 1,
      );
      expect(payosWebhookSchema.safeParse(longCode).success).toBe(false);
    });

    it('accepts amount 0, orderCode 123 ping, and omitted optional account fields', () => {
      const payload = buildValidWebhookPayload();
      const data = payload.data as Record<string, unknown>;
      data.orderCode = 123;
      data.amount = 0;
      delete data.counterAccountBankId;
      delete data.counterAccountBankName;
      delete data.counterAccountName;
      delete data.counterAccountNumber;
      delete data.virtualAccountName;
      delete data.virtualAccountNumber;

      const result = payosWebhookSchema.safeParse(payload);

      expect(result.success).toBe(true);
    });

    it('preserves raw whitespace in data fields for HMAC verification while rejecting blank values', () => {
      const payload = buildValidWebhookPayload();
      (payload.data as Record<string, unknown>).reference = ' TF-RAW-1 ';

      const result = payosWebhookSchema.safeParse(payload);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.reference).toBe(' TF-RAW-1 ');
      }
    });

    it('rejects amount exceeding PostgreSQL int4 max', () => {
      const payload = buildValidWebhookPayload();
      (payload.data as Record<string, unknown>).amount = 2_147_483_648;

      expect(payosWebhookSchema.safeParse(payload).success).toBe(false);
    });

    it('rejects missing signature or non-boolean success', () => {
      const missingSignature = buildValidWebhookPayload();
      delete missingSignature.signature;
      expect(payosWebhookSchema.safeParse(missingSignature).success).toBe(false);

      const invalidSuccess = buildValidWebhookPayload();
      invalidSuccess.success = 'true';
      expect(payosWebhookSchema.safeParse(invalidSuccess).success).toBe(false);
    });
  });

  describe('payosWebhookResponseSchema', () => {
    it('validates response flags', () => {
      const parsed = payosWebhookResponseSchema.parse({
        received: true,
        duplicate: false,
        ignored: true,
      });

      expect(parsed).toEqual({
        received: true,
        duplicate: false,
        ignored: true,
      });
    });
  });
});
