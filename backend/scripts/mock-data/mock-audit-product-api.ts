type ProductGql = (
  query: string,
  variables: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

interface VerifiedDisposableDocument {
  readonly id: number;
  readonly revisionNo: number;
  readonly organizationId: number;
  readonly title: string;
}

export const READ_MOCK_AUDIT_PAGE =
  'query A($p:PaginationArgs!,$org:Int!){managementAuditEvents(pagination:$p,organizationId:$org){items{eventId occurredAt actorAdminLevel organizationId operation targetType targetId result} total page pageSize}}';

function auditPage(raw: unknown, page: number, prior?: number) {
  if (!raw || typeof raw !== 'object') throw new Error('audit page missing');
  const { items, total: count, page: returnedPage } = Object.fromEntries(Object.entries(raw));
  if (
    returnedPage !== page ||
    !Array.isArray(items) ||
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    (prior !== undefined && prior !== count)
  )
    throw new Error('unstable audit pagination');
  return { items: items as unknown[], count };
}

/** No network or direct storage writes. Each gql client must assert same isolated live DB before dispatch. */
export async function readMockAuditPages(gql: ProductGql, organizationId: number) {
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) throw new Error('audit scope');
  const records: unknown[] = [];
  let total: number | undefined;
  for (let page = 1; page <= 10; page++) {
    const result = await gql(READ_MOCK_AUDIT_PAGE, {
      p: { mode: 'OFFSET', page, pageSize: 100, withTotal: true },
      org: organizationId,
    });
    const { items, count } = auditPage(result.managementAuditEvents, page, total);
    total = count;
    for (const item of items) records.push(item);
    if (records.length === total) return records;
    if (records.length > total || items.length !== 100)
      throw new Error('incomplete audit pagination');
  }
  throw new Error('audit observation limit');
}

export async function softDeleteDisposableMockDocument(
  gql: ProductGql,
  confirmed: 'S2F-DISPOSABLE-DOCUMENT',
  actorLevel: number,
  intendedOrganizationId: number,
  document: VerifiedDisposableDocument,
) {
  if (
    confirmed !== 'S2F-DISPOSABLE-DOCUMENT' ||
    actorLevel !== 1 ||
    document.organizationId !== intendedOrganizationId ||
    intendedOrganizationId <= 0 ||
    !Number.isSafeInteger(document.id) ||
    document.id <= 0 ||
    !Number.isSafeInteger(document.revisionNo) ||
    document.revisionNo < 0 ||
    !/^MOCK-S2F-AUDIT-DISPOSABLE-(XC|YG)(?:\s|$)/.test(document.title)
  )
    throw new Error('document is not a verified disposable fixture');
  const result = await gql(
    'mutation D($id:Int!,$i:AdminDeleteReferenceDocumentInput!){adminDeleteReferenceDocument(id:$id,input:$i){id revisionNo}}',
    {
      id: document.id,
      i: { expectedVersion: document.revisionNo, reason: 'S2-F 独立验收合成资料软删除' },
    },
  );
  const raw = result.adminDeleteReferenceDocument;
  if (!raw || typeof raw !== 'object') throw new Error('delete receipt missing; do not retry');
  const { id, revisionNo } = Object.fromEntries(Object.entries(raw));
  if (id !== document.id || revisionNo !== document.revisionNo + 1)
    throw new Error('delete receipt mismatch; do not retry');
  return { documentId: document.id, revisionNo: document.revisionNo + 1 };
}
