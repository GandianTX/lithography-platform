// src/widgets/engineer-maintenance-list/load-maintenance-page.spec.ts

import { describe, expect, it, vi } from 'vitest';

import {
  availableStatus,
  loadMaintenancePage,
  type MaintenanceRow,
  mergeMaintenancePage,
} from './load-maintenance-page';

const { requestFetch, reportFetch } = vi.hoisted(() => ({
  requestFetch: vi.fn(),
  reportFetch: vi.fn(),
}));
vi.mock('@/features/repair-request', () => ({ fetchEngineerRepairRequests: requestFetch }));
vi.mock('@/features/my-records', () => ({ fetchMyRecords: reportFetch }));

const time = (n: number) => new Date(Date.UTC(2026, 11, 15) + n * 1000).toISOString();
const req = (id: number, ts: number) =>
  ({ kind: 'REQUEST', record: { id, createdAt: time(ts) } }) as MaintenanceRow;
const supplement = (id: number, ts: number) =>
  ({ kind: 'SUPPLEMENT', record: { id, updatedAt: time(ts) } }) as MaintenanceRow;
const source = (rows: MaintenanceRow[]) =>
  vi.fn(async (page: number, size: number) => ({
    total: rows.length,
    items: rows.slice((page - 1) * size, page * size),
  }));
const getKey = ({ kind, record }: MaintenanceRow) => `${kind}:${record.id}`;

describe('maintenance workspace merged pagination', () => {
  it('fills pages across source chunks with no gaps or duplicate IDs', async () => {
    const expected = Array.from({ length: 114 }, (_, i) =>
      i < 57 ? req(114 - i, 114 - i) : supplement(114 - i, 114 - i),
    );
    const requests = source(expected.slice(0, 57));
    const reports = source(expected.slice(57));
    const returned: string[] = [];
    for (let page = 1; page <= 12; page++) {
      const result = await mergeMaintenancePage(requests, reports, page, () => false);
      expect(result.total).toBe(expected.length);
      returned.push(...result.items.map(getKey));
    }
    expect(returned).toEqual(expected.map(getKey));
    expect(requests).toHaveBeenCalledWith(2, 50);
    expect(reports).toHaveBeenCalledWith(2, 50);
  });

  it('preserves type, time, and the source ordering for equal times and IDs', async () => {
    const reqs = [req(7, 9), req(6, 6), req(5, 6), req(4, 3)];
    const reports = [supplement(6, 6), supplement(7, 4), supplement(2, 2)];
    const result = await mergeMaintenancePage(source(reqs), source(reports), 1, () => false);
    expect(result.items.map(getKey)).toEqual([
      'REQUEST:7',
      'REQUEST:6',
      'REQUEST:5',
      'SUPPLEMENT:6',
      'SUPPLEMENT:7',
      'REQUEST:4',
      'SUPPLEMENT:2',
    ]);
  });

  it('supports an empty source without disguising a failed source as empty', async () => {
    const rows = source([req(1, 1)]);
    expect(await mergeMaintenancePage(rows, source([]), 1, () => false)).toEqual({
      total: 1,
      items: [req(1, 1)],
    });
    const err = new Error('report service failed');
    await expect(
      mergeMaintenancePage(
        rows,
        () => Promise.reject(err),
        1,
        () => false,
      ),
    ).rejects.toBe(err);
    await expect(mergeMaintenancePage(rows, source([]), 1, () => true)).rejects.toThrow();
  });

  it('rejects a shifted stream at a page boundary instead of returning duplicates', async () => {
    const items = Array.from({ length: 50 }, (_, i) => req(50 - i, 50 - i));
    const moving = vi.fn(async (page: number) => ({
      total: 51,
      items: page === 1 ? items : [req(1, 1)],
    }));
    await expect(mergeMaintenancePage(moving, source([]), 6, () => false)).rejects.toThrow();
  });

  it('preserves original request parameters and never fetches a wrong-domain status', async () => {
    requestFetch.mockResolvedValue({ total: 0, items: [] });
    reportFetch.mockResolvedValue({ total: 0, items: [] });
    await loadMaintenancePage(
      { source: 'ALL', status: 'MINE', keyword: ' 李 ', modelId: 2, page: 3 },
      () => false,
    );
    expect(requestFetch).toHaveBeenCalledWith({
      page: 3,
      pageSize: 10,
      scope: 'MINE',
      filter: { equipmentModelId: 2, customerNickname: '李' },
    });
    expect(reportFetch).not.toHaveBeenCalled();
    requestFetch.mockClear();
    await loadMaintenancePage(
      { source: 'SUPPLEMENT', status: 'DRAFT', keyword: ' 定位 ', modelId: null, page: 2 },
      () => false,
    );
    expect(reportFetch).toHaveBeenCalledWith({
      page: 2,
      pageSize: 10,
      filter: { sourceType: 'HISTORICAL_CASE', recordKind: 'DRAFT', titleKeyword: '定位' },
    });
    expect(requestFetch).not.toHaveBeenCalled();
    expect(availableStatus('SUPPLEMENT', 'MINE')).toBe('ALL');
  });
});
