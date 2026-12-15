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
// The existing endpoints accept at most 100 rows. Reserve the last slot as an
// overflow sentinel, even if the separate count agrees (it can race the row read).
const SNAPSHOT_READ_SIZE = 100;
export const MIXED_SOURCE_LIMIT = SNAPSHOT_READ_SIZE - 1;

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

export class MaintenanceSnapshotError extends Error {
  constructor(readonly reason: 'CHANGED' | 'LIMIT') {
    super(reason);
  }
}

/** Read each scoped source once. Never stitch independent offsets together. */
export async function loadMaintenanceSnapshot(
  readRequests: ReadPage,
  readSupplements: ReadPage,
): Promise<Page> {
  const [requests, supplements] = await Promise.all([
    readRequests(1, SNAPSHOT_READ_SIZE),
    readSupplements(1, SNAPSHOT_READ_SIZE),
  ]);
  for (const source of [requests, supplements]) {
    if (source.total > MIXED_SOURCE_LIMIT || source.items.length > MIXED_SOURCE_LIMIT) {
      throw new MaintenanceSnapshotError('LIMIT');
    }
    if (
      source.items.length !== source.total ||
      new Set(source.items.map(({ record }) => record.id)).size !== source.items.length
    ) {
      throw new MaintenanceSnapshotError('CHANGED');
    }
  }
  const items = [...requests.items, ...supplements.items].sort(compare);
  return { items, total: items.length };
}

export function sliceMaintenanceSnapshot(snapshot: Page, page: number): Page {
  const start = (page - 1) * PAGE_SIZE;
  return { items: snapshot.items.slice(start, start + PAGE_SIZE), total: snapshot.total };
}

export async function loadMaintenancePage(query: Query): Promise<Page> {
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
  return loadMaintenanceSnapshot(requests, supplements);
}

export { PAGE_SIZE };
