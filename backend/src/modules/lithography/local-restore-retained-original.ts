import {
  StoredFileBindingStatus,
  StoredFileBusinessType,
  StoredFileStatus,
} from '@app-types/models/stored-file.types';

import type { LocalRestoreOriginalFact } from '@usecases/common/ports/local-restore-record-writer.contract';

import {
  RestoreScopeRejected,
  type RestoreKey,
  type RestoreRow,
  type RestoreRows,
} from './local-restore-scope.plan';

const links = [
  { table: 'repair_request', field: 'maintenanceAttachmentFileId' },
  { table: 'repair_process_entry', field: 'fileId' },
] as const;
type Link = (typeof links)[number];
type Lookup = (
  table: Link['table'] | 'stored_file' | 'repair_request_intake',
  key: RestoreKey,
) => Promise<readonly RestoreRow[]>;
type VerifyBytes = (reference: string, sha256: string, size: number) => Promise<boolean>;

export type RetainedRepairOriginal = {
  readonly fileId: string;
  readonly reference: string;
  readonly sha256: string;
  readonly size: number;
  readonly owner: number;
  readonly fileIdentity: string;
  readonly order: {
    readonly id: number;
    readonly requestNo: string;
    readonly intakeId: number;
    readonly owner: number;
    readonly service: number;
  };
  readonly edge: Link & { readonly id: number };
};

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validFileId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

function one<T>(rows: readonly T[]): T {
  if (rows.length !== 1) {
    throw new RestoreScopeRejected();
  }
  return rows[0];
}

function dateValue(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return date === null || !Number.isFinite(date.getTime()) ? null : date.toISOString();
}

/** Binding/ownership and byte facts, not a filename or a storage location alone. */
function fileIdentity(row: RestoreRow): string {
  return JSON.stringify([
    row.fileId,
    row.ownerOrganizationId,
    row.uploadedByAccountId,
    row.uploadContextId,
    row.businessType,
    row.businessId,
    row.bindingStatus,
    row.status,
    row.storageReference,
    row.checksumSha256,
    row.byteSize,
    row.originalFilename,
    row.mimeType,
    dateValue(row.verifiedAt),
    dateValue(row.createdAt),
  ]);
}

async function proveLive(
  fileId: string,
  lookup: Lookup,
  verifyBytes: VerifyBytes,
): Promise<RetainedRepairOriginal> {
  const file = one(await lookup('stored_file', { fileId }));
  const size =
    typeof file.byteSize === 'string' || typeof file.byteSize === 'number'
      ? Number(file.byteSize)
      : NaN;
  if (
    file.fileId !== fileId ||
    file.businessType !== StoredFileBusinessType.REPAIR_PROCESS ||
    file.bindingStatus !== StoredFileBindingStatus.BOUND ||
    file.status !== StoredFileStatus.VALID ||
    !positiveInt(file.ownerOrganizationId) ||
    !positiveInt(file.uploadedByAccountId) ||
    !validFileId(file.uploadContextId) ||
    dateValue(file.verifiedAt) === null ||
    typeof file.businessId !== 'string' ||
    !/^[1-9][0-9]*$/.test(file.businessId) ||
    !positiveInt(Number(file.businessId)) ||
    typeof file.storageReference !== 'string' ||
    file.storageReference === '' ||
    typeof file.checksumSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(file.checksumSha256) ||
    !positiveInt(size)
  ) {
    throw new RestoreScopeRejected();
  }

  const reverse = [];
  for (const link of links) {
    for (const row of await lookup(link.table, { [link.field]: fileId })) {
      reverse.push({ link, row });
    }
  }
  const { link, row } = one(reverse);
  const requestId = link.table === 'repair_request' ? row.id : row.requestId;
  if (!positiveInt(row.id) || requestId !== Number(file.businessId)) {
    throw new RestoreScopeRejected();
  }
  const request =
    link.table === 'repair_request'
      ? row
      : one(await lookup('repair_request', { id: Number(file.businessId) }));
  if (
    request.id !== Number(file.businessId) ||
    typeof request.requestNo !== 'string' ||
    request.requestNo === '' ||
    !positiveInt(request.ownerOrganizationId) ||
    !positiveInt(request.intakeId) ||
    request.ownerOrganizationId === file.ownerOrganizationId ||
    request.serviceOrganizationId !== file.ownerOrganizationId
  ) {
    throw new RestoreScopeRejected();
  }

  const intake = one(await lookup('repair_request_intake', { id: request.intakeId }));
  if (
    intake.id !== request.intakeId ||
    intake.convertedRequestId !== request.id ||
    intake.customerOrganizationId !== request.ownerOrganizationId ||
    intake.serviceOrganizationId !== request.serviceOrganizationId
  ) {
    throw new RestoreScopeRejected();
  }

  const sha256 = file.checksumSha256.toLowerCase();
  if (!(await verifyBytes(file.storageReference, sha256, size))) {
    throw new RestoreScopeRejected();
  }
  return {
    fileId,
    reference: file.storageReference,
    sha256,
    size,
    owner: file.ownerOrganizationId,
    fileIdentity: fileIdentity(file),
    order: {
      id: Number(file.businessId),
      requestNo: request.requestNo,
      intakeId: request.intakeId,
      owner: request.ownerOrganizationId,
      service: file.ownerOrganizationId,
    },
    edge: { ...link, id: row.id },
  };
}

function candidates(rows: RestoreRows): Set<string> {
  const files = rows.get('stored_file') ?? [];
  const parentIds = new Set((rows.get('repair_request') ?? []).map((row) => String(row.id)));
  const fileIds = new Set(files.map((row) => row.fileId));
  const found = new Set<string>();
  for (const file of files) {
    if (
      file.businessType === StoredFileBusinessType.REPAIR_PROCESS &&
      file.bindingStatus === StoredFileBindingStatus.BOUND &&
      typeof file.businessId === 'string' &&
      !parentIds.has(file.businessId) &&
      validFileId(file.fileId)
    ) {
      found.add(file.fileId);
    }
  }
  for (const link of links) {
    for (const row of rows.get(link.table) ?? []) {
      const id = row[link.field];
      if (validFileId(id) && !fileIds.has(id)) {
        found.add(id);
      }
    }
  }
  return found;
}

function assertOwnerSide(rows: RestoreRows, original: RetainedRepairOriginal): void {
  if ((rows.get('stored_file') ?? []).some((row) => row.fileId === original.fileId)) {
    throw new RestoreScopeRejected();
  }
  const order = one(
    (rows.get('repair_request') ?? []).filter((row) => row.id === original.order.id),
  );
  const edge = one(
    (rows.get(original.edge.table) ?? []).filter((row) => row.id === original.edge.id),
  );
  if (
    order.requestNo !== original.order.requestNo ||
    order.intakeId !== original.order.intakeId ||
    order.ownerOrganizationId !== original.order.owner ||
    order.serviceOrganizationId !== original.order.service ||
    edge[original.edge.field] !== original.fileId ||
    (original.edge.table === 'repair_process_entry' && edge.requestId !== original.order.id)
  ) {
    throw new RestoreScopeRejected();
  }
}

/**
 * Pin only a proven existing relationship. A cannot invent or drop the B reference;
 * B cannot replace a file still used by A. Any missing proof leaves the original
 * fail-closed behavior in place.
 */
export async function planRetainedRepairOriginals(
  organizationId: number,
  source: RestoreRows,
  current: RestoreRows,
  originals: readonly LocalRestoreOriginalFact[],
  lookup: Lookup,
  verifyBytes: VerifyBytes,
): Promise<readonly RetainedRepairOriginal[]> {
  const retained: RetainedRepairOriginal[] = [];
  const references = new Set<string>();
  for (const fileId of new Set([...candidates(source), ...candidates(current)])) {
    const original = await proveLive(fileId, lookup, verifyBytes);
    const facts = originals.filter((fact) => fact.source === 'stored_file:' + fileId);
    if (references.has(original.reference)) {
      throw new RestoreScopeRejected();
    }
    references.add(original.reference);
    if (original.owner === organizationId) {
      for (const rows of [source, current]) {
        const file = one((rows.get('stored_file') ?? []).filter((row) => row.fileId === fileId));
        if (
          fileIdentity(file) !== original.fileIdentity ||
          (rows.get('repair_request') ?? []).some((row) => row.id === original.order.id)
        ) {
          throw new RestoreScopeRejected();
        }
      }
      const fact = one(facts);
      if (
        fact.storage_reference !== original.reference ||
        fact.sha256?.toLowerCase() !== original.sha256
      ) {
        throw new RestoreScopeRejected();
      }
    } else if (original.order.owner === organizationId && facts.length === 0) {
      assertOwnerSide(source, original);
      assertOwnerSide(current, original);
    } else {
      throw new RestoreScopeRejected();
    }
    retained.push(original);
  }
  return retained;
}

export async function verifyRetainedRepairOriginals(
  expected: readonly RetainedRepairOriginal[],
  lookup: Lookup,
  verifyBytes: VerifyBytes,
): Promise<void> {
  for (const original of expected) {
    const current = await proveLive(original.fileId, lookup, verifyBytes);
    if (JSON.stringify(current) !== JSON.stringify(original)) {
      throw new RestoreScopeRejected();
    }
  }
}

export function isRetainedRepairEdge(
  table: string | undefined,
  local: readonly string[],
  remote: readonly string[],
  row: RestoreRow,
  retained: readonly RetainedRepairOriginal[],
): boolean {
  return (
    local.length === 1 &&
    remote.length === 1 &&
    remote[0] === 'fileId' &&
    retained.some(
      (item) =>
        item.edge.table === table &&
        item.edge.id === row.id &&
        item.edge.field === local[0] &&
        row[item.edge.field] === item.fileId &&
        (table !== 'repair_process_entry' || row.requestId === item.order.id),
    )
  );
}
