import {
  ManagementAuditBusinessOperation,
  ManagementAuditResult,
} from '@app-types/models/management-audit.types';

import { verifyMockNewAuditEvent } from './mock-audit-evidence';

const fact = {
  organizationId: 10,
  actorAdminLevel: 2,
  operation: ManagementAuditBusinessOperation.ADMIN_DELETE_DOCUMENT,
  targetType: 'REFERENCE_DOCUMENT',
  targetId: '17',
  result: ManagementAuditResult.SUCCEEDED,
};
const start = new Date('2026-11-01T03:00:00.000Z').getTime();
const event = {
  ...fact,
  occurredAt: '2026-11-01T03:00:01.000Z',
  eventId: 'e4830210-a1b6-497d-bacb-123456789012',
};

it('identifies one new audit event with exact operation, target, actor level, company, and result', () => {
  expect(verifyMockNewAuditEvent([], [event], fact, start)).toBe(event.eventId);
});
it('rejects pre-existing, duplicate, wrong-company, wrong-result, and old events', () => {
  expect(() => verifyMockNewAuditEvent([event], [event], fact, start)).toThrow();
  expect(() => verifyMockNewAuditEvent([], [event, event], fact, start)).toThrow();
  expect(() =>
    verifyMockNewAuditEvent([], [{ ...event, organizationId: 11 }], fact, start),
  ).toThrow();
  expect(() =>
    verifyMockNewAuditEvent([], [{ ...event, result: ManagementAuditResult.DENIED }], fact, start),
  ).toThrow();
  expect(() => verifyMockNewAuditEvent([], [event], fact, start + 2_000)).toThrow();
});
