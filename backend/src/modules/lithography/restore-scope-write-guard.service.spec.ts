// src/modules/lithography/restore-scope-write-guard.service.spec.ts

/**
 * 恢复期写入冻结守卫的定向测试（任务 09 新计划第 04 项）。
 *
 * 守住三条：
 * 1. **口径一致**：被写行落在哪个公司的数据区，就用哪个公司去判定冻结；
 * 2. **不误伤**：行不存在／归属为空 ⇒ 不属于任何公司数据区 ⇒ 不受冻结影响；
 * 3. **父表归属**：AI 会话按工单归属（父表）判定，而不是只看会话自身归属列。
 */
import { createTypeOrmPersistenceTransactionContext } from '@src/infrastructure/database/transaction/typeorm-persistence-transaction-context';

import { RestoreScopeWriteGuardService } from './restore-scope-write-guard.service';

type RepoStub = { findOne: jest.Mock };

function repoStub(row: Record<string, unknown> | null): RepoStub {
  return { findOne: jest.fn().mockResolvedValue(row) };
}

function buildGuard(options: {
  request?: Record<string, unknown> | null;
  intake?: Record<string, unknown> | null;
  conversation?: Record<string, unknown> | null;
  analysis?: Record<string, unknown> | null;
  document?: Record<string, unknown> | null;
  heldOrganizationId?: number;
}) {
  const assertBusinessWritableInTransaction = jest.fn(
    ({ organizationId }: { organizationId: number }) =>
      organizationId === options.heldOrganizationId
        ? Promise.reject(new Error('fixture hold'))
        : Promise.resolve(),
  );
  const requestRepo = { ...repoStub(options.request ?? null), target: 'request' };
  const intakeRepo = { ...repoStub(options.intake ?? null), target: 'intake' };
  const transactionContext = createTypeOrmPersistenceTransactionContext({
    getRepository: (target: string) => (target === 'request' ? requestRepo : intakeRepo),
  } as never);
  const service = new RestoreScopeWriteGuardService(
    { assertBusinessWritableInTransaction } as never,
    requestRepo as never,
    intakeRepo as never,
    repoStub(options.conversation ?? null) as never,
    repoStub(options.analysis ?? null) as never,
    repoStub(options.document ?? null) as never,
  );
  return { service, assertBusinessWritableInTransaction, transactionContext };
}

describe('恢复期写入冻结守卫（任务 09 新计划第 04 项）', () => {
  it('工单数据区：按工单自身归属公司判定', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      request: { id: 7, ownerOrganizationId: 4 },
    });
    await service.assertRequestScopeWritable(7, transactionContext);
    expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
      organizationId: 4,
      transactionContext,
    });
  });

  it('报修原稿数据区：按服务公司判定（与备份范围口径一致）', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      intake: { id: 3, serviceOrganizationId: 5 },
    });
    await service.assertIntakeScopeWritable(3, transactionContext);
    expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
      organizationId: 5,
      transactionContext,
    });
  });

  it.each([4, 9])(
    '合法 A 报 B 修：首析认领／终态／重试共用的守卫只检查工单 owner A（冻结 %i）',
    async (heldOrganizationId) => {
      const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
        intake: { id: 3, convertedRequestId: 7, serviceOrganizationId: 9 },
        request: { id: 7, ownerOrganizationId: 4 },
        heldOrganizationId,
      });
      const result = service.assertIntakeScopeWritable(3, transactionContext);
      if (heldOrganizationId === 4) {
        await expect(result).rejects.toThrow('fixture hold');
      } else {
        await expect(result).resolves.toBeUndefined();
      }
      expect(assertBusinessWritableInTransaction).toHaveBeenCalledTimes(1);
      expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
        organizationId: 4,
        transactionContext,
      });
    },
  );

  it('原稿单边关联不误判为未转，不放行写入', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      intake: { id: 3, convertedRequestId: null, serviceOrganizationId: 9 },
      request: { id: 7, ownerOrganizationId: 4 },
    });
    await expect(service.assertIntakeScopeWritable(3, transactionContext)).rejects.toThrow(
      '无法确认原稿所属公司',
    );
    expect(assertBusinessWritableInTransaction).not.toHaveBeenCalled();
  });

  it('AI 会话：按**父表（工单）**归属判定，不只看会话自身归属列', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      conversation: { id: 11, ownerOrganizationId: null, requestId: 9 },
      request: { id: 9, ownerOrganizationId: 4 },
    });
    await service.assertConversationScopeWritable(11, transactionContext);
    expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
      organizationId: 4,
      transactionContext,
    });
  });

  it('AI 会话未挂接工单：回落到会话自身归属列', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      conversation: { id: 11, ownerOrganizationId: 6, requestId: null },
    });
    await service.assertConversationScopeWritable(11, transactionContext);
    expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
      organizationId: 6,
      transactionContext,
    });
  });

  it('AI 分析行：按问题 UUID 定位会话后再判定', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      analysis: { questionUuid: 'q-1', conversationId: 11 },
      conversation: { id: 11, ownerOrganizationId: null, requestId: 9 },
      request: { id: 9, ownerOrganizationId: 4 },
    });
    await service.assertAnalysisScopeWritable('q-1', transactionContext);
    expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
      organizationId: 4,
      transactionContext,
    });
  });

  it('资料数据区：按资料自身归属公司判定', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      document: { id: 21, ownerOrganizationId: 5 },
    });
    await service.assertDocumentScopeWritable(21, transactionContext);
    expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
      organizationId: 5,
      transactionContext,
    });
  });

  it('行不存在 ⇒ 不属于任何公司数据区 ⇒ 不受冻结影响（不误伤）', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({});
    await service.assertRequestScopeWritable(404, transactionContext);
    await service.assertIntakeScopeWritable(404, transactionContext);
    await service.assertConversationScopeWritable(404, transactionContext);
    await service.assertAnalysisScopeWritable('missing', transactionContext);
    await service.assertDocumentScopeWritable(404, transactionContext);
    for (const call of assertBusinessWritableInTransaction.mock.calls) {
      expect(call[0]).toEqual({ organizationId: null, transactionContext });
    }
  });

  it('归属为空的行不落到任何公司（与备份/恢复范围口径一致）', async () => {
    const { service, assertBusinessWritableInTransaction, transactionContext } = buildGuard({
      request: { id: 7, ownerOrganizationId: null },
    });
    await service.assertRequestScopeWritable(7, transactionContext);
    expect(assertBusinessWritableInTransaction).toHaveBeenCalledWith({
      organizationId: null,
      transactionContext,
    });
  });
});
