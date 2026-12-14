import { deriveMockDataUuid } from './mock-data-dataset';

export interface MockSummarySource {
  readonly requestNo: string;
  readonly requestId: number;
  readonly closureStatus: string;
  readonly assignedEngineer: string;
  readonly sourceConfirmation: string;
}

export interface MockSummaryInput {
  readonly sourceType: 'WORK_ORDER_SUMMARY';
  readonly repairRequestId: number;
  readonly submissionRequestId: string;
  readonly sourceConfirmation: string;
  readonly draft: Readonly<Record<string, never>>;
}

interface SummaryReceipt {
  readonly submissionRequestId: string;
  readonly status: string;
  readonly reportId: number;
  readonly versionId: number;
  readonly versionNo: number;
  readonly referenceDocumentId: number;
}

interface SummaryPorts {
  readonly submit: (
    input: MockSummaryInput,
  ) => Promise<
    | { readonly kind: 'RECEIPT'; readonly receipt: SummaryReceipt }
    | { readonly kind: 'UNKNOWN_TRANSPORT_OUTCOME' }
  >;
  readonly confirm: (input: MockSummaryInput) => Promise<{
    readonly retired: boolean;
    readonly submissionRequestId: string;
    readonly submission: SummaryReceipt | null;
  }>;
}

/** Minimal formal request; work-order facts come from the verified source, not the draft. */
export function buildMockSummaryInput(
  source: MockSummarySource,
  expected: {
    readonly requestNo: string;
    readonly engineer: string;
  },
): MockSummaryInput {
  if (
    source.requestNo !== expected.requestNo ||
    source.assignedEngineer !== expected.engineer ||
    source.closureStatus !== 'CLOSED' ||
    !Number.isSafeInteger(source.requestId) ||
    source.requestId <= 0 ||
    !/^[0-9a-f]{64}$/.test(source.sourceConfirmation)
  ) {
    throw new Error('工单来源、接单人或结单事实不符，未提交总结');
  }
  return Object.freeze({
    sourceType: 'WORK_ORDER_SUMMARY',
    repairRequestId: source.requestId,
    sourceConfirmation: source.sourceConfirmation,
    submissionRequestId: deriveMockDataUuid('s2-report-summary-v1', expected.requestNo),
    draft: Object.freeze({}),
  });
}

function validateReceipt(input: MockSummaryInput, receipt: SummaryReceipt): SummaryReceipt {
  if (
    receipt.submissionRequestId !== input.submissionRequestId ||
    receipt.status !== 'SUBMITTED' ||
    [receipt.reportId, receipt.versionId, receipt.versionNo, receipt.referenceDocumentId].some(
      (value) => !Number.isSafeInteger(value) || value <= 0,
    )
  ) {
    throw new Error('正式提交回执或冻结资料归属无法核实');
  }
  return receipt;
}

/** Never issue a new submission after an ambiguous result. Confirm the original payload once. */
export async function submitMockSummary(input: MockSummaryInput, ports: SummaryPorts) {
  const outcome = await ports.submit(input);
  if (outcome.kind === 'RECEIPT') return validateReceipt(input, outcome.receipt);
  const confirmation = await ports.confirm(input);
  if (
    confirmation.retired ||
    confirmation.submissionRequestId !== input.submissionRequestId ||
    !confirmation.submission
  ) {
    throw new Error('原请求未获正式回执；保留原标识，不重复提交');
  }
  return validateReceipt(input, confirmation.submission);
}
