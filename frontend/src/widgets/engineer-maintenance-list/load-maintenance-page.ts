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

type Page = { items: MaintenanceRow[]; total: number; orderingVersion?: string };
type ReadPage = (page: number, size: number) => Promise<Page>;

const PAGE_SIZE = 10;
const BATCH_SIZE = 50;
const CACHED_BATCHES_PER_SOURCE = 8;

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

export class MaintenanceSnapshotError extends Error {}

type SourceView = {
  orderingVersion?: string;
  total?: number;
  batches: Map<number, MaintenanceRow[]>;
};

export type MaintenanceOrderingView = {
  requests: SourceView;
  supplements: SourceView;
  // For each visited page boundary, store only the two source offsets.
  checkpoints: Map<number, [number, number]>;
};

export function createMaintenanceOrderingView(): MaintenanceOrderingView {
  const source = (): SourceView => ({ batches: new Map() });
  return { requests: source(), supplements: source(), checkpoints: new Map([[0, [0, 0]]]) };
}

async function readAt(
  read: ReadPage,
  view: SourceView,
  offset: number,
  cancelled: () => boolean,
): Promise<MaintenanceRow | undefined> {
  if (cancelled()) throw new MaintenanceSnapshotError();
  if (view.total !== undefined && offset >= view.total) return undefined;

  const batch = Math.floor(offset / BATCH_SIZE);
  let items = view.batches.get(batch);
  if (!items) {
    const result = await read(batch + 1, BATCH_SIZE);
    const size = Math.max(0, Math.min(BATCH_SIZE, result.total - batch * BATCH_SIZE));
    if (
      cancelled() ||
      !result.orderingVersion ||
      (view.orderingVersion !== undefined && result.orderingVersion !== view.orderingVersion) ||
      (view.total !== undefined && result.total !== view.total) ||
      result.items.length !== size
    ) {
      throw new MaintenanceSnapshotError();
    }
    view.orderingVersion = result.orderingVersion;
    view.total = result.total;
    items = result.items;
    view.batches.set(batch, items);
    if (view.batches.size > CACHED_BATCHES_PER_SOURCE) {
      const oldest = view.batches.keys().next();
      if (!oldest.done) view.batches.delete(oldest.value);
    }
  }
  return items[offset % BATCH_SIZE];
}

/** Merge only batches whose scoped ordering versions match the first read of each source. */
export async function mergeMaintenancePage(
  readRequests: ReadPage,
  readSupplements: ReadPage,
  view: MaintenanceOrderingView,
  page: number,
  cancelled: () => boolean,
): Promise<Page> {
  const start = (page - 1) * PAGE_SIZE;
  let offset = 0;
  for (const checkpoint of view.checkpoints.keys()) {
    if (checkpoint <= start && checkpoint > offset) offset = checkpoint;
  }
  let [requestOffset, supplementOffset] = view.checkpoints.get(offset) ?? [0, 0];
  const items: MaintenanceRow[] = [];

  for (; offset < start + PAGE_SIZE; offset++) {
    const [request, supplement] = await Promise.all([
      readAt(readRequests, view.requests, requestOffset, cancelled),
      readAt(readSupplements, view.supplements, supplementOffset, cancelled),
    ]);
    if (!request && !supplement) break;
    if (request && (!supplement || compare(request, supplement) <= 0)) {
      if (offset >= start) items.push(request);
      requestOffset++;
    } else if (supplement) {
      if (offset >= start) items.push(supplement);
      supplementOffset++;
    }
    if ((offset + 1) % PAGE_SIZE === 0) {
      view.checkpoints.set(offset + 1, [requestOffset, supplementOffset]);
    }
  }

  return { items, total: (view.requests.total ?? 0) + (view.supplements.total ?? 0) };
}

export async function loadMaintenancePage(
  query: Query,
  cancelled: () => boolean,
  view?: MaintenanceOrderingView,
): Promise<Page> {
  const keyword = query.keyword.trim();
  const status = availableStatus(query.source, query.status);
  const scope = status === 'DRAFT' || status === 'FORMAL' ? 'ALL' : status;
  const recordKind = status === 'DRAFT' || status === 'FORMAL' ? status : undefined;
  const effectiveSource = query.source !== 'ALL' ? query.source : statusSource(status);
  const withVersion = effectiveSource === 'ALL' ? { withOrderingVersion: true } : {};
  const requests: ReadPage = async (page, pageSize) => {
    const result = await fetchEngineerRepairRequests({
      page,
      pageSize,
      ...withVersion,
      scope,
      filter: { equipmentModelId: query.modelId, customerNickname: keyword || null },
    });
    return {
      total: result.total,
      orderingVersion: result.orderingVersion,
      items: result.items.map((record) => ({ kind: 'REQUEST', record })),
    };
  };
  const supplements: ReadPage = async (page, pageSize) => {
    const result = await fetchMyRecords({
      page,
      pageSize,
      ...withVersion,
      filter: { sourceType: 'HISTORICAL_CASE', recordKind, titleKeyword: keyword || undefined },
    });
    return {
      total: result.total,
      orderingVersion: result.orderingVersion,
      items: result.items.map((record) => ({ kind: 'SUPPLEMENT', record })),
    };
  };

  if (effectiveSource === 'REQUEST') return requests(query.page, PAGE_SIZE);
  if (effectiveSource === 'SUPPLEMENT') return supplements(query.page, PAGE_SIZE);
  return mergeMaintenancePage(
    requests,
    supplements,
    view ?? createMaintenanceOrderingView(),
    query.page,
    cancelled,
  );
}

export { PAGE_SIZE };
