import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { WEBHOOK_CONFIG } from '../../../src/modules/webhooks/webhooks.constants.js';
import { payosWebhookSchema } from '../../../src/modules/webhooks/webhooks.schemas.js';

const RUNS = 100;

function nonBlankStringArb(maxLength: number): fc.Arbitrary<string> {
  return fc
    .string({ minLength: 1, maxLength, size: 'max' })
    .filter((s) => s.trim().length > 0);
}

const whitespaceOnlyArb = fc
  .array(fc.constantFrom(' ', '\t', '\n', '\r'), { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(''));

describe('Webhook Zod schemas (PBT)', () => {
  it('never throws on arbitrary JSON values in safeParse', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (input) => {
        expect(() => payosWebhookSchema.safeParse(input)).not.toThrow();
      }),
      { numRuns: RUNS },
    );
  });

  it('preserves unknown passthrough keys and untrimmed strings up to max boundary lengths', () => {
    fc.assert(
      fc.property(
        fc.record({
          orderCode: fc.integer({ min: 1, max: 9_000_000_000_000 }),
          amount: fc.integer({ min: 0, max: WEBHOOK_CONFIG.MAX_AMOUNT }),
          description: fc.string({ maxLength: 50 }),
          accountNumber: fc.string({ maxLength: 24 }),
          reference: nonBlankStringArb(WEBHOOK_CONFIG.REFERENCE_MAX_LENGTH - 2).map(
            (s) => ` ${s} `,
          ),
          transactionDateTime: nonBlankStringArb(32),
          currency: nonBlankStringArb(10),
          paymentLinkId: nonBlankStringArb(64),
          code: nonBlankStringArb(WEBHOOK_CONFIG.CODE_MAX_LENGTH),
          desc: fc.string({ maxLength: 32 }),
          extraField: fc.string({ maxLength: 24 }),
        }),
        nonBlankStringArb(128),
        (data, signature) => {
          const parsed = payosWebhookSchema.safeParse({
            code: '00',
            desc: 'success',
            success: true,
            data,
            signature,
          });

          expect(parsed.success).toBe(true);
          if (parsed.success) {
            expect(parsed.data.data.reference).toBe(data.reference);
            expect((parsed.data.data as Record<string, unknown>).extraField).toBe(
              data.extraField,
            );
          }
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('rejects 32-bit integer overflow amounts and over-limit code/reference lengths', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: WEBHOOK_CONFIG.MAX_AMOUNT + 1, max: WEBHOOK_CONFIG.MAX_AMOUNT + 10_000 }),
        (overflowAmount) => {
          const baseData = {
            orderCode: 12345,
            amount: overflowAmount,
            description: 'order',
            accountNumber: '123',
            reference: 'REF-1',
            transactionDateTime: '2026-11-30 09:00:00',
            currency: 'VND',
            paymentLinkId: 'pl-123',
            code: '00',
            desc: 'ok',
          };

          expect(
            payosWebhookSchema.safeParse({
              code: '00',
              desc: 'ok',
              success: true,
              data: baseData,
              signature: 'sig',
            }).success,
          ).toBe(false);

          expect(
            payosWebhookSchema.safeParse({
              code: '00',
              desc: 'ok',
              success: true,
              data: {
                ...baseData,
                amount: WEBHOOK_CONFIG.MAX_AMOUNT,
                code: 'X'.repeat(WEBHOOK_CONFIG.CODE_MAX_LENGTH + 1),
              },
              signature: 'sig',
            }).success,
          ).toBe(false);

          expect(
            payosWebhookSchema.safeParse({
              code: '00',
              desc: 'ok',
              success: true,
              data: {
                ...baseData,
                amount: WEBHOOK_CONFIG.MAX_AMOUNT,
                reference: 'R'.repeat(WEBHOOK_CONFIG.REFERENCE_MAX_LENGTH + 1),
              },
              signature: 'sig',
            }).success,
          ).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });

  it('rejects whitespace-only required webhook fields', () => {
    fc.assert(
      fc.property(whitespaceOnlyArb, (blank) => {
        const parsed = payosWebhookSchema.safeParse({
          code: '00',
          desc: 'ok',
          success: true,
          data: {
            orderCode: 12345,
            amount: 10000,
            description: 'order',
            accountNumber: '123',
            reference: blank,
            transactionDateTime: '2026-11-30 09:00:00',
            currency: 'VND',
            paymentLinkId: 'pl-123',
            code: '00',
            desc: 'ok',
          },
          signature: 'sig',
        });

        expect(parsed.success).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });
});
