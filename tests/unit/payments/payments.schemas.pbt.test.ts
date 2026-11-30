import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { PAYMENT_CONFIG } from '../../../src/modules/payments/payments.constants.js';
import {
  cancelPaymentSchema,
  createPaymentSchema,
} from '../../../src/modules/payments/payments.schemas.js';

const RUNS = 100;

describe('Payment Zod schemas (PBT)', () => {
  it('never throws on arbitrary JSON values in safeParse', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (input) => {
        expect(() => createPaymentSchema.safeParse(input)).not.toThrow();
        expect(() => cancelPaymentSchema.safeParse(input)).not.toThrow();
      }),
      { numRuns: RUNS },
    );
  });

  it('accepts valid UUIDs with expiresInSeconds within configured bounds', () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.option(
          fc.integer({
            min: PAYMENT_CONFIG.MIN_EXPIRES_IN_SECONDS,
            max: PAYMENT_CONFIG.MAX_EXPIRES_IN_SECONDS,
          }),
          { nil: undefined },
        ),
        (orderId, expiresInSeconds) => {
          const parsed = createPaymentSchema.safeParse(
            expiresInSeconds !== undefined ? { orderId, expiresInSeconds } : { orderId },
          );
          expect(parsed.success).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('rejects out-of-range expiresInSeconds values', () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.oneof(
          fc.integer({ max: PAYMENT_CONFIG.MIN_EXPIRES_IN_SECONDS - 1 }),
          fc.integer({ min: PAYMENT_CONFIG.MAX_EXPIRES_IN_SECONDS + 1 }),
        ),
        (orderId, expiresInSeconds) => {
          const parsed = createPaymentSchema.safeParse({ orderId, expiresInSeconds });
          expect(parsed.success).toBe(false);
        },
      ),
      { numRuns: RUNS },
    );
  });
});
