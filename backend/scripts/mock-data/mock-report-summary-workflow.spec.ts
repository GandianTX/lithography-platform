import { buildMockSummaryInput, submitMockSummary } from './mock-report-summary-workflow';

const expected = { requestNo: 'MOCK-RR-S2-YG-03', engineer: 'mock_yg_eng02' };
const source = {
  requestNo: expected.requestNo,
  requestId: 42,
  closureStatus: 'CLOSED',
  assignedEngineer: expected.engineer,
  sourceConfirmation: 'a'.repeat(64),
};
const input = buildMockSummaryInput(source, expected);
const receipt = {
  submissionRequestId: input.submissionRequestId,
  status: 'SUBMITTED',
  reportId: 1,
  versionId: 2,
  versionNo: 1,
  referenceDocumentId: 3,
};

describe('S2 report formal summary request and confirmation', () => {
  it('uses server source confirmation and a stable key with no client-authored source fields', () => {
    expect(buildMockSummaryInput(source, expected)).toEqual(input);
    expect(input).toEqual({
      sourceType: 'WORK_ORDER_SUMMARY',
      repairRequestId: 42,
      submissionRequestId: expect.any(String),
      sourceConfirmation: source.sourceConfirmation,
      draft: {},
    });
  });

  it.each([
    { closureStatus: 'OPEN' },
    { assignedEngineer: 'mock_xc_eng01' },
    { sourceConfirmation: 'missing' },
    { requestId: 0 },
    { requestNo: 'foreign' },
  ])('rejects source drift %j before submitting', (overrides) => {
    expect(() => buildMockSummaryInput({ ...source, ...overrides }, expected)).toThrow(/事实不符/);
  });

  it('confirms exactly the original request only when the transport reports an unknown outcome', async () => {
    const submit = jest.fn().mockResolvedValue({ kind: 'UNKNOWN_TRANSPORT_OUTCOME' });
    const payload = {
      retired: false,
      submissionRequestId: input.submissionRequestId,
      submission: receipt,
    };
    const confirm = jest.fn().mockResolvedValue(payload);
    await expect(submitMockSummary(input, { submit, confirm })).resolves.toBe(receipt);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(input);
  });

  it('does not retry a retired/empty confirmation or treat a business rejection as transport uncertainty', async () => {
    const submit = jest.fn().mockResolvedValue({ kind: 'UNKNOWN_TRANSPORT_OUTCOME' });
    const payload = {
      retired: true,
      submissionRequestId: input.submissionRequestId,
      submission: null,
    };
    const confirm = jest.fn().mockResolvedValue(payload);
    await expect(submitMockSummary(input, { submit, confirm })).rejects.toThrow(/不重复提交/);
    expect(submit).toHaveBeenCalledTimes(1);
    confirm.mockClear();
    submit.mockRejectedValueOnce(new Error('FORBIDDEN'));
    await expect(submitMockSummary(input, { submit, confirm })).rejects.toThrow('FORBIDDEN');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('rejects fake or mismatched receipts without relaunching formal submit', async () => {
    const confirm = jest.fn();
    const submit = jest
      .fn()
      .mockResolvedValue({ kind: 'RECEIPT', receipt: { ...receipt, referenceDocumentId: 0 } });
    await expect(submitMockSummary(input, { submit, confirm })).rejects.toThrow(/回执/);
    expect(confirm).not.toHaveBeenCalled();
  });
});
