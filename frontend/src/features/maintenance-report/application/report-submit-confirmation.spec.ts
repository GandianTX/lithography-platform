// src/features/maintenance-report/application/report-submit-confirmation.spec.ts

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GraphQLIngressError } from '@/shared/graphql';

import {
  hasPendingReportSubmit,
  ObsoleteReportSubmitError,
  retryPendingReportSubmit,
  submitReportWithConfirmation,
} from './report-submit-confirmation';

const { submit } = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('../infrastructure/maintenance-report-adapter', () => ({
  submitMaintenanceReport: submit,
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

    submit.mockResolvedValueOnce({ reportId: 31 });
    await expect(retryPendingReportSubmit(original, scope)).resolves.toEqual({ reportId: 31 });
    expect(submit).toHaveBeenNthCalledWith(2, original);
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
    const draft = { ...original, reportId: 5, expectedVersionNo: 1 };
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
