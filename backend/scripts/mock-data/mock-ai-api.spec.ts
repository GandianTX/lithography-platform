import { openMockAiApi } from './mock-ai-api';
import {
  buildMockAiQuestion,
  MOCK_AI_SCENARIOS,
  type MockAiReservation,
} from './mock-ai-conversation-workflow';

const plan = MOCK_AI_SCENARIOS[1];
const target = {
  apiOrigin: 'http://127.0.0.1:43120',
  database: 'lithography_s2e_ai_test',
  serverUuid: '30cedc51-efec-11f1-b765-123456789abc',
  workerMode: 'isolated-mock' as const,
  actor: {
    loginName: plan.loginName,
    organizationCode: plan.organizationCode,
    role: 'ENGINEER',
    request: { id: 7, number: plan.requestNo, serviceOrganizationCode: plan.organizationCode },
  },
};

function harness() {
  let marker: MockAiReservation | null = null;
  const first = buildMockAiQuestion(plan.key, 1);
  const second = buildMockAiQuestion(plan.key, 2);
  const create = jest.fn();
  const retries = jest.fn();
  const pdf = Buffer.from('%PDF-1.7\n test transport fixture');
  const readPdfText = jest.fn().mockResolvedValue(first.question);
  const net = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(url).toBe(target.apiOrigin + '/graphql');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-unit-session');
    if (typeof init?.body !== 'string') throw new Error('missing transport body');
    const request = JSON.parse(init.body) as {
      query: string;
      variables: {
        input: {
          requestId?: number;
          conversationId?: number;
          questionUuid?: string;
          question?: string;
          contentVersion?: number;
        };
      };
    };
    const input = request.variables.input;
    let data: Record<string, unknown>;
    if (request.query.includes('createAiConversation')) {
      create(input);
      data = { createAiConversation: { id: 42, requestId: 7, requestNo: plan.requestNo } };
    } else if (request.query.includes('myAiConversation')) {
      data = { myAiConversation: { id: 42, requestId: 7, requestNo: plan.requestNo } };
    } else if (request.query.includes('aiQuestionStatus')) {
      data = {
        aiQuestionStatus: {
          conversationId: 42,
          questionUuid: first.questionUuid,
          questionText: first.question,
          turnNo: 1,
          contentVersion: 2,
          status: 'FAILED',
          failureReason: '[Mock] controlled failure',
          answer: null,
        },
      };
    } else if (request.query.includes('retryAiQuestion')) {
      retries(input);
      data = {
        retryAiQuestion: {
          conversationId: 42,
          questionUuid: first.questionUuid,
          turnNo: 1,
          messageSeq: 1,
          contentVersion: 3,
          status: 'PENDING',
        },
      };
    } else if (request.query.includes('submitAiQuestion')) {
      expect(input).toEqual({ conversationId: 42, ...second });
      data = {
        submitAiQuestion: {
          conversationId: 42,
          questionUuid: second.questionUuid,
          turnNo: 2,
          messageSeq: 3,
          contentVersion: 4,
          status: 'PENDING',
          replayed: false,
        },
      };
    } else if (request.query.includes('exportAiConversation')) {
      data = {
        exportAiConversation: {
          format: 'PDF',
          mimeType: 'application/pdf',
          contentVersion: input.contentVersion,
          lastMessageSeq: 1,
          byteSize: pdf.length,
          contentBase64: pdf.toString('base64'),
        },
      };
    } else {
      throw new Error('unexpected operation');
    }
    return Promise.resolve(Response.json({ data }));
  });
  const journalFor = jest.fn(() => ({
    read: () => Promise.resolve(marker),
    replace: (before: MockAiReservation | null, after: MockAiReservation) => {
      if (JSON.stringify(before) !== JSON.stringify(marker))
        return Promise.reject(new Error('lost reservation'));
      marker = after;
      return Promise.resolve();
    },
  }));
  return {
    deps: {
      allowCreate: true,
      verifyTarget: jest.fn().mockResolvedValue(target),
      actorToken: jest.fn().mockResolvedValue('synthetic-unit-session'),
      readPdfText,
      journalFor,
      fetch: net,
    },
    create,
    net,
    retries,
  };
}

describe('S2-E formal AI fixture transport', () => {
  it('gates live identity before the journal, session, or network', async () => {
    const { deps, net } = harness();
    deps.verifyTarget.mockResolvedValue({ ...target, apiOrigin: 'https://example.com' });
    await expect(openMockAiApi(plan, deps)).rejects.toThrow('隔离');
    expect(deps.journalFor).not.toHaveBeenCalled();
    expect(deps.actorToken).not.toHaveBeenCalled();
    expect(net).not.toHaveBeenCalled();
  });

  it('rejects a different actor before journal or credentials', async () => {
    const { deps } = harness();
    deps.verifyTarget.mockResolvedValue({
      ...target,
      actor: { ...target.actor, role: 'CUSTOMER' },
    });
    await expect(openMockAiApi(plan, deps)).rejects.toThrow('身份');
    expect(deps.actorToken).not.toHaveBeenCalled();
    expect(deps.journalFor).not.toHaveBeenCalled();
  });

  it('defaults to read-existing only and cannot create a conversation by querying status', async () => {
    const { deps, net } = harness();
    await expect(openMockAiApi(plan, { ...deps, allowCreate: false })).rejects.toThrow('显式创建');
    expect(deps.actorToken).not.toHaveBeenCalled();
    expect(net).not.toHaveBeenCalled();
  });

  it('reopens the same real conversation and keeps stable question inputs', async () => {
    const { deps, create } = harness();
    const a = await openMockAiApi(plan, deps);
    const b = await openMockAiApi(plan, deps);
    expect(a.conversationId).toBe(b.conversationId);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ requestId: 7 });
    await expect(b.submit(2)).resolves.toMatchObject({ turnNo: 2 });
  });

  it('only retries an explicitly observed failed version using the same question ID', async () => {
    const { deps, retries } = harness();
    const api = await openMockAiApi(plan, deps);
    await expect(api.retry(1, 3)).rejects.toThrow('失败版本');
    expect(retries).not.toHaveBeenCalled();
    await expect(api.retry(1, 2)).resolves.toMatchObject({ turnNo: 1, contentVersion: 3 });
    expect(retries).toHaveBeenCalledWith({
      conversationId: 42,
      questionUuid: buildMockAiQuestion(plan.key, 1).questionUuid,
    });
  });

  it('checks both presence and absence of planned turns in the fixed PDF', async () => {
    const { deps } = harness();
    const api = await openMockAiApi(plan, deps);
    await expect(api.exportPdf(2, 1, [1])).resolves.toMatchObject({ contentVersion: 2 });
    deps.readPdfText.mockResolvedValue(
      [buildMockAiQuestion(plan.key, 1).question, buildMockAiQuestion(plan.key, 2).question].join(
        ' ',
      ),
    );
    await expect(api.exportPdf(2, 1, [1])).rejects.toThrow('混入');
  });

  it('refuses later requests if target identity changes', async () => {
    const { deps, net } = harness();
    const api = await openMockAiApi(plan, deps);
    net.mockClear();
    deps.verifyTarget.mockResolvedValue({
      ...target,
      serverUuid: '40cedc51-efec-11f1-b765-123456789abc',
    });
    await expect(api.submit(2)).rejects.toThrow('变化');
    expect(net).not.toHaveBeenCalled();
  });
});
