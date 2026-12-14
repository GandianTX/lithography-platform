// scripts/mock-data/mock-data-orchestration.ts
//
// 装载器真实编排入口：CLI 与离线 spec 共用同一份调用顺序。
// 依赖全部注入（数据库执行器/文件端口/密码策略），离线可用替身验证编排本身：
//
//   目标守卫 → 只读归属预检（无锁） → 装载密码校验 →
//   事务{ 加锁复核 + 预检计划比对 → 目录认领 → 文件发布 → 受控写入 } → 提交后回读
//
// 安全语义：
// - 预检结果不是持久许可：加锁复核判定与预检不一致即在认领/发布之前拒绝；
// - 认领/发布之前发生的任何拒绝（漂移、缺密码、目标不符）零文件操作、零写入；
// - 数据库引用与文件发布顺序：先加锁复核归属，再发布文件，再写入引用它的行，同事务提交；
// - 事务未确认提交但文件已发布时：文件与认领一并保留（可能已被引用），不自动删除；
// - 全流程没有任何删除操作。

import {
  decideMockDataPlan,
  type MockDataApplyResult,
  type MockDataPlan,
  type MockDataState,
} from './mock-data-plan';
import type { MockDataDataset } from './mock-data-dataset';
import type { MockDataTargetFacts } from './mock-data-target';
import type { FieldCipher } from '@src/infrastructure/field-encryption/field-encryption.cipher';

export interface MockDirectoryClaimResult {
  readonly directory: string;
}

export interface MockFilePublicationResult {
  readonly status: 'PUBLISHED' | 'UNCHANGED';
  readonly publishedPath: string;
  readonly stagingPath: string;
}

export interface MockFileVerificationResult {
  readonly status: 'PRESENT' | 'MISSING' | 'MISMATCH';
}

export interface MockDataWriteFlowDeps {
  readonly dataset: MockDataDataset;
  readonly cipher: FieldCipher;
  /** 目标守卫（连接后、任何归属读取前）。 */
  readonly assertTarget: () => Promise<MockDataTargetFacts>;
  /** 归属读取；lock=true 时必须运行在事务内（SELECT ... FOR UPDATE）。 */
  readonly readState: (lock: boolean) => Promise<MockDataState>;
  /** 事务边界；编排内部的加锁复核/认领/发布/写入都在其回调中执行。 */
  readonly inTransaction: <T>(fn: () => Promise<T>) => Promise<T>;
  /** 目录认领（幂等 marker）。 */
  readonly claimDirectory: (database: string, serverUuid: string) => MockDirectoryClaimResult;
  /** 正式文件发布（暂存→无覆盖硬链接）。 */
  readonly publishFile: () => MockFilePublicationResult;
  /** 提交后回读核对。 */
  readonly verifyFile: () => MockFileVerificationResult;
  /** 受控写入（必须使用事务内执行器）。 */
  readonly apply: (plan: MockDataPlan, passwordHash: string | null) => Promise<MockDataApplyResult>;
  /** 装载密码（来自显式私有配置，不打印）。 */
  readonly loaderPassword: string | null;
  readonly assertPasswordPolicy: (label: string, password: string) => void;
  readonly hashPassword: (password: string) => string;
}

export interface MockDataWriteFlowResult {
  readonly target: MockDataTargetFacts;
  readonly plan: MockDataPlan;
  readonly claim: MockDirectoryClaimResult;
  readonly publication: MockFilePublicationResult;
  readonly apply: MockDataApplyResult;
  readonly postVerification: MockFileVerificationResult;
  /** 预检阶段目标库中是否已存在数据集账号（决定 API 同源证据口径）。 */
  readonly precheckAccountsExisted: boolean;
}

function planDecisionShape(plan: MockDataPlan): string {
  return JSON.stringify({
    createOrganization: plan.createOrganization,
    accountPlans: plan.accountPlans,
    createMembershipFor: plan.createMembershipFor,
    createEquipmentModel: plan.createEquipmentModel,
    businessChain: plan.businessChain,
  });
}

/** 预检结果不是持久许可：加锁复核的判定必须与预检完全一致。 */
export function assertPlanUnchangedSincePrecheck(
  precheck: MockDataPlan,
  locked: MockDataPlan,
): void {
  if (planDecisionShape(precheck) !== planDecisionShape(locked)) {
    throw new Error(
      '预检通过后加锁复核发现数据已变化（预检结果不作持久许可）；已在目录认领与文件发布之前拒绝，请重新预检后再装载',
    );
  }
}

/** 只报告装载器读到的密文兼容性；两个结果都不证明运行中的 API 同源。 */
export type MockApiSameSourceEvidence =
  'EXISTING_META_DIGEST_DECRYPTS_API_UNVERIFIED' | 'UNPROVABLE_EMPTY_TARGET';

export function resolveApiSameSourceEvidence(
  precheckAccountsExisted: boolean,
): MockApiSameSourceEvidence {
  return precheckAccountsExisted
    ? 'EXISTING_META_DIGEST_DECRYPTS_API_UNVERIFIED'
    : 'UNPROVABLE_EMPTY_TARGET';
}

/** 写入模式编排入口（CLI 与离线 spec 共用）。 */
export async function runMockDataWriteFlow(
  deps: MockDataWriteFlowDeps,
): Promise<MockDataWriteFlowResult> {
  const target = await deps.assertTarget();

  const preState = await deps.readState(false);
  const prePlan = decideMockDataPlan(preState, deps.dataset, deps.cipher);
  const precheckAccountsExisted = [...preState.accounts.values()].some(
    (account) => account !== null,
  );

  let passwordHash: string | null = null;
  if (prePlan.accountPlans.some((accountPlan) => accountPlan.create)) {
    if (!deps.loaderPassword) {
      throw new Error(
        '本仓库尚无固定账号，需要创建账号，但未提供装载密码；已在目录认领与文件发布之前拒绝（零认领、零发布、零写入）',
      );
    }
    deps.assertPasswordPolicy('MOCK_XC 固定账号', deps.loaderPassword);
    passwordHash = deps.hashPassword(deps.loaderPassword);
  }

  // 文件操作记录：供失败路径的保留诊断使用（只记录，不删除）。
  const fileOps: {
    claim: MockDirectoryClaimResult | null;
    publication: MockFilePublicationResult | null;
  } = { claim: null, publication: null };
  let applyResult: MockDataApplyResult;
  try {
    applyResult = await deps.inTransaction(async () => {
      const lockedState = await deps.readState(true);
      const lockedPlan = decideMockDataPlan(lockedState, deps.dataset, deps.cipher);
      assertPlanUnchangedSincePrecheck(prePlan, lockedPlan);
      fileOps.claim = deps.claimDirectory(target.database, target.serverUuid);
      fileOps.publication = deps.publishFile();
      return await deps.apply(lockedPlan, passwordHash);
    });
  } catch (caught) {
    const originalMessage = caught instanceof Error ? caught.message : String(caught);
    if (fileOps.publication !== null) {
      throw new Error(
        `${originalMessage}；注意：正式文件已发布但事务未确认提交，文件连同目录认领一并保留（可能已被引用），不自动删除：${fileOps.publication.publishedPath}`,
        { cause: caught },
      );
    }
    if (fileOps.claim !== null) {
      throw new Error(
        `${originalMessage}；注意：目录已认领（marker 已写入）但事务未确认提交，认领保留不自动删除：${fileOps.claim.directory}`,
        { cause: caught },
      );
    }
    throw caught instanceof Error ? caught : new Error(originalMessage);
  }

  const postVerification = deps.verifyFile();
  if (postVerification.status !== 'PRESENT') {
    throw new Error(
      `事务已提交但原件回读为 ${postVerification.status}；文件与登记可能不一致，请人工核对（本轮未做任何删除）`,
    );
  }

  return {
    target,
    plan: prePlan,
    claim: fileOps.claim as MockDirectoryClaimResult,
    publication: fileOps.publication as MockFilePublicationResult,
    apply: applyResult,
    postVerification,
    precheckAccountsExisted,
  };
}

export interface MockDataPrecheckFlowDeps {
  readonly dataset: MockDataDataset;
  readonly cipher: FieldCipher;
  readonly assertTarget: () => Promise<MockDataTargetFacts>;
  readonly readState: (lock: boolean) => Promise<MockDataState>;
  readonly verifyFile: () => MockFileVerificationResult;
}

export interface MockDataPrecheckFlowResult {
  readonly target: MockDataTargetFacts;
  readonly plan: MockDataPlan;
  readonly fileVerification: MockFileVerificationResult;
  readonly precheckAccountsExisted: boolean;
}

/** 预检模式编排入口：零认领、零发布、零写入。 */
export async function runMockDataPrecheckFlow(
  deps: MockDataPrecheckFlowDeps,
): Promise<MockDataPrecheckFlowResult> {
  const target = await deps.assertTarget();
  const state = await deps.readState(false);
  const plan = decideMockDataPlan(state, deps.dataset, deps.cipher);
  const fileVerification = deps.verifyFile();
  return {
    target,
    plan,
    fileVerification,
    precheckAccountsExisted: [...state.accounts.values()].some((account) => account !== null),
  };
}
