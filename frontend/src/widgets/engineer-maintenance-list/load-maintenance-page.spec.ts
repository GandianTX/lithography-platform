// src/widgets/engineer-maintenance-list/load-maintenance-page.spec.ts

import { describe, expect, it, vi } from 'vitest';

import {
  availableStatus,
  loadMaintenancePage,
  loadMaintenanceSnapshot,
  type MaintenanceRow,
  sliceMaintenanceSnapshot,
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
  it('does not lose a row when an update crosses the old 50-row batch boundary', async () => {
    const reqs = [req(1, 25.5)];
    const supplements = Array.from({ length: 62 }, (_, i) => supplement(62 - i, 62 - i));
    const original = [...supplements];
    const reports = vi.fn(async (page: number, size: number) => {
      const items = supplements.slice((page - 1) * size, page * size);
      // Same count, but row 12 jumps from beyond the old batch boundary to the top.
      supplements.splice(
        supplements.findIndex(({ record }) => record.id === 12),
        1,
      );
      supplements.unshift(supplement(12, 80));
      return { total: supplements.length, items };
    });
    const requests = source(reqs);
    const snapshot = await loadMaintenanceSnapshot(requests, reports);
    expect(snapshot.total).toBe(63);
    expect(
      Array.from({ length: 7 }, (_, i) =>
        sliceMaintenanceSnapshot(snapshot, i + 1).items.map(getKey),
      ).flat(),
    ).toEqual([...original.slice(0, 37), reqs[0], ...original.slice(37)].map(getKey));
    expect(requests).toHaveBeenCalledExactlyOnceWith(1, 100);
    expect(reports).toHaveBeenCalledExactlyOnceWith(1, 100);
  });

  it('preserves type, time, and the source ordering for equal times and IDs', async () => {
    const reqs = [req(7, 9), req(6, 6), req(5, 6), req(4, 3)];
    const reports = [supplement(6, 6), supplement(7, 4), supplement(2, 2)];
    const result = await loadMaintenanceSnapshot(source(reqs), source(reports));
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
    expect(await loadMaintenanceSnapshot(rows, source([]))).toEqual({
      total: 1,
      items: [req(1, 1)],
    });
    const err = new Error('report service failed');
    await expect(loadMaintenanceSnapshot(rows, () => Promise.reject(err))).rejects.toBe(err);
  });

  it('discards inconsistent counts and refuses truncation even if both reads report 100', async () => {
    await expect(
      loadMaintenanceSnapshot(source([]), async () => ({ total: 2, items: [supplement(1, 1)] })),
    ).rejects.toMatchObject({ reason: 'CHANGED' });
    await expect(
      loadMaintenanceSnapshot(
        source([]),
        source(Array.from({ length: 100 }, (_, i) => supplement(i + 1, i + 1))),
      ),
    ).rejects.toMatchObject({ reason: 'LIMIT' });
  });

  it('preserves original request parameters and never fetches a wrong-domain status', async () => {
    requestFetch.mockResolvedValue({ total: 0, items: [] });
    reportFetch.mockResolvedValue({ total: 0, items: [] });
    await loadMaintenancePage({
      source: 'ALL',
      status: 'MINE',
      keyword: ' 李 ',
      modelId: 2,
      page: 3,
    });
    expect(requestFetch).toHaveBeenCalledWith({
      page: 3,
      pageSize: 10,
      scope: 'MINE',
      filter: { equipmentModelId: 2, customerNickname: '李' },
    });
    expect(reportFetch).not.toHaveBeenCalled();
    requestFetch.mockClear();
    await loadMaintenancePage({
      source: 'SUPPLEMENT',
      status: 'DRAFT',
      keyword: ' 定位 ',
      modelId: null,
      page: 2,
    });
    expect(reportFetch).toHaveBeenCalledWith({
      page: 2,
      pageSize: 10,
      filter: { sourceType: 'HISTORICAL_CASE', recordKind: 'DRAFT', titleKeyword: '定位' },
    });
    expect(requestFetch).not.toHaveBeenCalled();
    expect(availableStatus('SUPPLEMENT', 'MINE')).toBe('ALL');
  });
});
