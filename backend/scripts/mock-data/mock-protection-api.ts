import {
  assertMockExportDestination,
  buildMockImportConfirmation,
  verifyMockBackupPrecheck,
  verifyMockPackageManifest,
  type PackageResult,
} from './mock-protection-workflow';

type TokenPurpose = 'engineer' | 'administrator';
type Phase = 'manual-backup' | 'restore-precheck' | 'usb-export' | 'usb-check' | 'usb-import';
interface Target {
  origin: string;
  database: string;
  serverUuid: string;
  organizationId: number;
  installationId: string;
}
interface FlowDeps {
  // Compare the live API socket/identity to the approved database, UUID and installation.
  target: () => Promise<Target>;
  token: (who: TokenPurpose) => Promise<string>;
  // Append an exclusive reservation to caller-owned, target-bound private evidence;
  // reject any prior reservation, including an ambiguous prior transport outcome.
  reserve: (step: Phase, target: Target) => Promise<void>;
  fetch?: typeof fetch;
}
type BackupReceipt = {
  backupId: string;
  manifestChecksum: string;
  byteSize: number;
  runId: number;
  organizationId: number;
  status: string;
};
type Raw = Record<string, unknown>;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{1,4}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SHA = /^[a-f0-9]{64}$/;
const FIELDS =
  'import{packageId organizationId manifestChecksum checkStatus status} items{recordUuid versionNo checkResult result}';

function object(value: unknown): Raw {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('数据保护接口响应形态不符');
  return Object.fromEntries(Object.entries(value));
}
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function session(deps: FlowDeps, who: TokenPurpose) {
  const target = await deps.target();
  if (
    !LOOPBACK.test(target.origin) ||
    !/^lithography_(s2[a-z]|s3)_[a-z0-9_]+_test$/.test(target.database) ||
    !UUID.test(target.serverUuid) ||
    !positive(target.organizationId) ||
    !target.installationId
  ) {
    throw new Error('不允许访问未核验的数据保护目标');
  }
  const token = await deps.token(who);
  if (!token || /\s/.test(token)) throw new Error('缺少合规隔离会话');
  async function gql<T>(field: string, query: string, variables: Raw, phase?: Phase): Promise<T> {
    const current = await deps.target();
    if (Object.keys(target).some((k) => Reflect.get(target, k) !== Reflect.get(current, k))) {
      throw new Error('运行目标改变');
    }
    if (phase) await deps.reserve(phase, target);
    const res = await (deps.fetch ?? fetch)(target.origin + '/graphql', {
      method: 'POST',
      redirect: 'error',
      headers: new Headers([
        ['content-type', 'application/json'],
        ['authorization', 'Bearer ' + token],
      ]),
      signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error('数据保护接口失败：HTTP ' + res.status);
    const envelope = object(await res.json());
    if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
      throw new Error('数据保护正式接口拒绝：' + field);
    }
    return object(object(envelope.data)[field]) as T;
  }
  return { target, gql };
}

export async function runMockBackupPrecheck(
  deps: FlowDeps,
  readArtifacts: (
    backupId: string,
  ) => Promise<{ manifest: Buffer; payloadBytes: number; originalCount: number }>,
) {
  const { target, gql } = await session(deps, 'administrator');
  const backup = await gql<BackupReceipt>(
    'startManualLocalBackup',
    'mutation B($org:Int!){startManualLocalBackup(organizationId:$org){backupId manifestChecksum byteSize runId organizationId status}}',
    { org: target.organizationId },
    'manual-backup',
  );
  if (
    backup.status !== 'SUCCEEDED' ||
    backup.organizationId !== target.organizationId ||
    ![backup.runId, backup.byteSize].every(positive) ||
    !backup.backupId ||
    !SHA.test(backup.manifestChecksum)
  ) {
    throw new Error('正式手动备份没有成功回执');
  }
  const detail = await gql<{ record: Raw; originalCount: number }>(
    'localBackupRecord',
    'query D($id:String!){localBackupRecord(backupId:$id){record{backupId organizationId installationId runId localPackageRetained manifestChecksum} originalCount}}',
    { id: backup.backupId },
  );
  const r = detail.record;
  if (
    r.backupId !== backup.backupId ||
    r.organizationId !== target.organizationId ||
    r.installationId !== target.installationId ||
    r.runId !== backup.runId ||
    r.localPackageRetained !== true ||
    r.manifestChecksum !== backup.manifestChecksum ||
    !positive(detail.originalCount)
  ) {
    throw new Error('备份资产读回和安装归属不符');
  }
  const proof = await readArtifacts(backup.backupId);
  verifyMockPackageManifest(proof.manifest, backup.manifestChecksum);
  if (!positive(proof.payloadBytes) || proof.originalCount !== detail.originalCount) {
    throw new Error('实际备份包缺载荷或实际原件');
  }
  const checked = await gql<Parameters<typeof verifyMockBackupPrecheck>[2]>(
    'precheckLocalRestore',
    'mutation P($id:String!){precheckLocalRestore(backupId:$id){outcome targetBackupId targetOrganizationId targetInstallationId manifestChecksum packageReadable fileCount originalCount verifiedFileCount protectionBackupId protectionCreated}}',
    { id: backup.backupId },
    'restore-precheck',
  );
  verifyMockBackupPrecheck(backup, target.installationId, checked);
  return {
    backupId: backup.backupId,
    manifestChecksum: backup.manifestChecksum,
    verifiedFileCount: checked.verifiedFileCount,
  };
}

export async function exportMockUsbPackage(
  deps: FlowDeps,
  plan: { privateRoot: string; name: string; reportId: number },
  readArtifacts: (directory: string) => Promise<{ manifest: Buffer; originalCount: number }>,
) {
  const { target, gql } = await session(deps, 'engineer');
  const path = assertMockExportDestination(plan.privateRoot, plan.name);
  if (!positive(plan.reportId)) throw new Error('未指定已验证的正式维修报告');
  const receipt = await gql<{
    packageId: string;
    packagePath: string;
    organizationId: number;
    manifestChecksum: string;
    itemExported: number;
    itemFailed: number;
    items: Array<{ recordId: number; recordUuid: string; versionNo: number; outcome: string }>;
  }>(
    'exportRecordPackage',
    'mutation X($p:String!,$ids:[Int!]!){exportRecordPackage(targetPath:$p,resourceType:MAINTENANCE_REPORT,recordIds:$ids){packageId packagePath organizationId manifestChecksum itemExported itemFailed items{recordId recordUuid versionNo outcome}}}',
    { p: path, ids: [plan.reportId] },
    'usb-export',
  );
  const item = receipt.items?.[0];
  if (
    receipt.packagePath !== path ||
    receipt.organizationId !== target.organizationId ||
    !receipt.packageId ||
    JSON.stringify([receipt.itemExported, receipt.itemFailed, receipt.items?.length]) !==
      '[1,0,1]' ||
    item?.recordId !== plan.reportId ||
    item.outcome !== 'EXPORTED' ||
    !item.recordUuid ||
    !positive(item.versionNo)
  ) {
    throw new Error('实际导出回执不符');
  }
  const proof = await readArtifacts(path);
  verifyMockPackageManifest(proof.manifest, receipt.manifestChecksum);
  if (!positive(proof.originalCount)) throw new Error('导出缺少实际原件');
  return {
    packageId: receipt.packageId,
    packagePath: path,
    manifestChecksum: receipt.manifestChecksum,
    recordUuid: item.recordUuid,
    versionNo: item.versionNo,
    sourceServerUuid: target.serverUuid,
  };
}

export async function importMockUsbPackage(
  deps: FlowDeps,
  pack: Awaited<ReturnType<typeof exportMockUsbPackage>>,
  readManifest: () => Promise<Buffer>,
  verifyActualReadback: (identity: { recordUuid: string; versionNo: number }) => Promise<boolean>,
) {
  const { target, gql } = await session(deps, 'engineer');
  if (target.serverUuid === pack.sourceServerUuid) throw new Error('导入必须使用单独隔离目标实例');
  verifyMockPackageManifest(await readManifest(), pack.manifestChecksum);
  const checked = await gql<PackageResult>(
    'checkRecordPackage',
    'mutation C($p:String!){checkRecordPackage(packagePath:$p){' + FIELDS + '}}',
    { p: pack.packagePath },
    'usb-check',
  );
  const item = checked.items?.[0];
  if (
    checked.items?.length !== 1 ||
    item?.recordUuid !== pack.recordUuid ||
    item.versionNo !== pack.versionNo
  )
    throw new Error('预检条目与实际导出不符');
  const confirm = buildMockImportConfirmation(
    pack.packagePath,
    pack,
    checked,
    target.organizationId,
    await readManifest(),
  );
  await gql<PackageResult>(
    'importRecordPackage',
    'mutation I($packageId:String!,$packagePath:String!,$manifestChecksum:String!){importRecordPackage(packageId:$packageId,packagePath:$packagePath,manifestChecksum:$manifestChecksum){' +
      FIELDS +
      '}}',
    confirm,
    'usb-import',
  );
  const actual = await gql<PackageResult>(
    'recordPackageResult',
    'query R($id:String!){recordPackageResult(packageId:$id){' + FIELDS + '}}',
    { id: pack.packageId },
  );
  const expectedBatch = [pack.packageId, target.organizationId, pack.manifestChecksum, 'SUCCEEDED'];
  const batch = actual.import;
  const expectedItem = [pack.recordUuid, pack.versionNo, 'SUCCEEDED'];
  if (
    JSON.stringify([
      batch.packageId,
      batch.organizationId,
      batch.manifestChecksum,
      batch.status,
    ]) !== JSON.stringify(expectedBatch) ||
    JSON.stringify(
      actual.items.map(({ recordUuid, versionNo, result }) => [recordUuid, versionNo, result]),
    ) !== JSON.stringify([expectedItem]) ||
    !(await verifyActualReadback({ recordUuid: pack.recordUuid, versionNo: pack.versionNo }))
  ) {
    throw new Error('正式导入未确认成功并读回');
  }
  return { packageId: pack.packageId, recordUuid: pack.recordUuid, versionNo: pack.versionNo };
}
