import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { PAGINATION } from '../../../src/shared/constants/pagination.js';
import {
  buildPaginationMeta,
  paginationMetaSchema,
  paginationQuerySchema,
} from '../../../src/shared/schemas/pagination.schema.js';

const RUNS = 200;

describe('Pagination schemas & helpers (PBT)', () => {
  it('always satisfies paginationMetaSchema and ceiling division invariants', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (page, limit, total) => {
          const meta = buildPaginationMeta(page, limit, total);
          const parsed = paginationMetaSchema.safeParse(meta);

          expect(parsed.success).toBe(true);
          expect(meta.page).toBe(page);
          expect(meta.limit).toBe(limit);
          expect(meta.total).toBe(total);

          if (total === 0) {
            expect(meta.totalPages).toBe(0);
          } else {
            expect(meta.totalPages).toBeGreaterThanOrEqual(1);
            expect((meta.totalPages - 1) * limit).toBeLessThan(total);
            expect(meta.totalPages * limit).toBeGreaterThanOrEqual(total);
          }
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('rejects messy or non-integer URL query inputs in paginationQuerySchema without throwing', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant('1.5'),
          fc.constant('-5'),
          fc.constant('0'),
          fc.constant('abc'),
          fc.constant('1e99'),
          fc.constant(['1', '2']),
          fc.string({ maxLength: 20 }).filter((s) => !/^\d+$/.test(s) || Number(s) < 1),
          fc.integer({ max: 0 }),
        ),
        fc.oneof(
          fc.constant('1.5'),
          fc.constant('-1'),
          fc.constant('0'),
          fc.constant(String(PAGINATION.MAX_LIMIT + 1)),
          fc.constant(['10', '20']),
          fc.integer({ min: PAGINATION.MAX_LIMIT + 1 }),
        ),
        (badPage, badLimit) => {
          expect(() =>
            paginationQuerySchema.safeParse({ page: badPage, limit: badLimit }),
          ).not.toThrow();

          const res = paginationQuerySchema.safeParse({ page: badPage, limit: badLimit });
          expect(res.success).toBe(false);
        },
      ),
      { numRuns: RUNS },
    );
  });
});
