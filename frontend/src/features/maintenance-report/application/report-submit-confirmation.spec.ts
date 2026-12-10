// src/features/maintenance-report/application/report-submit-confirmation.spec.ts

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GraphQLIngressError } from '@/shared/graphql';

import {
  hasPendingReportSubmit,
  ObsoleteReportSubmitError,
  retryPendingReportSubmit,
  submitReportWithConfirmation,
} from './report-submit-confirmation';

const { submit, confirmSummary, confirmHistorical } = vi.hoisted(() => ({
  submit: vi.fn(),
  confirmSummary: vi.fn(),
  confirmHistorical: vi.fn(),
}));
vi.mock('../infrastructure/maintenance-report-adapter', () => ({
  submitMaintenanceReport: submit,
  confirmWorkOrderSummarySubmission: confirmSummary,
  confirmHistoricalReportSubmission: confirmHistorical,
}));

const scope = { accountId: 25, organizationId: 3 };
const original = {
  sourceType: 'HISTORICAL_CASE' as const,
  repairRequestId: null,
  reportId: null,
  expectedVersionNo: null,
  submissionRequestId: 'original-request-id',
  draft: { title: '原报告' },
  attachment: { fileId: 'file-original', uploadContextId: 'ctx-original' },
};

beforeEach(() => {
  sessionStorage.clear();
  submit.mockReset();
  confirmSummary.mockReset();
  confirmHistorical.mockReset();
});

describe('R051 未确认提交', () => {
  it('响应丢失后仍保留原始请求；普通提交不得用新标识覆盖', async () => {
    submit.mockImplementationOnce(async () => {
      expect(hasPendingReportSubmit(original, scope)).toBe(true);
      throw new Error('response dropped');
    });
    await expect(submitReportWithConfirmation(original, scope)).rejects.toThrow('response dropped');
    await expect(
      submitReportWithConfirmation(
        { ...original, submissionRequestId: 'new-id', draft: { title: '新内容' } },
        scope,
      ),
    ).rejects.toThrow();
    expect(submit).toHaveBeenCalledTimes(1);

    const receipt = { submissionRequestId: original.submissionRequestId, reportId: 31 };
    confirmHistorical.mockResolvedValueOnce({
      submissionRequestId: original.submissionRequestId,
      retired: false,
      submission: receipt,
    });
    await expect(retryPendingReportSubmit(original, scope)).resolves.toBe(receipt);
    expect(confirmHistorical).toHaveBeenCalledWith(original);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(hasPendingReportSubmit(original, scope)).toBe(false);
  });

  it('同一来源只在同账号同公司内恢复', async () => {
    submit.mockRejectedValueOnce(new Error('offline'));
    await expect(submitReportWithConfirmation(original, scope)).rejects.toThrow();
    expect(hasPendingReportSubmit(original, { ...scope, accountId: 26 })).toBe(false);
    expect(hasPendingReportSubmit(original, { ...scope, organizationId: 4 })).toBe(false);
    expect(hasPendingReportSubmit({ ...original, reportId: 5 }, scope)).toBe(false);
  });

  it('首次收到明确输入拒绝后，可修正内容重新提交', async () => {
    submit.mockRejectedValueOnce(
      new GraphQLIngressError({
        type: 'graphql',
        message: 'invalid form',
        graphqlErrors: [{ message: 'invalid form', extensions: { code: 'BAD_USER_INPUT' } }],
      }),
    );
    await expect(submitReportWithConfirmation(original, scope)).rejects.toThrow();
    expect(hasPendingReportSubmit(original, scope)).toBe(false);
  });
});

it.each(['verified', 'generic', 'forbidden', 'timeout'] as const)(
  '重试 %s 时只消费已证明失效的原请求',
  async (kind) => {
    const draft = { ...original, reportId: 5, expectedVersionNo: 1, attachment: undefined };
    submit.mockRejectedValueOnce(new Error('response dropped'));
    await expect(submitReportWithConfirmation(draft, scope)).rejects.toThrow();
    const error =
      kind === 'timeout'
        ? new Error('timeout')
        : new GraphQLIngressError({
            type: 'graphql',
            message: 'not confirmed',
            graphqlErrors: [
              {
                message: 'not confirmed',
                extensions: {
                  code: kind === 'forbidden' ? 'FORBIDDEN' : 'BAD_USER_INPUT',
                  errorCode:
                    kind === 'forbidden'
                      ? 'FORBIDDEN'
                      : 'MAINTENANCE_REPORT_SUBMISSION_VERSION_CONFLICT',
                  ...(kind === 'verified'
                    ? { details: { submissionRecovery: ['STALE_VERSION_NO_RECEIPT'] } }
                    : {}),
                },
              },
            ],
          });
    submit.mockRejectedValueOnce(error);
    if (kind === 'verified') {
      await expect(retryPendingReportSubmit(draft, scope)).rejects.toBeInstanceOf(
        ObsoleteReportSubmitError,
      );
      expect(hasPendingReportSubmit(draft, scope)).toBe(false);
      submit.mockResolvedValueOnce({ reportId: 5 });
      await expect(
        submitReportWithConfirmation(
          { ...draft, expectedVersionNo: 2, submissionRequestId: 'fresh-after-refresh' },
          scope,
        ),
      ).resolves.toEqual({ reportId: 5 });
    } else {
      await expect(retryPendingReportSubmit(draft, scope)).rejects.toBe(error);
      expect(hasPendingReportSubmit(draft, scope)).toBe(true);
    }
    expect(submit).toHaveBeenNthCalledWith(2, draft);
  },
);

describe('无草稿工单总结首提恢复', () => {
  const summary = {
    ...original,
    sourceType: 'WORK_ORDER_SUMMARY' as const,
    repairRequestId: 7,
    sourceConfirmation: 'a'.repeat(64),
    attachment: undefined,
    draft: {},
  };
  const requestId = summary.submissionRequestId;
  beforeEach(async () => {
    submit.mockRejectedValueOnce(new Error('response lost'));
    await expect(submitReportWithConfirmation(summary, scope)).rejects.toThrow('response lost');
  });

  it('原标识明确封存后才清除待确认，刷新后可用新标识提交', async () => {
    confirmSummary.mockResolvedValueOnce({
      submissionRequestId: requestId,
      retired: true,
      submission: null,
    });
    await expect(retryPendingReportSubmit(summary, scope)).rejects.toBeInstanceOf(
      ObsoleteReportSubmitError,
    );
    expect(confirmSummary).toHaveBeenCalledWith(summary);
    expect(hasPendingReportSubmit(summary, scope)).toBe(false);
    const fresh = {
      ...summary,
      submissionRequestId: 'fresh-summary',
      sourceConfirmation: 'b'.repeat(64),
    };
    submit.mockResolvedValueOnce({ reportId: 30 });
    await expect(submitReportWithConfirmation(fresh, scope)).resolves.toEqual({ reportId: 30 });
    expect(submit).toHaveBeenLastCalledWith(fresh);
  });

  it('返回原报告及文档，并且不另发一次普通提交', async () => {
    const receipt = { submissionRequestId: requestId, reportId: 30, referenceDocumentId: 70 };
    confirmSummary.mockResolvedValueOnce({
      submissionRequestId: requestId,
      retired: false,
      submission: receipt,
    });
    await expect(retryPendingReportSubmit(summary, scope)).resolves.toEqual(receipt);
    expect(hasPendingReportSubmit(summary, scope)).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each([
    { submissionRequestId: 'wrong', retired: true, submission: null },
    { submissionRequestId: requestId, retired: false, submission: null },
    { submissionRequestId: requestId, retired: true, submission: { reportId: 30 } },
  ])('异常确认结果绝不清除原请求：%j', async (outcome) => {
    confirmSummary.mockResolvedValueOnce(outcome);
    await expect(retryPendingReportSubmit(summary, scope)).rejects.toThrow();
    expect(hasPendingReportSubmit(summary, scope)).toBe(true);
  });

  it('确认超时或普通来源冲突时保留待确认，拦截新的提交', async () => {
    confirmSummary.mockRejectedValueOnce(new Error('response lost'));
    await expect(retryPendingReportSubmit(summary, scope)).rejects.toThrow('response lost');
    confirmSummary.mockRejectedValueOnce(
      new GraphQLIngressError({
        type: 'graphql',
        message: 'source conflict',
        graphqlErrors: [{ message: 'source conflict', extensions: { code: 'CONFLICT' } }],
      }),
    );
    await expect(retryPendingReportSubmit(summary, scope)).rejects.toThrow();
    await expect(
      submitReportWithConfirmation(
        {
          ...summary,
          submissionRequestId: 'fresh-summary',
        },
        scope,
      ),
    ).rejects.toThrow();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(hasPendingReportSubmit(summary, scope)).toBe(true);
  });
});

it('兼容实际首提的版本 0；已失效的历史报告可换文件与标识', async () => {
  const initial = { ...original, expectedVersionNo: 0 };
  submit.mockRejectedValueOnce(new Error('response lost'));
  await expect(submitReportWithConfirmation(initial, scope)).rejects.toThrow('response lost');
  confirmHistorical.mockRejectedValueOnce(new Error('ordinary attachment error'));
  await expect(retryPendingReportSubmit(initial, scope)).rejects.toThrow(
    'ordinary attachment error',
  );
  expect(hasPendingReportSubmit(original, scope)).toBe(true);
  await expect(
    submitReportWithConfirmation({ ...original, submissionRequestId: 'new' }, scope),
  ).rejects.toThrow();
  confirmHistorical.mockResolvedValueOnce({
    submissionRequestId: original.submissionRequestId,
    retired: true,
    submission: null,
  });
  await expect(retryPendingReportSubmit(initial, scope)).rejects.toMatchObject({
    expiredAttachmentFileId: original.attachment.fileId,
  });
  expect(hasPendingReportSubmit(original, scope)).toBe(false);
  const fresh = {
    ...original,
    submissionRequestId: 'fresh-historical',
    attachment: { fileId: 'fresh-file', uploadContextId: 'fresh-context' },
  };
  submit.mockResolvedValueOnce({ reportId: 31 });
  await expect(submitReportWithConfirmation(fresh, scope)).resolves.toMatchObject({ reportId: 31 });
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenLastCalledWith(fresh);
});

it.each([
  { sourceType: 'HISTORICAL_CASE' as const, repairRequestId: null, sourceConfirmation: undefined },
  {
    sourceType: 'WORK_ORDER_SUMMARY' as const,
    repairRequestId: 7,
    sourceConfirmation: 'a'.repeat(64),
  },
])('已有草稿的显式确认与范围校验保持一致：$sourceType', async (target) => {
  const historical = target.sourceType === 'HISTORICAL_CASE';
  const command = {
    ...original,
    ...target,
    reportId: 15,
    expectedVersionNo: 0,
    attachment: historical ? original.attachment : undefined,
  };
  const confirm = historical ? confirmHistorical : confirmSummary;
  submit.mockRejectedValueOnce(new Error('response lost'));
  await expect(submitReportWithConfirmation(command, scope)).rejects.toThrow('response lost');
  confirm.mockResolvedValueOnce({
    submissionRequestId: 'different',
    retired: true,
    submission: null,
  });
  await expect(retryPendingReportSubmit(command, scope)).rejects.toThrow();
  expect(hasPendingReportSubmit(command, scope)).toBe(true);
  confirm.mockResolvedValueOnce({
    submissionRequestId: command.submissionRequestId,
    retired: true,
    submission: null,
  });
  await expect(retryPendingReportSubmit(command, scope)).rejects.toMatchObject({
    expiredAttachmentFileId: historical ? original.attachment.fileId : undefined,
  });
  expect(confirm).toHaveBeenLastCalledWith(command);
  expect(hasPendingReportSubmit(command, scope)).toBe(false);
});
