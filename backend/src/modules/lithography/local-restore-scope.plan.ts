import {
  BACKUP_TABLE_DESCRIPTORS,
  resolveIntakeScopeOrganization,
  type BackupRestoreTable,
} from '@core/local-runtime/policy/protected-backup.policy';

import {
  StoredFileBindingStatus,
  StoredFileBusinessType,
  StoredFileStatus,
} from '@app-types/models/stored-file.types';

import { MaintenanceAttachmentStatus } from '@app-types/models/maintenance-report.types';

import type { LocalRestoreOriginalFact } from '@usecases/common/ports/local-restore-record-writer.contract';

export type RestoreRow = Record<string, unknown>;
export type RestoreRows = ReadonlyMap<BackupRestoreTable, readonly RestoreRow[]>;
export type RestoreKey = Record<string, string | number>;

export class RestoreScopeRejected extends Error {
  constructor() {
    super('无法证明恢复范围和原件归属完整，请重新生成备份或由管理员核查');
  }
}

export function restoreField(column: string): string {
  return column.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function isKey(value: unknown): value is string | number {
  return (
    (typeof value === 'string' && value !== '') ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  );
}

export function restoreKey(table: BackupRestoreTable, row: RestoreRow): RestoreKey {
  const key: RestoreKey = {};
  for (const column of BACKUP_TABLE_DESCRIPTORS[table].orderColumns ?? ['id']) {
    const field = restoreField(column);
    const value = row[field];
    if (!isKey(value)) {
      throw new RestoreScopeRejected();
    }
    key[field] = value;
  }
  return key;
}

export function restoreIdentity(table: BackupRestoreTable, row: RestoreRow): string {
  return JSON.stringify(Object.values(restoreKey(table, row)).map(String));
}

const originalsTables = [
  'stored_file',
  'reference_document',
  'maintenance_report_attachment',
] as const;
export const RESTORE_ORIGINAL_TABLES: readonly (typeof originalsTables)[number][] = originalsTables;

type IndexedRows = Map<string, Map<string, RestoreRow>>;

function indexRows(rowsByTable: RestoreRows): IndexedRows {
  const tables = new Map<string, Map<string, RestoreRow>>();
  for (const [table, rows] of rowsByTable) {
    const indexed = new Map<string, RestoreRow>();
    for (const row of rows) {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        throw new RestoreScopeRejected();
      }
      const id = restoreIdentity(table, row);
      if (indexed.has(id)) {
        throw new RestoreScopeRejected();
      }
      indexed.set(id, row);
    }
    tables.set(table, indexed);
  }
  return tables;
}

function indexWorkOrdersByIntake(tables: IndexedRows): Map<string, RestoreRow> {
  const workOrders = tables.get('repair_request');
  const workOrderByIntake = new Map<string, RestoreRow>();
  for (const row of workOrders?.values() ?? []) {
    const id = row.intakeId;
    if (id === null) {
      continue;
    }
    if (!isKey(id)) {
      throw new RestoreScopeRejected();
    }
    const key = String(id);
    const intake = tables.get('repair_request_intake')?.get(JSON.stringify([key]));
    if (
      intake === undefined ||
      intake.convertedRequestId !== row.id ||
      workOrderByIntake.has(key)
    ) {
      throw new RestoreScopeRejected();
    }
    workOrderByIntake.set(key, row);
  }

  return workOrderByIntake;
}

function intakeCompany(row: RestoreRow, workOrderByIntake: Map<string, RestoreRow>): number | null {
  const convertedRequestId = row.convertedRequestId;
  if (convertedRequestId !== null && typeof convertedRequestId !== 'number') {
    return null;
  }
  const request = workOrderByIntake.get(String(row.id));
  return resolveIntakeScopeOrganization(
    {
      convertedRequestId,
      serviceOrganizationId:
        typeof row.serviceOrganizationId === 'number' ? row.serviceOrganizationId : null,
    },
    request === undefined || typeof request.id !== 'number'
      ? null
      : {
          id: request.id,
          ownerOrganizationId:
            typeof request.ownerOrganizationId === 'number' ? request.ownerOrganizationId : null,
        },
  );
}

export function assertRestoreRows(
  rowsByTable: RestoreRows,
  organizationId: number,
  installationId: string,
  originals?: readonly LocalRestoreOriginalFact[],
): void {
  const tables = indexRows(rowsByTable);
  const workOrderByIntake = indexWorkOrdersByIntake(tables);
  function belongs(table: BackupRestoreTable, row: RestoreRow): boolean {
    const descriptor = BACKUP_TABLE_DESCRIPTORS[table];
    if (descriptor.scope === 'INTAKE_COMPANY') {
      return intakeCompany(row, workOrderByIntake) === organizationId;
    }
    if (descriptor.scope === 'INSTALLATION_COMPANY') {
      return row.organizationId === organizationId && row.installationId === installationId;
    }
    if (descriptor.scope === 'SERVICE_ORGANIZATION') {
      return row.serviceOrganizationId === organizationId;
    }
    if (descriptor.scope === 'OWNER_ORGANIZATION') {
      return row.ownerOrganizationId === organizationId;
    }
    const parentTable = descriptor.parentTable;
    const parentColumn = descriptor.parentColumn;
    if (
      parentTable === undefined ||
      parentColumn === undefined ||
      parentTable === 'local_backup_run'
    ) {
      return false;
    }
    const parentId = row[restoreField(parentColumn)];
    if (parentId == null && descriptor.scope === 'PARENT_OR_OWNER_ORGANIZATION') {
      return row.ownerOrganizationId === organizationId;
    }
    const parent = isKey(parentId)
      ? tables.get(parentTable)?.get(JSON.stringify([String(parentId)]))
      : undefined;
    return parent !== undefined && belongs(parentTable, parent);
  }
  for (const [table, rows] of rowsByTable) {
    if (rows.some((row) => !belongs(table, row))) {
      throw new RestoreScopeRejected();
    }
  }

  assertStoredFileBindings(tables);
  if (originals !== undefined) {
    assertOriginalManifest(tables, organizationId, originals);
  }
}

function assertStoredFileBindings(tables: IndexedRows): void {
  const workOrders = tables.get('repair_request');
  // The stored-file row's polymorphic binding is not a database FK. For formally
  // bound repair originals, require the corresponding typed business relation too.
  const reportAttachments = [...(tables.get('maintenance_report_attachment')?.values() ?? [])];
  for (const file of tables.get('stored_file')?.values() ?? []) {
    if (file.bindingStatus !== StoredFileBindingStatus.BOUND) {
      continue;
    }
    if (file.businessType === StoredFileBusinessType.REPAIR_REQUEST) {
      const intake = tables
        .get('repair_request_intake')
        ?.get(JSON.stringify([String(file.businessId)]));
      if (intake?.fileId !== file.fileId) {
        throw new RestoreScopeRejected();
      }
    } else if (file.businessType === StoredFileBusinessType.REPAIR_PROCESS) {
      const requestKey = JSON.stringify([String(file.businessId)]);
      const request = workOrders?.get(requestKey);
      const process = [...(tables.get('repair_process_entry')?.values() ?? [])].some(
        (entry) =>
          String(entry.requestId) === String(file.businessId) && entry.fileId === file.fileId,
      );
      if (
        request === undefined ||
        (request.maintenanceAttachmentFileId !== file.fileId && !process)
      ) {
        throw new RestoreScopeRejected();
      }
    } else if (file.businessType === StoredFileBusinessType.MAINTENANCE_REPORT) {
      if (
        !reportAttachments.some(
          (attachment) =>
            String(attachment.reportId) === String(file.businessId) &&
            attachment.fileId === file.fileId,
        )
      ) {
        throw new RestoreScopeRejected();
      }
    } else {
      throw new RestoreScopeRejected();
    }
  }
}

/** Reuse the package-only original check before precheck/acceptance.
 * Live references, retained cross-company repair files and FK closure are still
 * decided under transaction locks by the writer.
 */
export function assertPackageOriginalManifest(
  rows: RestoreRows,
  organizationId: number,
  originals: readonly LocalRestoreOriginalFact[],
): void {
  assertOriginalManifest(indexRows(rows), organizationId, originals);
}

function restoreTimestamp(value: unknown): number {
  return value instanceof Date
    ? value.getTime()
    : typeof value === 'string'
      ? Date.parse(value)
      : NaN;
}

function indexReportAttachmentHistory(tables: IndexedRows) {
  const versions = tables.get('maintenance_report_version');
  const versionsByReport = new Map<unknown, RestoreRow[]>();
  for (const version of versions?.values() ?? []) {
    const group = versionsByReport.get(version.reportId) ?? [];
    group.push(version);
    versionsByReport.set(version.reportId, group);
  }
  const refsByFile = new Map<unknown, RestoreRow[]>();
  for (const row of tables.get('maintenance_report_attachment')?.values() ?? []) {
    const group = refsByFile.get(row.fileId) ?? [];
    group.push(row);
    refsByFile.set(row.fileId, group);
  }
  const frozen = new Set<string>();
  const linked = new Set<string>();
  for (const link of tables.get('maintenance_report_version_attachment')?.values() ?? []) {
    linked.add(String(link.attachmentId));
    if (!isKey(link.versionId) || !isKey(link.attachmentId) || !isKey(link.reportId)) continue;
    const version = versions?.get(JSON.stringify([String(link.versionId)]));
    // Both foreign keys of a frozen link are anchored to the same report.
    if (version?.reportId === link.reportId) {
      frozen.add(JSON.stringify([link.reportId, link.attachmentId]));
    }
  }
  return { frozen, linked, versionsByReport, refsByFile };
}

function isUnfrozenDraftRetirement(
  row: RestoreRow,
  file: RestoreRow,
  report: RestoreRow,
  history: ReturnType<typeof indexReportAttachmentHistory>,
): boolean {
  const uploadedBy = file.uploadedByAccountId;
  const from = restoreTimestamp(row.createdAt);
  const through = restoreTimestamp(row.retiredAt);
  const size = Number(file.byteSize);
  if (
    history.linked.has(String(row.id)) ||
    typeof uploadedBy !== 'number' ||
    !Number.isSafeInteger(uploadedBy) ||
    uploadedBy <= 0 ||
    row.uploadedByAccountId !== uploadedBy ||
    report.maintenanceEngineerAccountId !== uploadedBy ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    Number(row.byteSize) !== size ||
    !Number.isFinite(from) ||
    !Number.isFinite(through) ||
    from > through ||
    history.refsByFile
      .get(file.fileId)
      ?.some(
        (other) =>
          other.reportId !== row.reportId || other.storageReference !== row.storageReference,
      )
  ) {
    return false;
  }

  // No frozen link isn't enough: distinguish a genuinely unfrozen draft attachment
  // from a formerly current attachment with broken history. The complete version
  // sequence must contain no freeze during the attachment's active interval.
  const versions = history.versionsByReport.get(row.reportId) ?? [];
  const count = versions.length;
  if (report.currentVersionNo !== count || (count === 0 && report.status !== 'DRAFT')) {
    return false;
  }
  const seen = new Set<number>();
  return versions.every(({ versionNo, submittedAt }) => {
    if (
      typeof versionNo !== 'number' ||
      !Number.isSafeInteger(versionNo) ||
      versionNo < 1 ||
      versionNo > count ||
      seen.has(versionNo)
    ) {
      return false;
    }
    seen.add(versionNo);
    const frozenAt = restoreTimestamp(submittedAt);
    return Number.isFinite(frozenAt) && (frozenAt < from || frozenAt > through);
  });
}

function hasOriginalDigest(row: RestoreRow): boolean {
  return typeof row.checksumSha256 === 'string' && /^[a-f0-9]{64}$/i.test(row.checksumSha256);
}

function assertOriginalManifest(
  tables: IndexedRows,
  organizationId: number,
  originals: readonly LocalRestoreOriginalFact[],
): void {
  const expected = new Map<string, RestoreRow>();
  const references = new Map<
    string,
    { table: (typeof originalsTables)[number]; row: RestoreRow }[]
  >();
  for (const table of originalsTables) {
    for (const row of tables.get(table)?.values() ?? []) {
      const reference = row.storageReference;
      if (typeof reference !== 'string' || reference === '') {
        continue;
      }
      const consumers = references.get(reference) ?? [];
      consumers.push({ table, row });
      references.set(reference, consumers);
      const id = table === 'stored_file' ? row.fileId : row.id;
      expected.set(table + ':' + String(id), row);
    }
  }
  let indexedHistory: ReturnType<typeof indexReportAttachmentHistory> | undefined;
  for (const consumers of references.values()) {
    if (consumers.length < 2) continue;
    // Exactly one authoritative file, with only attachments of the same report as aliases.
    const files = consumers.filter(({ table }) => table === 'stored_file');
    const file = files[0]?.row;
    const attachments = consumers.filter(({ table }) => table !== 'stored_file');
    const reportId = attachments[0]?.row.reportId;
    const report = tables.get('maintenance_report')?.get(JSON.stringify([String(reportId)]));
    if (
      files.length !== 1 ||
      file?.businessType !== StoredFileBusinessType.MAINTENANCE_REPORT ||
      file.ownerOrganizationId !== organizationId ||
      !isKey(reportId) ||
      report?.ownerOrganizationId !== organizationId ||
      attachments.some(
        ({ table, row }) =>
          table !== 'maintenance_report_attachment' ||
          row.fileId !== file.fileId ||
          row.reportId !== reportId,
      )
    ) {
      throw new RestoreScopeRejected();
    }
    if (
      file.bindingStatus === StoredFileBindingStatus.BOUND &&
      String(file.businessId) === String(reportId)
    ) {
      continue;
    }

    // Replaced files remain RETIRED and TEMPORARY. Prove either a frozen association
    // or a draft retirement, never a temporary upload merely sharing the same path.
    const history = (indexedHistory ??= indexReportAttachmentHistory(tables));
    if (
      file.bindingStatus !== StoredFileBindingStatus.TEMPORARY ||
      file.businessId !== null ||
      file.status !== StoredFileStatus.VALID ||
      !Number.isFinite(restoreTimestamp(file.verifiedAt)) ||
      !hasOriginalDigest(file) ||
      attachments.some(
        ({ row }) =>
          row.status !== MaintenanceAttachmentStatus.RETIRED ||
          !hasOriginalDigest(row) ||
          (!history.frozen.has(JSON.stringify([reportId, row.id])) &&
            !isUnfrozenDraftRetirement(row, file, report, history)),
      )
    ) {
      throw new RestoreScopeRejected();
    }
  }
  for (const original of originals) {
    const row = expected.get(original.source);
    if (
      row === undefined ||
      row.storageReference !== original.storage_reference ||
      (typeof row.checksumSha256 === 'string' &&
        row.checksumSha256.toLowerCase() !== original.sha256?.toLowerCase())
    ) {
      throw new RestoreScopeRejected();
    }
    expected.delete(original.source);
  }
  if (expected.size > 0) {
    throw new RestoreScopeRejected();
  }
}
