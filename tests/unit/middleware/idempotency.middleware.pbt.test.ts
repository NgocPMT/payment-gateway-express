import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { computeRequestHash } from '../../../src/middleware/idempotency.middleware.js';

const RUNS = 100;

function shuffleKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(shuffleKeys);
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const reversed = [...entries].reverse().map(([k, v]) => [k, shuffleKeys(v)] as const);
  return Object.fromEntries(reversed);
}

describe('computeRequestHash (PBT)', () => {
  it('produces identical hashes regardless of object key order at any depth', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (payload) => {
        expect(computeRequestHash(payload)).toBe(computeRequestHash(shuffleKeys(payload)));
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
        fc.date({ min: new Date('2000-01-01T00:00:00.000Z'), max: new Date('2040-01-01T00:00:00.000Z') }),
        (date) => {
          fc.pre(!Number.isNaN(date.getTime()));
          expect(computeRequestHash({ createdAt: date })).toBe(
            computeRequestHash({ createdAt: date.toISOString() }),
          );
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('produces distinct SHA-256 digests for distinct scalar payloads', () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        (a, b) => {
          fc.pre(a !== b);
          expect(computeRequestHash({ value: a })).not.toBe(computeRequestHash({ value: b }));
        },
      ),
      { numRuns: RUNS },
    );
  });
});
