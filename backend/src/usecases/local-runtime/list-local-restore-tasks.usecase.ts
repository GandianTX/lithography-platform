import type { UsecaseSession } from '@app-types/auth/session.types';
import {
  DomainError,
  LOCAL_RUNTIME_ERROR,
  PERMISSION_ERROR,
} from '@core/common/errors/domain-error';
import {
  assertLocalRuntimeAdminLevel,
  assertLocalRuntimeAdministrator,
} from '@core/local-runtime/policy/local-runtime-viewer-scope.policy';
import { Injectable } from '@nestjs/common';
import { LocalRuntimeQueryService } from '@src/modules/lithography/queries/local-runtime.query.service';
import {
  LocalRestoreTasksQueryService,
  type LocalRestoreTaskPage,
} from '@src/modules/lithography/queries/local-restore-tasks.query.service';

import { LocalRuntimeScopeResolver } from './local-runtime-scope.resolver';

@Injectable()
export class ListLocalRestoreTasksUsecase {
  constructor(
    private readonly scopeResolver: LocalRuntimeScopeResolver,
    private readonly localRuntimeQueryService: LocalRuntimeQueryService,
    private readonly restoreTasksQueryService: LocalRestoreTasksQueryService,
  ) {}

  async execute(input: {
    session: UsecaseSession;
    organizationId?: number;
    restoreId?: string;
    offset?: number;
  }): Promise<LocalRestoreTaskPage> {
    const scope = await this.scopeResolver.resolve(input.session);
    assertLocalRuntimeAdministrator(scope);
    const level = assertLocalRuntimeAdminLevel(scope);
    if (
      level === 2 &&
      (scope.organizationId === null ||
        (input.organizationId !== undefined && input.organizationId !== scope.organizationId))
    ) {
      throw new DomainError(PERMISSION_ERROR.INSUFFICIENT_PERMISSIONS, '只能查看本公司的恢复任务');
    }
    const organizationId = level === 2 ? scope.organizationId : input.organizationId;
    if (
      typeof organizationId !== 'number' ||
      !Number.isSafeInteger(organizationId) ||
      organizationId <= 0
    ) {
      throw new DomainError(LOCAL_RUNTIME_ERROR.INVALID_PARAMS, '请选择恢复任务所属公司');
    }
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new DomainError(LOCAL_RUNTIME_ERROR.INVALID_PARAMS, '恢复任务偏移量无效');
    }
    const installation = await this.localRuntimeQueryService.readInstallation();
    if (!installation) return { items: [], hasMore: false };
    return this.restoreTasksQueryService.list(
      installation.installationId,
      organizationId,
      input.restoreId,
      offset,
    );
  }
}
