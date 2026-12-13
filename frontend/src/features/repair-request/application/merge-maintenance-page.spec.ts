// src/features/repair-request/application/merge-maintenance-page.spec.ts

import { describe, expect, it, vi } from 'vitest';

import { mergeMaintenancePage } from './merge-maintenance-page';

describe('mergeMaintenancePage', () => {
  it('mixes both sorted streams before slicing, including tie and page boundaries', async () => {
    const pageSize = 3;
    const orders = [20, 18, 13, 10, 7, 4, 0];
    const reports = [19, 18, 16, 12, 8, 5, 2, 1];
    const load = (rows: number[]) => async (page: number) => ({
      items: rows.slice((page - 1) * pageSize, page * pageSize),
      total: rows.length,
    });
    const merged = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((page) =>
        mergeMaintenancePage({
          compare: (a, b) => b - a,
          sources: [load(orders), load(reports)],
          page,
          pageSize,
        }),
      ),
    );
    expect(merged.flatMap((p) => p.items)).toEqual([...orders, ...reports].sort((a, b) => b - a));
    expect(merged.every((p) => p.total === 15)).toBe(true);
  });

  it('does not scan all preceding pages for deep offsets', async () => {
    const pageSize = 10;
    const count = 10_000;
    const source = (odd: number) =>
      vi.fn(async (page: number) => ({
        total: count,
        items: Array.from(
          { length: pageSize },
          (_, i) => 20_000 - 2 * ((page - 1) * pageSize + i) - odd,
        ),
      }));
    const a = source(0);
    const b = source(1);
    const result = await mergeMaintenancePage({
      compare: (l, r) => r - l,
      sources: [a, b],
      page: 1_200,
      pageSize,
    });
    expect(result.items).toEqual(Array.from({ length: pageSize }, (_, i) => 8_010 - i));
    expect(a.mock.calls.length + b.mock.calls.length).toBeLessThan(60);
  });
});
