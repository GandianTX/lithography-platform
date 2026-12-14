import {
  type ManagementAuditBusinessOperation,
  type ManagementAuditResult,
} from '@app-types/models/management-audit.types';

type AuditFact = Readonly<{
  organizationId: number | null;
  actorAdminLevel: number;
  operation: ManagementAuditBusinessOperation;
  targetType: string;
  targetId: string;
  result: ManagementAuditResult;
}>;

type RecordedAuditFact = AuditFact & Readonly<{ eventId: string; occurredAt: string }>;

/** Caller supplies complete paginated reads before/after a real product action, not direct inserts. */
export function verifyMockNewAuditEvent(
  before: readonly RecordedAuditFact[],
  after: readonly RecordedAuditFact[],
  expected: AuditFact,
  startedAtMs: number,
): string {
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs <= 0) throw new Error('审计动作时间无效');
  const ids = new Set(before.map(({ eventId }) => eventId));
  const matches = after.filter(
    (a) =>
      !ids.has(a.eventId) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(a.eventId) &&
      Date.parse(a.occurredAt) >= startedAtMs &&
      a.organizationId === expected.organizationId &&
      a.actorAdminLevel === expected.actorAdminLevel &&
      a.operation === expected.operation &&
      a.targetType === expected.targetType &&
      a.targetId === expected.targetId &&
      a.result === expected.result,
  );
  if (matches.length !== 1) throw new Error('没有唯一的新关键操作事件');
  return matches[0].eventId;
}
