// src/widgets/engineer-maintenance-list/load-maintenance-page.ts

import { fetchMyRecords, type MyRecordSummary } from '@/features/my-records';
import {
  type EngineerRepairListScope,
  type EngineerRepairRequestListItem,
  fetchEngineerRepairRequests,
} from '@/features/repair-request';

export type Source = 'ALL' | 'REQUEST' | 'SUPPLEMENT';
export type Status = EngineerRepairListScope | 'DRAFT' | 'FORMAL';
export type Query = {
  source: Source;
  status: Status;
  keyword: string;
  modelId: number | null;
  page: number;
};

export type MaintenanceRow =
  | { kind: 'REQUEST'; record: EngineerRepairRequestListItem }
  | { kind: 'SUPPLEMENT'; record: MyRecordSummary };

type Page = { items: MaintenanceRow[]; total: number };
type ReadPage = (page: number, size: number) => Promise<Page>;

const PAGE_SIZE = 10;
const BATCH_SIZE = 50;

export function statusSource(status: Status): Source {
  if (status === 'ALL') return 'ALL';
  return status === 'DRAFT' || status === 'FORMAL' ? 'SUPPLEMENT' : 'REQUEST';
}

export function availableStatus(source: Source, status: Status): Status {
  const kind = statusSource(status);
  return source === 'ALL' || kind === 'ALL' || kind === source ? status : 'ALL';
}

function timestamp(row: MaintenanceRow): number {
  const value = Date.parse(row.kind === 'REQUEST' ? row.record.createdAt : row.record.updatedAt);
  return Number.isFinite(value) ? value : 0;
}

function compare(a: MaintenanceRow, b: MaintenanceRow): number {
  return (
    timestamp(b) - timestamp(a) ||
    (a.kind === b.kind ? b.record.id - a.record.id : a.kind === 'REQUEST' ? -1 : 1)
  );
}

class ConcurrentListChange extends Error {}

function createStream(read: ReadPage, cancelled: () => boolean) {
  let items: MaintenanceRow[] = [];
  let index = 0;
  let readPage = 0;
  let total: number | undefined;
  let previous: MaintenanceRow | undefined;

  return {
    total: () => total ?? 0,
    advance: () => {
      previous = items[index];
      index++;
    },
    async head(): Promise<MaintenanceRow | undefined> {
      if (cancelled()) throw new ConcurrentListChange();
      if (index < items.length) return items[index];
      if (total !== undefined && readPage * BATCH_SIZE >= total) return undefined;

      const result = await read(++readPage, BATCH_SIZE);
      const expected = Math.max(
        0,
        Math.min(BATCH_SIZE, result.total - (readPage - 1) * BATCH_SIZE),
      );
      if (
        cancelled() ||
        (total !== undefined && total !== result.total) ||
        result.items.length !== expected ||
        (previous !== undefined &&
          result.items[0] !== undefined &&
          (previous.record.id === result.items[0].record.id ||
            compare(previous, result.items[0]) >= 0))
      ) {
        throw new ConcurrentListChange();
      }
      total = result.total;
      items = result.items;
      index = 0;
      return items[0];
    },
  };
}

/** Merge two already authorized streams. Never concatenate page N of each source. */
export async function mergeMaintenancePage(
  readRequests: ReadPage,
  readSupplements: ReadPage,
  page: number,
  cancelled: () => boolean,
): Promise<Page> {
  const requests = createStream(readRequests, cancelled);
  const supplements = createStream(readSupplements, cancelled);
  const start = (page - 1) * PAGE_SIZE;
  const items: MaintenanceRow[] = [];

  for (let offset = 0; offset < start + PAGE_SIZE; offset++) {
    const [request, supplement] = await Promise.all([requests.head(), supplements.head()]);
    if (!request && !supplement) break;
    if (request && (!supplement || compare(request, supplement) <= 0)) {
      if (offset >= start) items.push(request);
      requests.advance();
    } else if (supplement) {
      if (offset >= start) items.push(supplement);
      supplements.advance();
    }
  }

  return { items, total: requests.total() + supplements.total() };
}

export async function loadMaintenancePage(query: Query, cancelled: () => boolean): Promise<Page> {
  const keyword = query.keyword.trim();
  const status = availableStatus(query.source, query.status);
  const scope = status === 'DRAFT' || status === 'FORMAL' ? 'ALL' : status;
  const recordKind = status === 'DRAFT' || status === 'FORMAL' ? status : undefined;
  const effectiveSource = query.source !== 'ALL' ? query.source : statusSource(status);
  const requests: ReadPage = async (page, pageSize) => {
    const result = await fetchEngineerRepairRequests({
      page,
      pageSize,
      scope,
      filter: { equipmentModelId: query.modelId, customerNickname: keyword || null },
    });
    return {
      total: result.total,
      items: result.items.map((record) => ({ kind: 'REQUEST', record })),
    };
  };
  const supplements: ReadPage = async (page, pageSize) => {
    const result = await fetchMyRecords({
      page,
      pageSize,
      filter: { sourceType: 'HISTORICAL_CASE', recordKind, titleKeyword: keyword || undefined },
    });
    return {
      total: result.total,
      items: result.items.map((record) => ({ kind: 'SUPPLEMENT', record })),
    };
  };

  if (effectiveSource === 'REQUEST') return requests(query.page, PAGE_SIZE);
  if (effectiveSource === 'SUPPLEMENT') return supplements(query.page, PAGE_SIZE);
  return mergeMaintenancePage(requests, supplements, query.page, cancelled);
}

export { PAGE_SIZE };
