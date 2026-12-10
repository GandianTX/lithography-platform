// src/features/maintenance-report/application/report-submit-confirmation.ts

import { createContext } from 'react';

import { readGraphQLErrorDetail } from '@/shared/graphql';

import {
  confirmFirstHistoricalReportSubmission,
  confirmFirstWorkOrderSummarySubmission,
  submitMaintenanceReport,
} from '../infrastructure/maintenance-report-adapter';

type SubmitInput = Parameters<typeof submitMaintenanceReport>[0];
type SubmitTarget = Pick<SubmitInput, 'reportId' | 'repairRequestId' | 'sourceType'>;

export type ReportSubmitScope = { accountId: number; organizationId: number };
export const ReportSubmitScopeContext = createContext<ReportSubmitScope | null>(null);

function storageKey(target: SubmitTarget, scope: ReportSubmitScope | null): string | null {
  if (scope === null) return null;
  const object =
    target.sourceType === 'WORK_ORDER_SUMMARY' ? target.repairRequestId : target.reportId;
  return [
    'report-submit',
    'v1',
    scope.accountId,
    scope.organizationId,
    target.sourceType,
    object ?? 'new',
  ].join(':');
}

type JournalEntry = { schema: 1; input: SubmitInput };

function read(key: string, scope: ReportSubmitScope | null): JournalEntry | null {
  const raw = sessionStorage.getItem(key);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as JournalEntry;
  if (
    parsed.schema !== 1 ||
    typeof parsed.input?.submissionRequestId !== 'string' ||
    !parsed.input.draft ||
    typeof parsed.input.draft !== 'object' ||
    storageKey(parsed.input, scope) !== key
  ) {
    throw new Error('invalid report confirmation journal');
  }
  return parsed;
}

export function hasPendingReportSubmit(
  target: SubmitTarget,
  scope: ReportSubmitScope | null,
): boolean {
  const key = storageKey(target, scope);
  if (!key) return false;
  try {
    return read(key, scope) !== null;
  } catch {
    return true;
  }
}

export class UnconfirmedReportSubmitError extends Error {}
export class ObsoleteReportSubmitError extends Error {
  constructor(
    message?: string,
    readonly expiredAttachmentFileId?: string,
  ) {
    super(message);
  }
}

const rejectedWithoutCommit = new Set([
  'BAD_USER_INPUT',
  'GRAPHQL_VALIDATION_FAILED',
  'FORBIDDEN',
  'UNAUTHENTICATED',
]);
const flights = new Map<string, Promise<Awaited<ReturnType<typeof submitMaintenanceReport>>>>();

function send(key: string, entry: JournalEntry, first: boolean, scope: ReportSubmitScope | null) {
  const active = flights.get(key);
  if (active) return active;
  const removeIfOwned = () => {
    try {
      if (read(key, scope)?.input.submissionRequestId !== entry.input.submissionRequestId)
        return false;
      sessionStorage.removeItem(key);
      return sessionStorage.getItem(key) === null;
    } catch {
      // A stale journal remains safe: a retry still uses the same ID.
      return false;
    }
  };
  const promise = (async () => {
    try {
      const input = entry.input;
      const canConfirmFirst = !first && input.reportId == null;
      const historicalFileId =
        input.sourceType === 'HISTORICAL_CASE' &&
        input.repairRequestId == null &&
        (input.expectedVersionNo == null || input.expectedVersionNo === 0)
          ? input.attachment?.fileId
          : undefined;
      const confirmation = !canConfirmFirst
        ? null
        : historicalFileId
          ? confirmFirstHistoricalReportSubmission
          : input.sourceType === 'WORK_ORDER_SUMMARY' &&
              input.expectedVersionNo == null &&
              input.repairRequestId != null &&
              typeof input.sourceConfirmation === 'string'
            ? confirmFirstWorkOrderSummarySubmission
            : null;
      if (confirmation !== null) {
        const outcome = await confirmation(input);
        if (outcome.submissionRequestId !== entry.input.submissionRequestId) {
          throw new UnconfirmedReportSubmitError();
        }
        if (outcome.retired === true && outcome.submission === null) {
          if (removeIfOwned()) throw new ObsoleteReportSubmitError(undefined, historicalFileId);
          throw new UnconfirmedReportSubmitError();
        }
        if (
          outcome.retired !== false ||
          outcome.submission?.submissionRequestId !== entry.input.submissionRequestId
        ) {
          throw new UnconfirmedReportSubmitError();
        }
        removeIfOwned();
        return outcome.submission;
      }
      const result = await submitMaintenanceReport(entry.input);
      removeIfOwned();
      return result;
    } catch (error) {
      const detail = readGraphQLErrorDetail(error);
      const recovery = detail?.details?.['submissionRecovery'];
      if (
        detail?.errorCode === 'MAINTENANCE_REPORT_SUBMISSION_VERSION_CONFLICT' &&
        entry.input.reportId !== null &&
        entry.input.expectedVersionNo != null &&
        Array.isArray(recovery) &&
        recovery.includes('STALE_VERSION_NO_RECEIPT') &&
        removeIfOwned()
      ) {
        throw new ObsoleteReportSubmitError(detail.errorMessage ?? undefined);
      }
      if (first && detail?.code && rejectedWithoutCommit.has(detail.code)) removeIfOwned();
      throw error;
    }
  })().finally(() => flights.delete(key));
  flights.set(key, promise);
  return promise;
}

/** 先保存完整请求再发出；普通提交不替换未确认的数据或标识。 */
export async function submitReportWithConfirmation(
  input: SubmitInput,
  scope: ReportSubmitScope | null,
) {
  const key = storageKey(input, scope);
  if (key === null) return submitMaintenanceReport(input);
  const entry: JournalEntry = { schema: 1, input };
  try {
    if (read(key, scope) !== null) throw new Error('pending original request');
    sessionStorage.setItem(key, JSON.stringify(entry));
    if (read(key, scope)?.input.submissionRequestId !== input.submissionRequestId)
      throw new Error('journal write failed');
  } catch {
    throw new UnconfirmedReportSubmitError();
  }
  return send(key, entry, true, scope);
}

/** 只由用户明确按钮触发；数据取自原请求，不与当前表单拼接。 */
export async function retryPendingReportSubmit(
  target: SubmitTarget,
  scope: ReportSubmitScope | null,
) {
  const key = storageKey(target, scope);
  if (key === null) throw new UnconfirmedReportSubmitError();
  let entry: JournalEntry | null;
  try {
    entry = read(key, scope);
  } catch {
    throw new UnconfirmedReportSubmitError();
  }
  if (entry === null) throw new UnconfirmedReportSubmitError();
  return send(key, entry, false, scope);
}
