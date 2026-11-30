import type { WebhookData } from '@payos/node';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { MockPayosClient, signPayosWebhookData } from '../../../src/config/payos.js';

const RUNS = 100;
const TEST_CHECKSUM = 'test-pbt-checksum-key-123456';

const nonBlankAscii = fc
  .string({ minLength: 1, maxLength: 32 })
  .filter((s) => s.trim().length > 0 && !s.includes('&') && !s.includes('='));

const webhookDataArb: fc.Arbitrary<WebhookData & Record<string, unknown>> = fc.record({
  orderCode: fc.integer({ min: 1, max: 9_000_000_000_000 }),
  amount: fc.integer({ min: 0, max: 100_000_000 }),
  description: fc.string({ maxLength: 64 }),
  accountNumber: fc.string({ maxLength: 24 }),
  reference: nonBlankAscii,
  transactionDateTime: nonBlankAscii,
  currency: fc.constant('VND'),
  paymentLinkId: nonBlankAscii,
  code: fc.constantFrom('00', '01', '09'),
  desc: fc.string({ maxLength: 32 }),
  counterAccountBankId: fc.option(fc.string({ maxLength: 16 }), { nil: null }),
  counterAccountName: fc.option(fc.string({ maxLength: 32 }), { nil: null }),
  virtualAccountNumber: fc.option(fc.string({ maxLength: 24 }), { nil: null }),
});

describe('PayOS webhook signing (PBT)', () => {
  const client = new MockPayosClient({ checksumKey: TEST_CHECKSUM });

  it('round-trips arbitrary WebhookData + passthrough fields through HMAC verification', async () => {
    await fc.assert(
      fc.asyncProperty(
        webhookDataArb,
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 12 }).filter((k) => /^[a-zA-Z][a-zA-Z0-9]*$/.test(k)),
          fc.oneof(fc.string({ maxLength: 20 }), fc.integer(), fc.boolean()),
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
      fc.property(webhookDataArb, (data) => {
        const reversed = Object.fromEntries(Object.entries(data).reverse()) as WebhookData;
        expect(signPayosWebhookData(data, TEST_CHECKSUM)).toBe(
          signPayosWebhookData(reversed, TEST_CHECKSUM),
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('rejects verification when amount or signature is tampered', async () => {
    await fc.assert(
      fc.asyncProperty(webhookDataArb, fc.integer({ min: 1, max: 1000 }), async (data, delta) => {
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
      }),
      { numRuns: RUNS },
    );
  });
});
