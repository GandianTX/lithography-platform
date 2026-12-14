import {
  ensureMockReportDraft,
  MOCK_REPORT_DRAFTS,
  type DraftMark,
  type MockReportDraftScene,
} from './mock-report-draft-workflow';

function fixture(scene: MockReportDraftScene) {
  const sourceType = scene.requestNo === null ? 'HISTORICAL_CASE' : 'WORK_ORDER_SUMMARY';
  const repairRequestId = scene.requestNo === null ? null : 7;
  const report = {
    id: 9,
    status: 'DRAFT',
    sourceType,
    repairRequestId,
    title: 'MOCK-S2D-HIS-XC-01 合成维修草稿',
  };
  const graphql = jest
    .fn()
    .mockImplementation((query: string) =>
      Promise.resolve(
        query.startsWith('mutation')
          ? { createMaintenanceReportDraft: { reportId: 9, status: 'DRAFT' } }
          : { myMaintenanceReport: { canEdit: true, report } },
      ),
    );
  let state: DraftMark | null = null;
  const facts = {
    loginName: scene.loginName,
    organizationCode: 'MOCK-XC',
    workOrder:
      scene.requestNo === null
        ? null
        : { id: 7, requestNo: scene.requestNo, closed: true, assignedEngineer: scene.loginName },
    graphql,
  };
  return {
    deps: {
      verify: jest.fn().mockResolvedValue(facts),
      read: () => Promise.resolve(state),
      replace: jest.fn().mockImplementation((before: DraftMark | null, after: DraftMark) => {
        if (JSON.stringify(before) !== JSON.stringify(state)) throw new Error('CAS');
        state = after;
        return Promise.resolve();
      }),
    },
    facts,
    graphql,
    report,
  };
}

it.each(MOCK_REPORT_DRAFTS)('creates and reads back $key exactly once', async (scene) => {
  const { deps, graphql } = fixture(scene);
  await expect(ensureMockReportDraft(scene, deps)).resolves.toBe(9);
  await expect(ensureMockReportDraft(scene, deps)).resolves.toBe(9);
  expect(graphql.mock.calls.filter(([query]) => String(query).startsWith('mutation'))).toHaveLength(
    1,
  );
  expect(graphql.mock.calls[0][1]).toEqual(
    scene.requestNo === null
      ? { input: { sourceType: 'HISTORICAL_CASE', draft: { title: expect.any(String) } } }
      : { input: { sourceType: 'WORK_ORDER_SUMMARY', repairRequestId: 7, draft: {} } },
  );
});

it('rejects incorrect company before reserving or calling a write', async () => {
  const scene = MOCK_REPORT_DRAFTS[0];
  const { deps, facts, graphql } = fixture(scene);
  deps.verify.mockResolvedValue({ ...facts, organizationCode: 'MOCK-YG' });
  await expect(ensureMockReportDraft(scene, deps)).rejects.toThrow('公司不符');
  expect(deps.replace).not.toHaveBeenCalled();
  expect(graphql).not.toHaveBeenCalled();
});

it('holds the reservation when the mutation outcome is unknown', async () => {
  const scene = MOCK_REPORT_DRAFTS[1];
  const { deps, graphql } = fixture(scene);
  graphql.mockRejectedValueOnce(new Error('transport'));
  await expect(ensureMockReportDraft(scene, deps)).rejects.toThrow('transport');
  await expect(ensureMockReportDraft(scene, deps)).rejects.toThrow('禁止重建');
  expect(graphql).toHaveBeenCalledTimes(1);
});

it('does not accept a formal report or repair drift on replay', async () => {
  const scene = MOCK_REPORT_DRAFTS[0];
  const { deps, report, graphql } = fixture(scene);
  await expect(ensureMockReportDraft(scene, deps)).resolves.toBe(9);
  report.status = 'SUBMITTED';
  await expect(ensureMockReportDraft(scene, deps)).rejects.toThrow('场景不符');
  expect(graphql).toHaveBeenCalledTimes(3);
});
