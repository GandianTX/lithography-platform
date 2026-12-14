export const MOCK_REPORT_DRAFTS = [
  { key: 'SUM-XC-DRAFT', loginName: 'mock_xc_eng02', requestNo: 'MOCK-RR-S2-XC-03' },
  { key: 'HIS-XC-DRAFT', loginName: 'mock_xc_eng01', requestNo: null },
] as const;

export type MockReportDraftScene = (typeof MOCK_REPORT_DRAFTS)[number];
export type DraftMark = { kind: 'CREATING' } | { kind: 'VERIFIED'; reportId: number };

interface DraftDeps {
  // The caller must independently verify live target, account, active engineering membership
  // and assigned/closed work-order provenance before returning a scoped GraphQL transport.
  verify(scene: MockReportDraftScene): Promise<{
    loginName: string;
    organizationCode: string;
    workOrder: { id: number; requestNo: string; closed: boolean; assignedEngineer: string } | null;
    graphql(query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>>;
  }>;
  // Must be persisted, scoped by dataset/DB UUID/scenario and compare-and-set.
  read(): Promise<DraftMark | null>;
  replace(before: DraftMark | null, after: DraftMark): Promise<void>;
}

const CREATE =
  'mutation C($input:CreateMaintenanceReportDraftInput!){createMaintenanceReportDraft(input:$input){reportId status currentVersionNo}}';
const READ =
  'query D($id:Int!){myMaintenanceReport(reportId:$id){canEdit report{id status sourceType repairRequestId title}}}';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('草稿接口未返回可验证对象');
  }
  return Object.fromEntries(Object.entries(value));
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function sourceId(scene: MockReportDraftScene, session: Awaited<ReturnType<DraftDeps['verify']>>) {
  if (session.loginName !== scene.loginName || session.organizationCode !== 'MOCK-XC') {
    throw new Error('草稿场景的作者或公司不符');
  }
  const order = session.workOrder;
  if (scene.requestNo === null && order === null) return null;
  if (
    scene.requestNo === null ||
    !order ||
    order.requestNo !== scene.requestNo ||
    !order.closed ||
    order.assignedEngineer !== scene.loginName ||
    !positiveId(order.id)
  ) {
    throw new Error('草稿场景的源工单不符');
  }
  return order.id;
}

/** Creates only a draft. An ambiguous API result is never a reason to create a second report. */
export async function ensureMockReportDraft(scene: MockReportDraftScene, deps: DraftDeps) {
  const session = await deps.verify(scene);
  const repairRequestId = sourceId(scene, session);
  const sourceType = repairRequestId === null ? 'HISTORICAL_CASE' : 'WORK_ORDER_SUMMARY';
  const title = 'MOCK-S2D-HIS-XC-01 合成维修草稿';
  const input =
    repairRequestId === null
      ? { sourceType, draft: { title } }
      : { sourceType, repairRequestId, draft: {} };

  async function check(reportId: number) {
    const data = await session.graphql(READ, { id: reportId });
    const result = object(data.myMaintenanceReport);
    const report = object(result.report);
    if (
      result.canEdit !== true ||
      report.id !== reportId ||
      report.status !== 'DRAFT' ||
      report.sourceType !== sourceType ||
      report.repairRequestId !== repairRequestId ||
      (repairRequestId === null && report.title !== title)
    ) {
      throw new Error('草稿读回与场景不符');
    }
  }

  const marker = await deps.read();
  if (marker?.kind === 'CREATING') throw new Error('草稿创建结果待核对，禁止重建');
  if (marker?.kind === 'VERIFIED') {
    if (!positiveId(marker.reportId)) throw new Error('草稿记录损坏');
    await check(marker.reportId);
    return marker.reportId;
  }

  const reservation = { kind: 'CREATING' } as const;
  await deps.replace(null, reservation);
  const data = await session.graphql(CREATE, { input });
  const receipt = object(data.createMaintenanceReportDraft);
  if (receipt.status !== 'DRAFT' || !positiveId(receipt.reportId)) throw new Error('草稿回执不符');
  await check(receipt.reportId);
  await deps.replace(reservation, { kind: 'VERIFIED', reportId: receipt.reportId });
  return receipt.reportId;
}
