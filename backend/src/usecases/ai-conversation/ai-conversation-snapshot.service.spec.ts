// src/usecases/ai-conversation/ai-conversation-snapshot.service.spec.ts
// 任务05 F05：固定范围导出的版本语义（不静默降级、按版本截断）。

import { AI_CONVERSATION_ERROR } from '@core/common/errors/domain-error';
import type { AiConversationQueryService } from '@src/modules/lithography/queries/ai-conversation.query.service';
import type { TrustedOrganizationContextQueryService } from '@src/modules/lithography/queries/trusted-organization-context.query.service';
import type { AccountQueryService } from '@src/modules/account/queries/account.query.service';

import { AiConversationSnapshotService } from './ai-conversation-snapshot.service';

const SESSION = {
  accountId: 10,
  activeRole: 'ENGINEER',
  roles: ['ENGINEER'],
  accessTokenId: 't-1',
} as unknown as Parameters<AiConversationSnapshotService['resolveReadableSnapshot']>[0]['session'];

const DETAIL = {
  id: 7,
  requestId: null,
  requestNo: 'REQ-7',
  ownerAccountId: 10,
  ownerOrganizationId: 2,
  contentVersion: 3,
  createdAt: new Date('2026-11-18T09:00:00.000Z'),
  messages: [
    {
      id: 1,
      messageSeq: 1,
      turnNo: 1,
      role: 'USER',
      contentText: '问题一',
      contentVersion: 1,
      createdAt: new Date('2026-11-18T09:01:00.000Z'),
    },
    {
      id: 2,
      messageSeq: 2,
      turnNo: 1,
      role: 'ASSISTANT',
      contentText: '回答一',
      contentVersion: 2,
      createdAt: new Date('2026-11-18T09:02:00.000Z'),
    },
    {
      id: 3,
      messageSeq: 3,
      turnNo: 2,
      role: 'USER',
      contentText: '问题二',
      contentVersion: 3,
      createdAt: new Date('2026-11-18T09:03:00.000Z'),
    },
  ],
  analyses: [
    { questionMessageId: 1, status: 'SUCCEEDED', failureReason: null },
    { questionMessageId: 3, status: 'PENDING', failureReason: null },
  ],
  messageTurnNos: new Map<number, number | null>([
    [1, 1],
    [3, 2],
  ]),
};

describe('AiConversationSnapshotService（F05 固定范围）', () => {
  let queryService: { findVisibleDetail: jest.Mock };
  let service: AiConversationSnapshotService;

  beforeEach(() => {
    queryService = { findVisibleDetail: jest.fn().mockResolvedValue(DETAIL) };
    service = new AiConversationSnapshotService(
      queryService as unknown as AiConversationQueryService,
      {
        tryResolveForAccount: jest.fn().mockResolvedValue({ organizationId: 2 }),
      } as unknown as TrustedOrganizationContextQueryService,
      {
        findNicknamesByAccountIds: jest.fn().mockResolvedValue(new Map([[10, '工程师 A']])),
      } as unknown as AccountQueryService,
    );
  });

  it('请求版本高于当前版本：显式拒绝，不静默降级', async () => {
    await expect(
      service.resolveReadableSnapshot({ session: SESSION, conversationId: 7, contentVersion: 4 }),
    ).rejects.toMatchObject({ code: AI_CONVERSATION_ERROR.INVALID_PARAMS });
  });

  it('按选定版本截断：v2 只含前两条消息，截止序号为 2', async () => {
    const snapshot = await service.resolveReadableSnapshot({
      session: SESSION,
      conversationId: 7,
      contentVersion: 2,
    });

    expect(snapshot.contentVersion).toBe(2);
    expect(snapshot.messages.map((message) => message.messageSeq)).toEqual([1, 2]);
    expect(snapshot.lastMessageSeq).toBe(2);
  });

  it('后续写入不改变已选版本范围（同版本重复导出结果一致）', async () => {
    const first = await service.resolveReadableSnapshot({
      session: SESSION,
      conversationId: 7,
      contentVersion: 2,
    });
    // 模拟此后又写入新消息（版本推进），同一请求版本仍只看到 v2 范围
    queryService.findVisibleDetail.mockResolvedValue({
      ...DETAIL,
      contentVersion: 5,
      messages: [
        ...DETAIL.messages,
        {
          id: 4,
          messageSeq: 4,
          turnNo: 2,
          role: 'ASSISTANT',
          contentText: '回答二',
          contentVersion: 5,
          createdAt: new Date('2026-11-18T09:04:00.000Z'),
        },
      ],
    });

    const second = await service.resolveReadableSnapshot({
      session: SESSION,
      conversationId: 7,
      contentVersion: 2,
    });

    expect(second.lastMessageSeq).toBe(first.lastMessageSeq);
    expect(second.messages.map((message) => message.messageId)).toEqual(
      first.messages.map((message) => message.messageId),
    );
  });

  it('F05：回答在自己的写回版本里，读取问题那一版不含回答且不宣称完成', async () => {
    // 模拟真实写入顺序：问题 v2 → 回答在同一写回事务里推进到 v3
    queryService.findVisibleDetail.mockResolvedValue({
      ...DETAIL,
      contentVersion: 3,
      messages: [
        {
          id: 11,
          messageSeq: 1,
          turnNo: 1,
          role: 'USER',
          contentText: '问题一',
          contentVersion: 2,
          createdAt: new Date('2026-11-18T09:01:00.000Z'),
        },
        {
          id: 12,
          messageSeq: 2,
          turnNo: 1,
          role: 'ASSISTANT',
          contentText: '回答一',
          contentVersion: 3,
          createdAt: new Date('2026-11-18T09:02:00.000Z'),
        },
      ],
      analyses: [{ questionMessageId: 11, status: 'SUCCEEDED', failureReason: null }],
      messageTurnNos: new Map<number, number | null>([[11, 1]]),
    });

    const atQuestionVersion = await service.resolveReadableSnapshot({
      session: SESSION,
      conversationId: 7,
      contentVersion: 2,
    });
    const atAnswerVersion = await service.resolveReadableSnapshot({
      session: SESSION,
      conversationId: 7,
      contentVersion: 3,
    });

    expect(atQuestionVersion.messages.map((item) => item.messageId)).toEqual([11]);
    expect(atQuestionVersion.messages[0].turnState).toBe('UNKNOWN');
    expect(atAnswerVersion.messages.map((item) => item.messageId)).toEqual([11, 12]);
    expect(atAnswerVersion.messages[0].turnState).toBe('SUCCEEDED');
  });

  it('截止在中间态时如实标记轮次状态（半轮不美化）', async () => {
    const snapshot = await service.resolveReadableSnapshot({
      session: SESSION,
      conversationId: 7,
      contentVersion: 3,
    });

    const secondTurnQuestion = snapshot.messages.find((message) => message.messageSeq === 3);
    expect(secondTurnQuestion?.turnState).toBe('UNKNOWN');
  });

  it('P2-2：同一版本不随当前分析状态漂移（失败→重试→成功期间判定一致）', async () => {
    const readAtV3 = async (
      analyses: ReadonlyArray<{ questionMessageId: number; status: string }>,
    ) => {
      queryService.findVisibleDetail.mockResolvedValue({
        ...DETAIL,
        contentVersion: 3,
        analyses: analyses.map((item) => ({ ...item, failureReason: null })),
      });
      const snapshot = await service.resolveReadableSnapshot({
        session: SESSION,
        conversationId: 7,
        contentVersion: 3,
      });
      return {
        cutoff: snapshot.lastMessageSeq,
        ids: snapshot.messages.map((message) => message.messageId),
        states: snapshot.messages.map((message) => message.turnState),
      };
    };

    // 真实时序：首次受理 → 失败 → 正式重试再次挂起 → 成功，四次读取同一 v3
    const pending = await readAtV3([
      { questionMessageId: 1, status: 'SUCCEEDED' },
      { questionMessageId: 3, status: 'PENDING' },
    ]);
    const failed = await readAtV3([
      { questionMessageId: 1, status: 'SUCCEEDED' },
      { questionMessageId: 3, status: 'FAILED' },
    ]);
    const retrying = await readAtV3([
      { questionMessageId: 1, status: 'SUCCEEDED' },
      { questionMessageId: 3, status: 'RUNNING' },
    ]);
    const succeeded = await readAtV3([
      { questionMessageId: 1, status: 'SUCCEEDED' },
      { questionMessageId: 3, status: 'SUCCEEDED' },
    ]);

    expect(failed).toEqual(pending);
    expect(retrying).toEqual(pending);
    expect(succeeded).toEqual(pending);
    // 版本内有已保存回答的轮次恒为成功；无回答的轮次恒为「本版未收录回答」
    expect(pending.states).toEqual(['SUCCEEDED', 'SUCCEEDED', 'UNKNOWN']);
  });

  it('R039-01：失败版与重试版分别固定；实时状态和后续回答不改写之前的快照', async () => {
    const at = (contentVersion: number) =>
      service.resolveReadableSnapshot({ session: SESSION, conversationId: 7, contentVersion });
    const history = [
      { version: 3, state: 'PENDING' },
      { version: 4, state: 'FAILED' },
      { version: 5, state: 'PENDING' },
    ];
    for (const [index, live] of ['PENDING', 'FAILED', 'PENDING', 'SUCCEEDED'].entries()) {
      const version = 3 + index;
      queryService.findVisibleDetail.mockResolvedValue({
        ...DETAIL,
        contentVersion: version,
        analyses: [
          DETAIL.analyses[0],
          {
            ...DETAIL.analyses[1],
            status: live,
            exportStateHistory: JSON.stringify(history.filter((fact) => fact.version <= version)),
          },
        ],
        messages:
          index < 3
            ? DETAIL.messages
            : [
                ...DETAIL.messages,
                {
                  ...DETAIL.messages[2],
                  id: 4,
                  messageSeq: 4,
                  role: 'ASSISTANT',
                  contentVersion: 6,
                },
              ],
      });
      const expected = ['PENDING', 'FAILED', 'PENDING', 'SUCCEEDED'];
      for (let cutoff = 3; cutoff <= version; cutoff += 1) {
        const snapshot = await at(cutoff);
        expect(snapshot.messages.find((message) => message.messageId === 3)?.turnState).toBe(
          expected[cutoff - 3],
        );
        expect(snapshot.lastMessageSeq).toBe(cutoff === 6 ? 4 : 3);
      }
    }
  });
});
