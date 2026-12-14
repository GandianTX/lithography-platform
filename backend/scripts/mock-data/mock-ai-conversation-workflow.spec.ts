import {
  buildMockAiQuestion,
  ensureMockAiConversation,
  MOCK_AI_SCENARIOS,
  type MockAiReservation,
  type VerifiedMockAiFacts,
} from './mock-ai-conversation-workflow';

const scenario = MOCK_AI_SCENARIOS[1];
const facts: VerifiedMockAiFacts = {
  loginName: scenario.loginName,
  role: 'ENGINEER',
  organizationCode: scenario.organizationCode,
  request: {
    id: 7,
    number: scenario.requestNo,
    serviceOrganizationCode: scenario.organizationCode,
  },
};

function fixture(actual = facts) {
  let marker: MockAiReservation | null = null;
  return {
    read: jest.fn().mockImplementation(() => Promise.resolve(marker)),
    replace: jest
      .fn()
      .mockImplementation((before: MockAiReservation | null, after: MockAiReservation) => {
        if (JSON.stringify(before) !== JSON.stringify(marker))
          return Promise.reject(new Error('CAS'));
        marker = after;
        return Promise.resolve();
      }),
    verify: jest.fn().mockResolvedValue(actual),
    create: jest.fn().mockResolvedValue({ id: 21 }),
    verifyConversation: jest.fn().mockResolvedValue(true),
  };
}

describe('S2-E Mock AI creation contract', () => {
  it('keeps stable question IDs and uses v4 API syntax without reusing a turn key', () => {
    const questions = MOCK_AI_SCENARIOS.flatMap(({ key }) => [
      buildMockAiQuestion(key, 1),
      buildMockAiQuestion(key, 2),
    ]);
    expect(new Set(questions.map((q) => q.questionUuid)).size).toBe(4);
    for (const q of questions) {
      expect(q.questionUuid).toMatch(
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
      );
      expect(q.question).toContain('[合成 Mock]');
    }
    expect(buildMockAiQuestion(scenario.key, 2)).toEqual(questions[3]);
  });

  it.each([
    { role: 'CUSTOMER' },
    { loginName: 'mock_yg_eng01' },
    { organizationCode: 'MOCK-XC' },
    { request: null },
    { request: { id: 7, number: scenario.requestNo, serviceOrganizationCode: 'MOCK-XC' } },
  ])('rejects unverified preconditions before writing %j', async (change) => {
    const deps = fixture({ ...facts, ...change });
    await expect(ensureMockAiConversation(scenario, deps)).rejects.toThrow();
    expect(deps.create).not.toHaveBeenCalled();
    expect(deps.replace).not.toHaveBeenCalled();
  });

  it('reserves before creation, verifies readback, and replays without a second create', async () => {
    const deps = fixture();
    await expect(ensureMockAiConversation(scenario, deps)).resolves.toBe(21);
    expect(deps.replace.mock.invocationCallOrder[0]).toBeLessThan(
      deps.create.mock.invocationCallOrder[0],
    );
    await expect(ensureMockAiConversation(scenario, deps)).resolves.toBe(21);
    expect(deps.create).toHaveBeenCalledTimes(1);
    expect(deps.create).toHaveBeenCalledWith(7);
    expect(deps.verifyConversation).toHaveBeenCalledTimes(2);
    deps.verifyConversation.mockResolvedValue(false);
    await expect(ensureMockAiConversation(scenario, deps)).rejects.toThrow('归属');
    expect(deps.create).toHaveBeenCalledTimes(1);
  });

  it('holds a reservation on unknown creation outcome instead of retrying', async () => {
    const deps = fixture();
    deps.create.mockRejectedValueOnce(new Error('transport'));
    await expect(ensureMockAiConversation(scenario, deps)).rejects.toThrow('transport');
    await expect(ensureMockAiConversation(scenario, deps)).rejects.toThrow('不自动重复创建');
    expect(deps.create).toHaveBeenCalledTimes(1);
  });

  it('does not attach a work order to a standalone conversation', async () => {
    const independent = MOCK_AI_SCENARIOS[0];
    const deps = fixture({
      ...facts,
      loginName: independent.loginName,
      organizationCode: independent.organizationCode,
      request: null,
    });
    await expect(ensureMockAiConversation(independent, deps)).resolves.toBe(21);
    expect(deps.create).toHaveBeenCalledWith(null);
  });
});
