// src/usecases/local-runtime/local-runtime-usecases.module.ts

import { AccountInstallerModule } from '@src/modules/account/account-installer.module';
import { LithographyModule } from '@src/modules/lithography/lithography.module';
import { LocalRuntimeStorageModule } from '@src/infrastructure/file-storage/local-runtime-storage.module';
import { LocalBackupCloudModule } from '@src/infrastructure/cloud/local-backup-cloud.module';
import { Module } from '@nestjs/common';
import { ListLocalRestoreTasksUsecase } from './list-local-restore-tasks.usecase';
import { LoggerModule } from '@src/infrastructure/logger/logger.module';
import { CompleteLocalUploadUsecase } from './complete-local-upload.usecase';
import { EnqueueLocalUploadUsecase } from './enqueue-local-upload.usecase';
import { DispatchBusinessSyncTasksUsecase } from './dispatch-business-sync-tasks.usecase';
import { EnqueueSourceRecordSyncUsecase } from './enqueue-source-record-sync.usecase';
import { ReconcileBusinessSyncTasksUsecase } from './reconcile-business-sync-tasks.usecase';
import { FailLocalUploadUsecase } from './fail-local-upload.usecase';
import { FinishLocalBackupUsecase } from './finish-local-backup.usecase';
import { GetLocalRuntimeSettingsUsecase } from './get-local-runtime-settings.usecase';
import { GetLocalRuntimeStatusUsecase } from './get-local-runtime-status.usecase';
import { MaintenanceReportSyncStatusReaderAdapter } from '@src/infrastructure/sync/task09-maintenance-report-sync-status-reader';
import { LocalRestoreExecutionCapabilityProbe } from '@src/modules/lithography/local-restore-execution-capability.probe';
import { ListLocalBackupRunsUsecase } from './list-local-backup-runs.usecase';
import { ListLocalUploadTasksUsecase } from './list-local-upload-tasks.usecase';
import { LocalRuntimeScopeResolver } from './local-runtime-scope.resolver';
import { GetSyncConflictUsecase } from './get-sync-conflict.usecase';
import { ListSyncConflictsUsecase } from './list-sync-conflicts.usecase';
import { SyncConflictAccessResolver } from './sync-conflict-access.resolver';
import { RenewMyLocalAuthorizationUsecase } from './renew-my-local-authorization.usecase';
import {
  CheckRecordPackageUsecase,
  GetRecordPackageResultUsecase,
} from './check-record-package.usecase';
import { ImportRecordPackageUsecase } from './import-record-package.usecase';
import { UpdateLocalBackupPlanUsecase } from './update-local-backup-plan.usecase';
import { AcceptLocalRestoreUsecase } from './accept-local-restore.usecase';
import { ExecuteLocalRestoreUsecase } from './execute-local-restore.usecase';
import { ForceReleaseLocalRestoreIncidentUsecase } from './force-release-local-restore-incident.usecase';
import {
  DownloadLocalBackupCloudPackageUsecase,
  ListLocalBackupCloudPackagesUsecase,
} from './local-backup-cloud-packages.usecase';
import { RecordPackageOriginalStagingService } from './record-package-original-staging.service';
import { ExportRecordPackageUsecase } from './export-record-package.usecase';
import { GetLocalBackupRecordUsecase } from './get-local-backup-record.usecase';
import { GetLocalBackupSettingsUsecase } from './get-local-backup-settings.usecase';
import { ListLocalBackupRecordsUsecase } from './list-local-backup-records.usecase';
import { StartManualLocalBackupUsecase } from './start-manual-local-backup.usecase';
import { PrecheckLocalRestoreUsecase } from './precheck-local-restore.usecase';
import { CleanupLocalBackupPackagesUsecase } from './cleanup-local-backup-packages.usecase';
import { GetLocalRestoreCapabilityUsecase } from './get-local-restore-capability.usecase';
import { ResolveSyncConflictUsecase } from './resolve-sync-conflict.usecase';
import { StartLocalBackupUsecase } from './start-local-backup.usecase';
import { StartLocalUploadAttemptUsecase } from './start-local-upload-attempt.usecase';
import { UpdateLocalRuntimeSettingsUsecase } from './update-local-runtime-settings.usecase';
import { QuerySyncStatusesUsecase } from './query-sync-statuses.usecase';
import { LOCAL_SYNC_STATUS_READER } from '@src/usecases/common/ports/local-sync-status-reader.contract';
import { RESTORE_EXECUTION_CAPABILITY } from '@src/usecases/common/ports/restore-execution-capability.contract';
import { SYNC_STATUS_QUERY } from './sync-status.contract';

/**
 * 本地运行数据用例装配（任务 09 S1 起）。
 *
 * 读侧（运行状态、设置、清单）按 1 级/2 级/工程师本公司口径鉴权；
 * 上传/备份运行的登记用例仍是本地代理与调度器的内部入口，不经用户 Session，
 * 真实接收端接入前不暴露 GraphQL（S2/S3 另建显式内部通道）。
 */
@Module({
  imports: [
    LithographyModule,
    AccountInstallerModule,
    LocalRuntimeStorageModule,
    // 云备份服务生产适配：未配置地址/凭据时不注册端口（调用方按「云服务未接入」失败关闭）
    LocalBackupCloudModule,
    // 原始异常只进服务端日志（对外只给受控原因码）→ 用例需要 PinoLogger
    LoggerModule,
  ],
  providers: [
    LocalRuntimeScopeResolver,
    GetLocalRuntimeStatusUsecase,
    GetLocalRuntimeSettingsUsecase,
    UpdateLocalRuntimeSettingsUsecase,
    EnqueueLocalUploadUsecase,
    EnqueueSourceRecordSyncUsecase,
    ReconcileBusinessSyncTasksUsecase,
    DispatchBusinessSyncTasksUsecase,
    StartLocalUploadAttemptUsecase,
    CompleteLocalUploadUsecase,
    FailLocalUploadUsecase,
    StartLocalBackupUsecase,
    FinishLocalBackupUsecase,
    ListLocalUploadTasksUsecase,
    ListLocalBackupRunsUsecase,
    GetSyncConflictUsecase,
    ListSyncConflictsUsecase,
    SyncConflictAccessResolver,
    ResolveSyncConflictUsecase,
    RenewMyLocalAuthorizationUsecase,
    CheckRecordPackageUsecase,
    GetRecordPackageResultUsecase,
    ImportRecordPackageUsecase,
    UpdateLocalBackupPlanUsecase,
    AcceptLocalRestoreUsecase,
    ExecuteLocalRestoreUsecase,
    ForceReleaseLocalRestoreIncidentUsecase,
    ListLocalBackupCloudPackagesUsecase,
    ListLocalRestoreTasksUsecase,
    DownloadLocalBackupCloudPackageUsecase,
    RecordPackageOriginalStagingService,
    ExportRecordPackageUsecase,
    ListLocalBackupRecordsUsecase,
    GetLocalBackupRecordUsecase,
    GetLocalBackupSettingsUsecase,
    StartManualLocalBackupUsecase,
    PrecheckLocalRestoreUsecase,
    CleanupLocalBackupPackagesUsecase,
    GetLocalRestoreCapabilityUsecase,
    QuerySyncStatusesUsecase,
    // 任务 07 装配方消费的窄边界：本机真实实现（未装配任务 09 时由 07 侧默认适配器返回 NOT_CONNECTED）
    { provide: SYNC_STATUS_QUERY, useExisting: QuerySyncStatusesUsecase },
    // 任务 09 → 任务 07 的同步状态真实实现：以中性令牌暴露，供任务 07 侧调用期查找
    MaintenanceReportSyncStatusReaderAdapter,
    {
      provide: LOCAL_SYNC_STATUS_READER,
      useExisting: MaintenanceReportSyncStatusReaderAdapter,
    },
    // 恢复执行能力的真实探测（review 遗留 L1）：此前该端口无 provider，
    // 能力查询恒报「不可用」，与实际可用的执行链自相矛盾。
    {
      provide: RESTORE_EXECUTION_CAPABILITY,
      useExisting: LocalRestoreExecutionCapabilityProbe,
    },
  ],
  exports: [
    LocalRuntimeScopeResolver,
    GetLocalRuntimeStatusUsecase,
    GetLocalRuntimeSettingsUsecase,
    UpdateLocalRuntimeSettingsUsecase,
    EnqueueLocalUploadUsecase,
    EnqueueSourceRecordSyncUsecase,
    ReconcileBusinessSyncTasksUsecase,
    DispatchBusinessSyncTasksUsecase,
    StartLocalUploadAttemptUsecase,
    CompleteLocalUploadUsecase,
    FailLocalUploadUsecase,
    StartLocalBackupUsecase,
    FinishLocalBackupUsecase,
    ListLocalUploadTasksUsecase,
    ListLocalBackupRunsUsecase,
    GetSyncConflictUsecase,
    ListSyncConflictsUsecase,
    SyncConflictAccessResolver,
    ResolveSyncConflictUsecase,
    RenewMyLocalAuthorizationUsecase,
    CheckRecordPackageUsecase,
    GetRecordPackageResultUsecase,
    ImportRecordPackageUsecase,
    UpdateLocalBackupPlanUsecase,
    AcceptLocalRestoreUsecase,
    ExecuteLocalRestoreUsecase,
    ForceReleaseLocalRestoreIncidentUsecase,
    ListLocalBackupCloudPackagesUsecase,
    ListLocalRestoreTasksUsecase,
    DownloadLocalBackupCloudPackageUsecase,
    RecordPackageOriginalStagingService,
    ExportRecordPackageUsecase,
    ListLocalBackupRecordsUsecase,
    GetLocalBackupRecordUsecase,
    GetLocalBackupSettingsUsecase,
    StartManualLocalBackupUsecase,
    PrecheckLocalRestoreUsecase,
    CleanupLocalBackupPackagesUsecase,
    GetLocalRestoreCapabilityUsecase,
    QuerySyncStatusesUsecase,
    SYNC_STATUS_QUERY,
  ],
})
export class LocalRuntimeUsecasesModule {}
