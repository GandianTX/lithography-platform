// src/usecases/ai-worker/ai-conversation-reply-workflow.handler.spec.ts
/// <reference types="jest" />

import type { PersistenceTransactionContext } from '@app-types/common/transaction.types';
import { AiMessageAnalysisStatus } from '@app-types/models/ai-conversation.types';
import type { AiConversationRequestEnvelope } from '@src/core/ai/ai-conversation-request.policy';
import type { RepairRequestMaintenanceQueryService } from '@src/modules/lithography/queries/repair-request-maintenance.query.service';
import type { RepairRequestQueryService } from '@src/modules/lithography/queries/repair-request.query.service';
import type { TrustedOrganizationContextQueryService } from '@src/modules/lithography/queries/trusted-organization-context.query.service';
import type { AiConversationService } from '@src/modules/lithography/ai-conversation.service';
import type { AiWorkflowContextView } from '@src/modules/ai-workflow-context/ai-workflow-context.types';
import type { TransactionRunner } from '@src/usecases/common/ports/transaction-runner.contract';

import { AiConversationReplyWorkflowHandler } from './ai-conversation-reply-workflow.handler';

const QUESTION_UUID = '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b';

const REQUEST: AiConversationRequestEnvelope = {
  schemaVersion: 1,
  requestId: QUESTION_UUID,
  sceneId: 'LITHO_WORKFLOW_V1',
  question: '对准偏差如何排查？',
  history: [],
  context: { mode: 'INDEPENDENT', equipmentModelCode: null, stage: 2, fault: null },
};

const CONTEXT: AiWorkflowContextView = {
  workflowId: 'wf-1',
  workflowType: 'ai_conversation_reply',
  traceId: 'trace-1',
  status: 'PROCESSING',
  provider: null,
  model: 'qwen-plus',
  jobId: 'job-1',
  queueName: 'ai-workflow',
  jobName: 'workflow',
  actorAccountId: 10,
  actorActiveRole: 'ENGINEER',
  source: 'user_action',
  bizType: 'ai_conversation',
  bizKey: 'conversation:7',
  bizSubKey: QUESTION_UUID,
  attemptCount: 1,
  maxAttempts: 3,
  nextEnqueueAt: null,
  admissionExpiresAt: null,
  admissionReason: null,
  processingExpiresAt: null,
  errorCode: null,
  errorMessage: null,
  createdAt: new Date('2026-11-18T10:00:00.000Z'),
  updatedAt: new Date('2026-11-18T10:00:00.000Z'),
} as unknown as AiWorkflowContextView;

const INVOCATION_OK = {
  text: '建议先核对取板台状态。',
  visualization: {
    sceneId: 'LITHO_WORKFLOW_V1',
    stage: 2,
    parts: [{ partId: 'reticle_arm', display: 'HIGHLIGHT' }],
  },
  visualizationDegraded: false,
  provider: 'mock',
  model: 'qwen-plus',
  providerJobId: 'p-1',
  providerRequestId: null,
  generateResult: null,
  devFixture: true,
};

describe('AiConversationReplyWorkflowHandler recorded-check revalidation', () => {
  const transactionContext = Symbol('tx') as unknown as PersistenceTransactionContext;

  let aiConversationService: Record<string, jest.Mock>;
  let modelInvoker: { invoke: jest.Mock };
  let visualizationStore: { save: jest.Mock; load: jest.Mock; saveAnimation: jest.Mock };
  let transactionRunner: TransactionRunner;
  let executionLookup: {
    findActiveExecutionByBizTarget: jest.Mock;
    findLatestExecutionByBizTarget: jest.Mock;
    listTerminalExecutionsSince: jest.Mock;
  };
  let handler: AiConversationReplyWorkflowHandler;

  beforeEach(() => {
    aiConversationService = {
      findAnalysisByQuestion: jest.fn(),
      lockConversationForWrite: jest
        .fn()
        .mockResolvedValue({ id: 7, status: 'ACTIVE', contentVersion: 2 }),
      getSequenceFacts: jest.fn().mockResolvedValue({ maxMessageSeq: 5, maxTurnNo: 1 }),
      bumpContentVersion: jest.fn().mockResolvedValue(3),
      insertAnswerMessage: jest.fn(),
      completeAnalysis: jest.fn().mockResolvedValue(true),
      markAnalysisFailed: jest.fn().mockResolvedValue(true),
    };
    modelInvoker = { invoke: jest.fn().mockResolvedValue({ ...INVOCATION_OK }) };
    visualizationStore = {
      save: jest.fn().mockResolvedValue(true),
      load: jest.fn(),
      saveAnimation: jest.fn().mockResolvedValue(true),
    };
    transactionRunner = {
      run: jest.fn(async (work: (context: PersistenceTransactionContext) => Promise<unknown>) =>
        work(transactionContext),
      ),
    } as unknown as TransactionRunner;

    // 默认：本执行即当前执行；F04 反例再覆盖为更新的执行
    executionLookup = {
      findActiveExecutionByBizTarget: jest.fn().mockResolvedValue({
        workflowId: CONTEXT.workflowId,
        status: 'PROCESSING',
        jobId: 'job-1',
        nextEnqueueAt: null,
        admissionExpiresAt: null,
      }),
      // handler 只用活动执行判定；最近执行读取与终态扫描由 Worker 侧收敛使用
      findLatestExecutionByBizTarget: jest.fn().mockResolvedValue(null),
      listTerminalExecutionsSince: jest.fn().mockResolvedValue([]),
    };

    handler = new AiConversationReplyWorkflowHandler(
      aiConversationService as unknown as AiConversationService,
      modelInvoker,
      visualizationStore,
      transactionRunner,
      executionLookup,
    );
  });

  const payload = (overrides: Record<string, unknown> = {}) => ({
    conversationId: 7,
    questionUuid: QUESTION_UUID,
    turnNo: 1,
    contentVersion: 2,
    request: REQUEST,
    provider: null,
    model: 'qwen-plus',
    ...overrides,
  });

  const analysis = (overrides: Record<string, unknown> = {}) => ({
    questionUuid: QUESTION_UUID,
    conversationId: 7,
    questionMessageId: 1,
    answerMessageId: null,
    status: AiMessageAnalysisStatus.PENDING,
    failureReason: null,
    contentVersion: 2,
    savedAt: new Date(),
    completedAt: null,
    ...overrides,
  });

  it.each(['before-model', 'during-model'] as const)(
    'retains the answer but rejects withdrawn checks %s',
    async (when) => {
      const observation = {
        id: 'repair-check-17-100',
        partId: 'wafer_stage',
        checkCode: 'TRAVEL',
        outcome: 'FAULT',
        text: '行程实测故障',
      } as const;
      const request = {
        ...REQUEST,
        context: { ...REQUEST.context, mode: 'WORK_ORDER' },
        animationContext: { catalogVersion: 'LITHO_PARTS_V1', observations: [observation] },
      } as const;
      const list = jest
        .fn()
        .mockResolvedValueOnce(when === 'before-model' ? [] : [observation])
        .mockResolvedValue([]);
      handler = new AiConversationReplyWorkflowHandler(
        aiConversationService as unknown as AiConversationService,
        modelInvoker,
        visualizationStore,
        transactionRunner,
        executionLookup,
        {
          listVerifiedAnimationObservations: list,
        } as unknown as RepairRequestMaintenanceQueryService,
        {
          findAssociationTarget: jest
            .fn()
            .mockResolvedValue({ deletedAt: null, trustedServiceOrganizationId: 4 }),
        } as unknown as RepairRequestQueryService,
        {
          resolveForAccount: jest
            .fn()
            .mockResolvedValue({ organizationId: 4, memberRole: 'ENGINEER' }),
        } as unknown as TrustedOrganizationContextQueryService,
      );
      aiConversationService.findAnalysisByQuestion.mockResolvedValue(analysis());
      aiConversationService.lockConversationForWrite.mockResolvedValue({
        id: 7,
        status: 'ACTIVE',
        contentVersion: 2,
        requestId: 20,
        engineerAccountId: 10,
        ownerOrganizationId: 4,
      });
      aiConversationService.insertAnswerMessage.mockResolvedValue({ id: 42, messageSeq: 6 });
      modelInvoker.invoke.mockResolvedValue({
        ...INVOCATION_OK,
        devFixture: false,
        visualization: {
          ...INVOCATION_OK.visualization,
          parts: [{ partId: 'wafer_stage', display: 'WARNING' }],
        },
        animation: {
          version: 1,
          partId: 'wafer_stage',
          kind: 'FAULT_LOCATE',
          isFault: true,
          stage: 2,
          steps: [
            {
              evidenceId: observation.id,
              checkCode: 'TRAVEL',
              outcome: 'FAULT',
              label: '行程异常',
            },
          ],
        },
      });

      await handler.handle({ context: CONTEXT, inputPayload: payload({ request }) });

      expect(modelInvoker.invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({
            animationContext: expect.objectContaining({
              observations: when === 'before-model' ? [] : [observation],
            }),
          }),
        }),
      );
      expect(list).toHaveBeenCalledWith(20, transactionContext);
      expect(aiConversationService.completeAnalysis).toHaveBeenCalled();
      expect(visualizationStore.saveAnimation).not.toHaveBeenCalled();
      expect(visualizationStore.save).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          legacyFocusAllowed: false,
          parts: [{ partId: 'wafer_stage', display: 'HIGHLIGHT' }],
        }),
      );
    },
  );
});
