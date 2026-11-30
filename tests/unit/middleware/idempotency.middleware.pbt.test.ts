import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { computeRequestHash } from '../../../src/middleware/idempotency.middleware.js';

const RUNS = 100;

function permuteKeys(value: unknown, seed: number): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item, idx) => permuteKeys(item, seed + idx + 1));
  }

  const entries = Object.entries(value as Record<string, unknown>).map(
    ([k, v], idx) => [k, permuteKeys(v, seed + idx + 1)] as const,
  );
  let state = (seed >>> 0) || 1;
  for (let i = entries.length - 1; i > 0; i--) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = entries[i]!;
    entries[i] = entries[j]!;
    entries[j] = tmp;
  }
  return Object.fromEntries(entries);
}

describe('computeRequestHash (PBT)', () => {
  it('produces identical hashes regardless of object key permutation at any depth', () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.nat(), (payload, seed) => {
        expect(computeRequestHash(payload)).toBe(
          computeRequestHash(permuteKeys(payload, seed)),
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('is sensitive to array element ordering when elements differ', () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer(), (a, b) => {
        fc.pre(a !== b);
        expect(computeRequestHash({ items: [a, b] })).not.toBe(
          computeRequestHash({ items: [b, a] }),
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('hashes Date instances identically to their ISO string representation', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('2000-01-01T00:00:00.000Z'),
          max: new Date('2040-01-01T00:00:00.000Z'),
          noInvalidDate: true,
        }),
        (date) => {
          expect(computeRequestHash({ createdAt: date })).toBe(
            computeRequestHash({ createdAt: date.toISOString() }),
          );
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('handles tricky JS edge values (-0, undefined properties, __proto__ keys) deterministically', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), (val) => {
        expect(computeRequestHash({ n: -0 })).toBe(computeRequestHash({ n: 0 }));
        expect(computeRequestHash({ a: val, b: undefined })).toBe(
          computeRequestHash({ a: val }),
        );

        const withProto = Object.defineProperty({}, '__proto__', {
          value: { admin: val },
          enumerable: true,
        });
        expect(() => computeRequestHash(withProto)).not.toThrow();
      }),
      { numRuns: RUNS },
    );
  });

  it('produces distinct SHA-256 digests for distinct scalar payloads', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        fc.pre(a !== b);
        expect(computeRequestHash({ value: a })).not.toBe(
          computeRequestHash({ value: b }),
        );
      }),
      { numRuns: RUNS },
    );
  });
});
