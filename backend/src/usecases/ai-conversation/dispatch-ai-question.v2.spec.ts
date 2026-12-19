import { IdentityTypeEnum } from '@app-types/models/account.types';
import { DispatchAiQuestionUsecase } from './dispatch-ai-question.usecase';

describe('AI conversation protocol snapshot', () => {
  const questionUuid = 'b40be792-0f53-4d0d-8cc4-000000000003';
  const session = {
    accountId: 17,
    activeRole: IdentityTypeEnum.ENGINEER,
    roles: [IdentityTypeEnum.ENGINEER],
  };
  const input = {
    session,
    conversationId: 15,
    questionUuid,
    questionText: '原问题',
    turnNo: 1,
    messageSeq: 1,
    contentVersion: 2,
    stage: 2,
  };

  it('does not read verified observations for v2 and retries byte-equivalent inputs after a config change', async () => {
    const prepareInTransaction = jest.fn(
      async (_input: { inputPayload: { request: unknown } }) => ({ status: 'PREPARED' }),
    );
    const historical = jest.fn(async () => []);
    const readChecks = jest.fn();
    const options: {
      model: string;
      provider: null;
      animationPilotEnabled: boolean;
      protocolVersion: 1 | 2;
    } = {
      model: 'old-model',
      provider: null,
      animationPilotEnabled: true,
      protocolVersion: 2,
    };
    const lookup = jest.fn();
    // Construct with explicit history seam to prove it is not touched on retry.
    const service = {
      findConversationById: async () => ({ requestId: 100 }),
      listHistoryBeforeSeq: historical,
    };
    const run = new DispatchAiQuestionUsecase(
      service as never,
      { findEquipmentModelCodeByRequestId: async () => 'machine' } as never,
      { prepareInTransaction } as never,
      options,
      {
        listVerifiedAnimationObservations: readChecks,
        findInitialFaultTechnicalFacts: async () => null,
      } as never,
      { findLatestExecutionByBizTarget: lookup } as never,
    );
    await run.prepareWithinTransaction(input as never, {} as never);
    const initial = prepareInTransaction.mock.calls[0][0].inputPayload;
    expect(initial.request).toMatchObject({
      schemaVersion: 2,
      requestId: questionUuid,
      animationContext: { catalogVersion: 'LITHO_PARTS_V1' },
    });
    expect(initial.request).not.toHaveProperty('animationContext.observations');
    expect(readChecks).not.toHaveBeenCalled();
    lookup.mockResolvedValue({ inputPayload: initial });
    options.protocolVersion = 1;
    options.model = 'other-model';
    await run.prepareWithinTransaction(
      { ...input, retry: true, stage: 7, contentVersion: 5 } as never,
      {} as never,
    );
    expect(prepareInTransaction).toHaveBeenLastCalledWith(
      expect.objectContaining({
        inputPayload: expect.objectContaining({
          request: initial.request,
          model: 'old-model',
          contentVersion: 5,
        }),
      }),
      expect.anything(),
    );
    expect(historical).toHaveBeenCalledTimes(1);
  });
});
