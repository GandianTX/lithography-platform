// src/usecases/ai-conversation/dispatch-ai-question.usecase.ts

import { IdentityTypeEnum } from '@app-types/models/account.types';
import { RepairRequestMaintenanceQueryService } from '@src/modules/lithography/queries/repair-request-maintenance.query.service';
import { Optional, Inject, Injectable, Logger } from '@nestjs/common';

import type { UsecaseSession } from '@app-types/auth/session.types';
import type { PersistenceTransactionContext } from '@app-types/common/transaction.types';
import { AiConversationDispatchStatus } from '@app-types/models/ai-conversation.types';
import { enabledEngineerAnimationContext } from '@src/core/ai/ai-conversation-animation.policy';
import {
  AI_CONVERSATION_EXECUTION_LOOKUP,
  type AiConversationExecutionLookupPort,
} from '@src/usecases/common/ports/ai-conversation-execution.contract';
import {
  buildAiConversationRequest,
  type AiConversationRequestEnvelope,
} from '@src/core/ai/ai-conversation-request.policy';
import { AI_CONVERSATION_ERROR, DomainError } from '@src/core/common/errors/domain-error';
import { AiConversationService } from '@src/modules/lithography/ai-conversation.service';
import { AiConversationQueryService } from '@src/modules/lithography/queries/ai-conversation.query.service';

import {
  AI_WORKFLOW_ADMISSION_PORT,
  type AiWorkflowAdmissionPort,
  type AiWorkflowAdmissionPrepareResult,
} from '@src/usecases/common/ports/ai-workflow-admission.contract';

import {
  AI_CONVERSATION_DISPATCH_OPTIONS,
  type AiConversationDispatchOptions,
} from '@src/infrastructure/ai/conversation/ai-conversation-dispatch.options';
import {
  AI_CONVERSATION_REPLY_WORKFLOW_TYPE,
  type AiConversationDispatchResult,
} from './ai-conversation-dispatch.types';

export interface DispatchAcceptedQuestionInput {
  readonly session: UsecaseSession;
  readonly conversationId: number;
  readonly questionUuid: string;
  readonly questionText: string;
  readonly turnNo: number;
  readonly messageSeq: number;
  readonly contentVersion: number;
  readonly stage: number | null;
  readonly retry?: boolean;
}

/**
 * 受理后的工作流派发用例（S2／Q01／B2）。
 *
 * 拆成两步，避免「先提交 PENDING、再创建执行」之间出现无执行事实的窗口：
 *
 * 1. `prepareWithinTransaction`：与问题／分析记录同一个数据库事务内，
 *    用受理那一刻的事实组装请求信封并落下 `ADMISSION_WAITING` 待准入事实；
 * 2. `admitPrepared`：事务提交后只做投递；投递失败时数据库事实仍在，
 *    由正式 housekeeping 恢复，不再把本轮判成失败。
 */
@Injectable()
export class DispatchAiQuestionUsecase {
  private readonly logger = new Logger(DispatchAiQuestionUsecase.name);

  constructor(
    private readonly aiConversationService: AiConversationService,
    private readonly aiConversationQueryService: AiConversationQueryService,
    @Inject(AI_WORKFLOW_ADMISSION_PORT)
    private readonly workflowAdmission: AiWorkflowAdmissionPort,
    @Inject(AI_CONVERSATION_DISPATCH_OPTIONS)
    private readonly dispatchOptions: AiConversationDispatchOptions,
    @Optional() private readonly maintenanceQuery?: RepairRequestMaintenanceQueryService,
    @Optional()
    @Inject(AI_CONVERSATION_EXECUTION_LOOKUP)
    private readonly executionLookup?: AiConversationExecutionLookupPort,
  ) {}

  /**
   * 受理事务内准备执行事实。
   *
   * 必须由调用方在自己的事务内调用：任一步失败都要让问题／分析整体回滚（B2）。
   */
  async prepareWithinTransaction(
    input: DispatchAcceptedQuestionInput,
    transactionContext: PersistenceTransactionContext,
  ): Promise<AiWorkflowAdmissionPrepareResult> {
    const conversation = await this.aiConversationService.findConversationById(
      input.conversationId,
      transactionContext,
    );
    if (!conversation) {
      throw new DomainError(AI_CONVERSATION_ERROR.NOT_FOUND, 'AI 会话不存在，无法受理本轮', {
        conversationId: input.conversationId,
      });
    }

    const prior =
      input.retry && this.executionLookup
        ? await this.executionLookup.findLatestExecutionByBizTarget({
            workflowType: AI_CONVERSATION_REPLY_WORKFLOW_TYPE,
            bizType: 'ai_conversation',
            bizSubKey: input.questionUuid,
            transactionContext,
          })
        : null;
    const snapshot = prior?.inputPayload as
      | {
          conversationId?: number;
          questionUuid?: string;
          request?: AiConversationRequestEnvelope;
          model?: string;
          provider?: string | null;
        }
      | undefined;
    if (
      input.retry &&
      (snapshot?.conversationId !== input.conversationId ||
        snapshot?.questionUuid !== input.questionUuid ||
        snapshot.request?.requestId !== input.questionUuid ||
        (snapshot.request.schemaVersion !== 1 && snapshot.request.schemaVersion !== 2))
    ) {
      throw new DomainError(
        AI_CONVERSATION_ERROR.RETRY_NOT_ALLOWED,
        '原请求快照不可用，无法安全重试',
      );
    }
    const model = snapshot?.model ?? this.dispatchOptions.model;
    const provider = snapshot ? (snapshot.provider ?? null) : this.dispatchOptions.provider;

    const requestPayload =
      snapshot?.request ??
      (await this.buildNewRequest(input, conversation.requestId, transactionContext));

    return await this.workflowAdmission.prepareInTransaction(
      {
        workflowType: AI_CONVERSATION_REPLY_WORKFLOW_TYPE,
        workflowDedupKey: `ai_conversation_reply:${input.conversationId}:${input.questionUuid}`,
        inputPayload: {
          conversationId: input.conversationId,
          questionUuid: input.questionUuid,
          turnNo: input.turnNo,
          contentVersion: input.contentVersion,
          request: requestPayload,
          provider,
          model,
        },
        bizType: 'ai_conversation',
        bizKey: `conversation:${input.conversationId}`,
        bizSubKey: input.questionUuid,
        source: 'user_action',
        actorAccountId: input.session.accountId,
        actorActiveRole: input.session.activeRole ?? null,
        provider,
        model,
      },
      transactionContext,
    );
  }

  private async buildNewRequest(
    input: DispatchAcceptedQuestionInput,
    requestId: number | null,
    transactionContext: PersistenceTransactionContext,
  ) {
    const [history, equipmentModelCode] = await Promise.all([
      this.aiConversationService.listHistoryBeforeSeq(
        { conversationId: input.conversationId, messageSeq: input.messageSeq },
        transactionContext,
      ),
      this.aiConversationQueryService.findEquipmentModelCodeByRequestId(requestId),
    ]);

    const engineer =
      input.session.activeRole === IdentityTypeEnum.ENGINEER &&
      input.session.roles.includes(IdentityTypeEnum.ENGINEER);
    const schemaVersion = this.dispatchOptions.protocolVersion ?? 1;
    const enabledContext = enabledEngineerAnimationContext(
      engineer,
      this.dispatchOptions.animationPilotEnabled ? 'true' : undefined,
    );
    const fault =
      engineer && requestId !== null
        ? await this.maintenanceQuery?.findInitialFaultTechnicalFacts(requestId, transactionContext)
        : null;
    const animationContext =
      schemaVersion === 2
        ? enabledContext
          ? { catalogVersion: enabledContext.catalogVersion }
          : undefined
        : enabledContext && requestId !== null && this.maintenanceQuery
          ? {
              ...enabledContext,
              observations: await this.maintenanceQuery.listVerifiedAnimationObservations(
                requestId,
                transactionContext,
              ),
            }
          : enabledContext;
    return buildAiConversationRequest({
      schemaVersion,
      ...(animationContext ? { animationContext } : {}),
      fault,
      questionUuid: input.questionUuid,
      question: input.questionText,
      history,
      mode: requestId === null ? 'INDEPENDENT' : 'WORK_ORDER',
      equipmentModelCode,
      stage: input.stage,
    });
  }

  /**
   * 事务提交后投递已准备的执行。
   *
   * 投递失败不再写失败态：数据库中的 `ADMISSION_WAITING`／`QUEUED` 事实由
   * housekeeping 重投，界面按「延迟」处理而不是让用户重试（Q01／B2）。
   */
  async admitPrepared(input: {
    readonly workflowId: string;
  }): Promise<AiConversationDispatchResult> {
    try {
      const result = await this.workflowAdmission.admitExisting({ workflowId: input.workflowId });
      const status: AiConversationDispatchStatus =
        result.status === 'QUEUED' || result.status === 'STALE_QUEUED'
          ? AiConversationDispatchStatus.QUEUED
          : // ADMISSION_WAITING / EXISTING_ACTIVE / CONFLICT：执行事实已在库内，等待重投
            AiConversationDispatchStatus.DEFERRED;
      return { status, workflowId: result.workflowId, jobId: result.jobId };
    } catch (error) {
      this.logger.warn(
        {
          workflowId: input.workflowId,
          error: error instanceof Error ? error.message.slice(0, 200) : 'admission_error',
        },
        'AI 对话投递异常，已保留待准入事实等待正式调度恢复',
      );
      return {
        status: AiConversationDispatchStatus.DEFERRED,
        workflowId: input.workflowId,
        jobId: null,
      };
    }
  }
}
