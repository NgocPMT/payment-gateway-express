import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  buildPaginationMeta,
  paginationMetaSchema,
} from '../../../src/shared/schemas/pagination.schema.js';

const RUNS = 200;

describe('buildPaginationMeta (PBT)', () => {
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
});
