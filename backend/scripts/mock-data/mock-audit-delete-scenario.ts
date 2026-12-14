import {
  ManagementAuditBusinessOperation as Operation,
  ManagementAuditResult as Result,
} from '@app-types/models/management-audit.types';

import { verifyMockNewAuditEvent } from './mock-audit-evidence';
import { readMockAuditPages, softDeleteDisposableMockDocument } from './mock-audit-product-api';

type Gql = Parameters<typeof readMockAuditPages>[0];

interface VerifiedAuditTarget {
  readonly database: string;
  readonly serverUuid: string;
  readonly organizationId: number;
  readonly organizationName: string;
  readonly organizationCode: 'MOCK-XC' | 'MOCK-YG';
  readonly actorAdminLevel: number;
}

interface Input {
  readonly confirmation: 'S2F-DISPOSABLE-DOCUMENT';
  readonly target: VerifiedAuditTarget;
  readonly documentId: number;
  readonly exactTitle: string;
  readonly otherOrganizationId: number;
}

function record(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('invalid audit fixture response');
  return Object.fromEntries(Object.entries(value)) as Record<string, unknown>;
}

function events(raw: readonly unknown[]) {
  return raw.map((value) => {
    const r = record(value);
    const {
      eventId,
      occurredAt,
      actorAdminLevel,
      organizationId,
      operation,
      targetType,
      targetId,
      result,
    } = r;
    if (
      typeof eventId !== 'string' ||
      typeof occurredAt !== 'string' ||
      typeof actorAdminLevel !== 'number' ||
      (organizationId !== null && typeof organizationId !== 'number') ||
      typeof targetType !== 'string' ||
      typeof targetId !== 'string' ||
      !Object.values(Operation).includes(operation as Operation) ||
      !Object.values(Result).includes(result as Result)
    )
      throw new Error('invalid audit event');
    return {
      eventId,
      occurredAt,
      actorAdminLevel,
      organizationId,
      operation: operation as Operation,
      targetType,
      targetId,
      result: result as Result,
    };
  });
}

/** Integration engine: bind an already-proven API/DB, official sessions and private exclusive reservation. */
export async function verifyDisposableMockDeleteAudit(
  input: Input,
  deps: {
    readonly probeLiveTarget: () => Promise<VerifiedAuditTarget>;
    readonly adminGql: Gql;
    readonly ownLevel2Gql: Gql;
    readonly otherLevel2Gql: Gql;
    /** Append-only claim; reject if one already exists. Never retry a write after ambiguity. */
    readonly reserveOnce: (scopedKey: string) => Promise<void>;
  },
) {
  const t = input.target;
  const exactPrefix = 'MOCK-S2F-AUDIT-DISPOSABLE-' + t.organizationCode.slice(-2) + ' ';
  if (
    !/^lithography_s2f_[a-z0-9_]*audit[a-z0-9_]*test$/.test(t.database) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(t.serverUuid) ||
    t.actorAdminLevel !== 1 ||
    input.otherOrganizationId <= 0 ||
    input.otherOrganizationId === t.organizationId ||
    !input.exactTitle.startsWith(exactPrefix)
  )
    throw new Error('audit isolation required');

  async function assertLive() {
    const seen = await deps.probeLiveTarget();
    for (const key of Object.keys(t) as (keyof VerifiedAuditTarget)[])
      if (seen[key] !== t[key]) throw new Error('audit target drift');
  }
  await assertLive();
  const found = record(
    (
      await deps.adminGql(
        'query D($id:Int!){referenceDocument(id:$id){id title organizationName effectiveRevisionNo}}',
        { id: input.documentId },
      )
    ).referenceDocument,
  );
  if (
    found.id !== input.documentId ||
    found.title !== input.exactTitle ||
    found.organizationName !== t.organizationName ||
    typeof found.effectiveRevisionNo !== 'number'
  )
    throw new Error('disposable document facts mismatch');

  const before = events(await readMockAuditPages(deps.adminGql, t.organizationId));
  await assertLive();
  await deps.reserveOnce(
    [t.serverUuid, t.organizationId, input.documentId, found.effectiveRevisionNo].join(':'),
  );
  const startedAt = Date.now() - 1000;
  const receipt = await softDeleteDisposableMockDocument(
    deps.adminGql,
    input.confirmation,
    1,
    t.organizationId,
    {
      id: input.documentId,
      title: input.exactTitle,
      organizationId: t.organizationId,
      revisionNo: found.effectiveRevisionNo,
    },
  );
  await assertLive();
  const after = events(await readMockAuditPages(deps.adminGql, t.organizationId));
  const eventId = verifyMockNewAuditEvent(
    before,
    after,
    {
      organizationId: t.organizationId,
      actorAdminLevel: 1,
      operation: Operation.ADMIN_DELETE_DOCUMENT,
      targetId: String(input.documentId),
      targetType: 'REFERENCE_DOCUMENT',
      result: Result.SUCCEEDED,
    },
    startedAt,
  );
  const local = events(await readMockAuditPages(deps.ownLevel2Gql, t.organizationId));
  const other = events(await readMockAuditPages(deps.otherLevel2Gql, input.otherOrganizationId));
  if (
    !local.some((row) => row.eventId === eventId) ||
    other.some((row) => row.eventId === eventId || row.organizationId !== input.otherOrganizationId)
  )
    throw new Error('level two audit scope mismatch');
  return { ...receipt, eventId, levelTwoScopeVerified: true };
}
