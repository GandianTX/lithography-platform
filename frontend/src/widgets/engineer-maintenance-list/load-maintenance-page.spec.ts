// src/widgets/engineer-maintenance-list/load-maintenance-page.spec.ts

import { describe, expect, it, vi } from 'vitest';

import {
  availableStatus,
  createMaintenanceOrderingView,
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
    orderingVersion: rows.map(({ record }) => record.id).join() || 'empty',
    total: rows.length,
    items: rows.slice((page - 1) * size, page * size),
  }));
const getKey = ({ kind, record }: MaintenanceRow) => `${kind}:${record.id}`;

describe('maintenance workspace merged pagination', () => {
  const active = () => false;
  it.each([99, 100, 101])(
    'shows all matching rows once with %i records in either source',
    async (size) => {
      for (const [requestSize, supplementSize] of [
        [size, 1],
        [1, size],
        [size, size],
      ]) {
        const requests = Array.from({ length: requestSize }, (_, i) =>
          req(requestSize - i, requestSize - i),
        );
        const supplements = Array.from({ length: supplementSize }, (_, i) =>
          supplement(supplementSize - i, supplementSize - i),
        );
        const readRequests = source(requests);
        const readSupplements = source(supplements);
        const view = createMaintenanceOrderingView();
        const total = requestSize + supplementSize;
        const expected = Array.from({ length: Math.max(requestSize, supplementSize) }, (_, i) => {
          const id = Math.max(requestSize, supplementSize) - i;
          return [
            ...(id <= requestSize ? [`REQUEST:${id}`] : []),
            ...(id <= supplementSize ? [`SUPPLEMENT:${id}`] : []),
          ];
        }).flat();
        const actual: string[] = [];
        for (let page = 1; (page - 1) * 10 < total; page++) {
          const result = await mergeMaintenancePage(
            readRequests,
            readSupplements,
            view,
            page,
            active,
          );
          expect(result.total).toBe(total);
          actual.push(...result.items.map(getKey));
        }
        expect(actual).toEqual(expected);
        // Also exercise a backwards/forwards jump without a new version.
        expect(
          (await mergeMaintenancePage(readRequests, readSupplements, view, 2, active)).items.map(
            getKey,
          ),
        ).toEqual(expected.slice(10, 20));
      }
    },
  );

  it('keeps the cached order, but refuses the next batch when same-count data crosses its boundary', async () => {
    const requests = source([req(1, 10.5)]);
    const reports = Array.from({ length: 62 }, (_, i) => supplement(62 - i, 62 - i));
    let version = 'before';
    let changedRows = reports;
    const readReports = vi.fn(async (page: number, size: number) => ({
      orderingVersion: version,
      total: changedRows.length,
      items: changedRows.slice((page - 1) * size, page * size),
    }));
    const view = createMaintenanceOrderingView();
    await mergeMaintenancePage(requests, readReports, view, 1, active);
    version = 'updated';
    // Move what used to be the first row of batch two, keeping the same total.
    changedRows = [supplement(12, 80), ...reports.filter(({ record }) => record.id !== 12)];
    expect(
      (await mergeMaintenancePage(requests, readReports, view, 2, active)).items.map(getKey),
    ).toEqual(reports.slice(10, 20).map(getKey));
    await expect(
      mergeMaintenancePage(requests, readReports, view, 6, active),
    ).rejects.toBeInstanceOf(Error);
    const refreshed = await mergeMaintenancePage(
      requests,
      readReports,
      createMaintenanceOrderingView(),
      1,
      active,
    );
    expect(refreshed.items[0]).toEqual(supplement(12, 80));
  });

  it('refuses a version change between batches during one initial jump', async () => {
    const reports = Array.from({ length: 62 }, (_, i) => supplement(62 - i, 62 - i));
    const next = [supplement(12, 80), ...reports.filter(({ record }) => record.id !== 12)];
    const changing = vi.fn(async (page: number, size: number) => ({
      total: 62,
      orderingVersion: page === 1 ? 'before' : 'after',
      items: (page === 1 ? reports : next).slice((page - 1) * size, page * size),
    }));
    await expect(
      mergeMaintenancePage(
        source([req(8, 11)]),
        changing,
        createMaintenanceOrderingView(),
        6,
        active,
      ),
    ).rejects.toBeInstanceOf(Error);
  });

  it('handles an empty source and does not accept a missing version or failed request', async () => {
    expect(
      await mergeMaintenancePage(
        source([req(1, 1)]),
        source([]),
        createMaintenanceOrderingView(),
        1,
        active,
      ),
    ).toEqual({ total: 1, items: [req(1, 1)] });
    const transportError = new Error('transport error');
    await expect(
      mergeMaintenancePage(
        source([]),
        async () => {
          throw transportError;
        },
        createMaintenanceOrderingView(),
        1,
        active,
      ),
    ).rejects.toBe(transportError);
    await expect(
      mergeMaintenancePage(
        source([]),
        async () => ({ total: 1, items: [supplement(1, 1)] }),
        createMaintenanceOrderingView(),
        1,
        active,
      ),
    ).rejects.toBeInstanceOf(Error);
  });

  it('preserves original request parameters and never fetches a wrong-domain status', async () => {
    requestFetch.mockResolvedValue({ total: 0, items: [] });
    reportFetch.mockResolvedValue({ total: 0, items: [] });
    await loadMaintenancePage(
      {
        source: 'ALL',
        status: 'MINE',
        keyword: ' 李 ',
        modelId: 2,
        page: 3,
      },
      active,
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
      {
        source: 'SUPPLEMENT',
        status: 'DRAFT',
        keyword: ' 定位 ',
        modelId: null,
        page: 2,
      },
      active,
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
