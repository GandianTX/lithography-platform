import { Inject, Injectable, Optional } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { LOCAL_BACKUP_FAILURE_REASON } from '@core/local-runtime/policy/local-backup-failure-reason';
import {
  TRANSACTION_RUNNER,
  type TransactionRunner,
} from '@src/usecases/common/ports/transaction-runner.contract';

import { LocalRuntimeService } from './local-runtime.service';
import { ProtectedBackupService } from './protected-backup.service';

@Injectable()
export class RestoreProtectionBackupService {
  constructor(
    private readonly runtime: LocalRuntimeService,
    private readonly protectedBackup: ProtectedBackupService,
    @Optional()
    @Inject(TRANSACTION_RUNNER)
    private readonly transactionRunner: TransactionRunner | undefined,
    private readonly logger: PinoLogger,
  ) {}

  async create(input: {
    restoreId?: string;
    organizationId: number;
    installationId: string;
    now: Date;
  }) {
    // Production bootstraps register the global runner. Offline read-only module
    // assembly may omit it, but a write must never proceed without it.
    const transactionRunner = this.transactionRunner;
    if (!transactionRunner) throw new Error('Restore protection transaction runner is unavailable');
    const run = await transactionRunner.run((tx) =>
      this.runtime.insertBackupRun(
        {
          organizationId: input.organizationId,
          installationId: input.installationId,
          triggerType: 'MANUAL',
          startedAt: input.now,
          manifestPath: null,
          manualUploadStatus: 'NOT_REQUIRED',
          manualCleanupStatus: 'NOT_REQUIRED',
        },
        tx,
      ),
    );
    let targetPath: string | undefined;
    const discard = async () => {
      const reason = LOCAL_BACKUP_FAILURE_REASON.PROTECTION_COPY_FAILED;
      try {
        await transactionRunner.run((tx) =>
          this.runtime.finishBackupRun(
            run.id,
            {
              status: 'FAILED',
              finishedAt: new Date(),
              manifestPath: null,
              manifestChecksum: null,
              byteSize: null,
              attachmentCount: null,
              schemaVersion: null,
              errorCode: reason,
              errorMessage: reason,
            },
            tx,
          ),
        );
      } catch (error) {
        this.logger.error({ err: error, runId: run.id }, '恢复保护副本运行收口失败');
      }
      if (targetPath !== undefined) {
        try {
          const result = await this.protectedBackup.discardIncompletePackage({
            targetPath,
            runId: run.id,
          });
          if (!result.packageRemoved || !result.assetRemoved) {
            this.logger.error({ runId: run.id, ...result }, '恢复保护副本清理未完成');
          }
        } catch (error) {
          this.logger.error({ err: error, runId: run.id }, '恢复保护副本清理失败');
        }
      }
    };
    try {
      targetPath = this.protectedBackup.resolvePackageTargetPath(
        input.organizationId,
        'MANUAL',
        input.now,
        run.id,
      );
      const result = await this.protectedBackup.generateProtectedBackup({
        organizationId: input.organizationId,
        runId: run.id,
        targetPath,
        requireRestorable: true,
        now: input.now,
      });
      await transactionRunner.run((tx) =>
        this.runtime.finishBackupRun(
          run.id,
          {
            status: 'SUCCEEDED',
            finishedAt: new Date(),
            manifestPath: result.packagePath,
            manifestChecksum: result.manifestChecksum,
            byteSize: result.byteSize,
            attachmentCount: null,
            schemaVersion: null,
            errorCode: null,
            errorMessage: null,
          },
          tx,
        ),
      );
      return { ...result, discard };
    } catch (error) {
      await discard();
      this.logger.error(
        { err: error, runId: run.id, restoreId: input.restoreId },
        '生成恢复保护副本失败',
      );
      throw error;
    }
  }
}
