import type { WebhookData } from '@payos/node';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { MockPayosClient, signPayosWebhookData } from '../../../src/config/payos.js';

const RUNS = 100;
const TEST_CHECKSUM = 'test-pbt-checksum-key-123456';

// Deliberately allow '&', '=', and special characters inside field values
const nonBlankString = fc
  .string({ minLength: 1, maxLength: 32, size: 'max' })
  .filter((s) => s.trim().length > 0);

const webhookDataArb: fc.Arbitrary<WebhookData & Record<string, unknown>> = fc.record({
  orderCode: fc.integer({ min: 1, max: 9_000_000_000_000 }),
  amount: fc.integer({ min: 0, max: 100_000_000 }),
  description: fc.string({ maxLength: 64 }),
  accountNumber: fc.string({ maxLength: 24 }),
  reference: nonBlankString,
  transactionDateTime: nonBlankString,
  currency: fc.constant('VND'),
  paymentLinkId: nonBlankString,
  code: fc.constantFrom('00', '01', '09'),
  desc: fc.string({ maxLength: 32 }),
  counterAccountBankId: fc.option(fc.string({ maxLength: 16 }), { nil: null }),
  counterAccountName: fc.option(fc.string({ maxLength: 32 }), { nil: null }),
  virtualAccountNumber: fc.option(fc.string({ maxLength: 24 }), { nil: null }),
});

const extraValueArb = fc.oneof(
  fc.string({ maxLength: 20 }),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.array(fc.oneof(fc.integer(), fc.string({ maxLength: 10 })), { maxLength: 3 }),
  fc.record({ nested: fc.string({ maxLength: 10 }), count: fc.integer() }),
);

function permuteEntries<T extends Record<string, unknown>>(obj: T, seed: number): T {
  const entries = Object.entries(obj);
  let state = (seed >>> 0) || 1;
  for (let i = entries.length - 1; i > 0; i--) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = entries[i]!;
    entries[i] = entries[j]!;
    entries[j] = tmp;
  }
  return Object.fromEntries(entries) as T;
}

describe('PayOS webhook signing (PBT)', () => {
  const client = new MockPayosClient({ checksumKey: TEST_CHECKSUM });

  it('round-trips arbitrary WebhookData (including &/= and all extra value types) through HMAC verification', async () => {
    await fc.assert(
      fc.asyncProperty(
        webhookDataArb,
        fc.dictionary(
          fc
            .string({ minLength: 1, maxLength: 12 })
            .filter((k) => /^[a-zA-Z][a-zA-Z0-9]*$/.test(k)),
          extraValueArb,
          { maxKeys: 4 },
        ),
        async (baseData, extra) => {
          const data = { ...baseData, ...extra } as WebhookData;
          const signature = signPayosWebhookData(data, TEST_CHECKSUM);

          const verified = await client.verifyPaymentWebhookData({
            code: data.code,
            desc: data.desc,
            success: true,
            data,
            signature,
          });

          expect(verified).toEqual(data);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('produces identical signatures regardless of property insertion order', () => {
    fc.assert(
      fc.property(webhookDataArb, fc.nat(), (data, seed) => {
        const permuted = permuteEntries(data, seed);
        expect(signPayosWebhookData(data, TEST_CHECKSUM)).toBe(
          signPayosWebhookData(permuted, TEST_CHECKSUM),
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('rejects verification when amount is tampered', async () => {
    await fc.assert(
      fc.asyncProperty(
        webhookDataArb,
        fc.integer({ min: 1, max: 1000 }),
        async (data, delta) => {
          const signature = signPayosWebhookData(data, TEST_CHECKSUM);
          const tamperedData: WebhookData = { ...data, amount: data.amount + delta };

          await expect(
            client.verifyPaymentWebhookData({
              code: data.code,
              desc: data.desc,
              success: true,
              data: tamperedData,
              signature,
            }),
          ).rejects.toThrow('Invalid PayOS webhook signature');
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('rejects verification when signature is arbitrary or mutated', async () => {
    await fc.assert(
      fc.asyncProperty(
        webhookDataArb,
        fc.string({ maxLength: 80 }),
        async (data, bogusSignature) => {
          const validSignature = signPayosWebhookData(data, TEST_CHECKSUM);
          fc.pre(bogusSignature !== validSignature);

          await expect(
            client.verifyPaymentWebhookData({
              code: data.code,
              desc: data.desc,
              success: true,
              data,
              signature: bogusSignature,
            }),
          ).rejects.toThrow('Invalid PayOS webhook signature');
        },
      ),
      { numRuns: RUNS },
    );
  });
});
