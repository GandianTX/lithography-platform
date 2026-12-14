// scripts/mock-data/mock-data-orchestration.spec.ts
// 离线单测：从真实编排入口（runMockDataWriteFlow / runMockDataPrecheckFlow）验证——
// 同键异主、缺装载密码、预检后数据变化时必须零目录认领、零正式文件发布、零数据库写入；
// 合法路径的数据库引用与文件发布顺序；事务未确认提交时文件保留不删除。

import { createFieldCipher } from '@src/infrastructure/field-encryption/field-encryption.cipher';

import { MOCK_XC_DATASET, computeMockOriginalFileBytesForDataset } from './mock-data-dataset';
import {
  assertPlanUnchangedSincePrecheck,
  resolveApiSameSourceEvidence,
  runMockDataPrecheckFlow,
  runMockDataWriteFlow,
  type MockDataWriteFlowDeps,
} from './mock-data-orchestration';
import type { MockAccountState, MockDataApplyResult, MockDataState } from './mock-data-plan';
import type { MockDataTargetFacts } from './mock-data-target';

const TEST_CIPHER = createFieldCipher('0123456789abcdef', '0123456789abcdef');
const VALID_PASSWORD = 'Str0ng!Passw0rd';

const TARGET_FACTS: MockDataTargetFacts = {
  database: 'lithography_mock_xc_dev',
  serverUuid: '11111111-2222-3333-4444-555555555555',
  serverVersion: '8.0.46',
  executedMigrationCount: 57,
  migrationFingerprint: 'f'.repeat(64),
};

function accountState(
  loginName: 'mock_xc_cust01' | 'mock_xc_eng01',
  overrides: Partial<MockAccountState> = {},
): MockAccountState {
  const spec = MOCK_XC_DATASET.accounts.find((account) => account.loginName === loginName);
  if (!spec) {
    throw new Error('数据集缺少账号定义');
  }
  const id = spec.role === 'CUSTOMER' ? 402 : 403;
  return {
    id,
    identityHint: spec.role,
    accountUuid: spec.accountUuid,
    status: 'ACTIVE',
    infoId: id + 1000,
    customerOrganizationId: spec.role === 'CUSTOMER' ? 401 : null,
    accessGroup: [spec.role],
    metaDigest: TEST_CIPHER.encrypt(JSON.stringify([spec.role])),
    membership: { memberRole: spec.role, status: 'ACTIVE' },
    ...overrides,
  };
}

function fullState(): MockDataState {
  const accounts = new Map<string, MockAccountState | null>();
  accounts.set('mock_xc_cust01', accountState('mock_xc_cust01'));
  accounts.set('mock_xc_eng01', accountState('mock_xc_eng01'));
  const fileBytes = computeMockOriginalFileBytesForDataset(MOCK_XC_DATASET);
  return {
    organization: {
      id: 401,
      name: MOCK_XC_DATASET.organization.name,
      shortName: MOCK_XC_DATASET.organization.shortName,
      kind: MOCK_XC_DATASET.organization.kind,
      status: 'ACTIVE',
      isServiceProvider: 1,
      isManagedCompany: 0,
    },
    accounts,
    equipmentModel: { id: 404, name: MOCK_XC_DATASET.equipmentModel.name, enabled: 1 },
    storedFile: {
      uploadedByAccountId: 402,
      ownerOrganizationId: 401,
      storageReference: MOCK_XC_DATASET.originalFile.storageReference,
      originalFilename: MOCK_XC_DATASET.originalFile.originalFilename,
      mimeType: MOCK_XC_DATASET.originalFile.mimeType,
      byteSize: String(fileBytes.byteSize),
      checksumSha256: fileBytes.sha256,
      status: 'VALID',
      businessType: 'REPAIR_REQUEST',
      businessId: '405',
      uploadContextId: MOCK_XC_DATASET.originalFile.uploadContextId,
      bindingStatus: 'BOUND',
    },
    intake: {
      id: 405,
      customerAccountId: 402,
      customerOrganizationId: 401,
      serviceOrganizationId: 401,
      equipmentModelId: 404,
      fileId: MOCK_XC_DATASET.originalFile.fileId,
      analysisStatus: 'WAITING',
      analysisGeneration: 0,
      convertedRequestId: 406,
      deletedAt: null,
    },
    repair: {
      id: 406,
      recordUuid: MOCK_XC_DATASET.repairRequest.repairRecordUuid,
      intakeId: 405,
      customerAccountId: 402,
      customerOrganizationId: 401,
      serviceOrganizationId: 401,
      ownerOrganizationId: 401,
      equipmentModelId: 404,
      isAccepted: 0,
      acceptedByEngineerAccountId: null,
      isHistorical: 0,
      deprecated: 0,
      deletedAt: null,
      closureStatus: 'OPEN',
    },
  };
}

function driftState(): MockDataState {
  const base = fullState();
  const accounts = new Map<string, MockAccountState | null>(base.accounts);
  accounts.set('mock_xc_cust01', accountState('mock_xc_cust01', { identityHint: 'ENGINEER' }));
  return { ...base, accounts };
}

function emptyState(): MockDataState {
  const accounts = new Map<string, MockAccountState | null>();
  accounts.set('mock_xc_cust01', null);
  accounts.set('mock_xc_eng01', null);
  return {
    organization: null,
    accounts,
    equipmentModel: null,
    storedFile: null,
    intake: null,
    repair: null,
  };
}

function fakeApplyResult(): MockDataApplyResult {
  return {
    created: {
      organization: true,
      accounts: ['mock_xc_cust01', 'mock_xc_eng01'],
      memberships: ['mock_xc_cust01', 'mock_xc_eng01'],
      equipmentModel: true,
      businessChain: true,
    },
    unchanged: {
      organization: false,
      accounts: [],
      equipmentModel: false,
      businessChain: false,
    },
    ids: {
      organizationId: 5000,
      accountIds: { mock_xc_cust01: 5001, mock_xc_eng01: 5002 },
      equipmentModelId: 5003,
      fileId: MOCK_XC_DATASET.originalFile.fileId,
      intakeId: 5004,
      repairRequestId: 5005,
    },
  };
}

interface SpyState {
  readonly calls: {
    target: number;
    readNoLock: number;
    readLock: number;
    claim: number;
    publish: number;
    verify: number;
    apply: number;
  };
  readonly order: string[];
  txActive: boolean;
}

function makeDeps(options: {
  precheckState: MockDataState;
  lockedState?: MockDataState;
  loaderPassword?: string | null;
  applyError?: Error;
}): { deps: MockDataWriteFlowDeps; spy: SpyState } {
  const spy: SpyState = {
    calls: { target: 0, readNoLock: 0, readLock: 0, claim: 0, publish: 0, verify: 0, apply: 0 },
    order: [],
    txActive: false,
  };
  const lockedState = options.lockedState ?? options.precheckState;
  const deps: MockDataWriteFlowDeps = {
    dataset: MOCK_XC_DATASET,
    cipher: TEST_CIPHER,
    assertTarget: () => {
      spy.calls.target += 1;
      spy.order.push('target');
      return Promise.resolve(TARGET_FACTS);
    },
    readState: (lock: boolean) => {
      if (lock) {
        spy.calls.readLock += 1;
        spy.order.push('readLock');
        if (!spy.txActive) {
          return Promise.reject(new Error('加锁读取必须运行在事务内'));
        }
        return Promise.resolve(lockedState);
      }
      spy.calls.readNoLock += 1;
      spy.order.push('readNoLock');
      return Promise.resolve(options.precheckState);
    },
    inTransaction: async (fn) => {
      spy.txActive = true;
      spy.order.push('txBegin');
      try {
        return await fn();
      } finally {
        spy.txActive = false;
        spy.order.push('txEnd');
      }
    },
    claimDirectory: () => {
      spy.calls.claim += 1;
      spy.order.push('claim');
      return { directory: '/srv/mock-data/lithography_mock_xc_dev' };
    },
    publishFile: () => {
      spy.calls.publish += 1;
      spy.order.push('publish');
      return {
        status: 'PUBLISHED',
        publishedPath: '/srv/mock-data/lithography_mock_xc_dev/mock-original.txt',
        stagingPath: '/srv/mock-data/lithography_mock_xc_dev/.mock-data-staging-x',
      };
    },
    verifyFile: () => {
      spy.calls.verify += 1;
      spy.order.push('verify');
      return { status: 'PRESENT' };
    },
    apply: () => {
      spy.calls.apply += 1;
      spy.order.push('apply');
      if (options.applyError) {
        return Promise.reject(options.applyError);
      }
      return Promise.resolve(fakeApplyResult());
    },
    loaderPassword: options.loaderPassword === undefined ? VALID_PASSWORD : options.loaderPassword,
    assertPasswordPolicy: (label, password) => {
      spy.order.push('passwordPolicy');
      if (password.includes('weak')) {
        throw new Error(`${label} 的密码不符合项目密码策略`);
      }
    },
    hashPassword: () => {
      spy.order.push('hashPassword');
      return 'stub-hash';
    },
  };
  return { deps, spy };
}

describe('写入编排：拒绝路径必须零认领、零发布、零写入', () => {
  it('同键异主（角色漂移）在预检即拒绝，且未认领目录、未发布文件、未写入数据库', async () => {
    const { deps, spy } = makeDeps({ precheckState: driftState() });
    await expect(runMockDataWriteFlow(deps)).rejects.toThrow(/同键异主/);
    expect(spy.calls.claim).toBe(0);
    expect(spy.calls.publish).toBe(0);
    expect(spy.calls.apply).toBe(0);
    expect(spy.calls.readLock).toBe(0);
  });

  it('缺少装载密码时在密码校验处拒绝，且零认领、零发布、零写入', async () => {
    const { deps, spy } = makeDeps({ precheckState: emptyState(), loaderPassword: null });
    await expect(runMockDataWriteFlow(deps)).rejects.toThrow(/装载密码/);
    expect(spy.calls.claim).toBe(0);
    expect(spy.calls.publish).toBe(0);
    expect(spy.calls.apply).toBe(0);
    expect(spy.calls.readLock).toBe(0);
  });

  it('装载密码不合规时在策略校验处拒绝，且零认领、零发布、零写入', async () => {
    const { deps, spy } = makeDeps({
      precheckState: emptyState(),
      loaderPassword: 'weak-password',
    });
    await expect(runMockDataWriteFlow(deps)).rejects.toThrow(/密码不符合项目密码策略/);
    expect(spy.calls.claim).toBe(0);
    expect(spy.calls.publish).toBe(0);
    expect(spy.calls.apply).toBe(0);
    expect(spy.calls.readLock).toBe(0);
  });

  it('预检通过但加锁复核发现数据已变化：在认领与发布之前拒绝', async () => {
    const { deps, spy } = makeDeps({ precheckState: emptyState(), lockedState: fullState() });
    await expect(runMockDataWriteFlow(deps)).rejects.toThrow(/预检结果不作持久许可|数据已变化/);
    expect(spy.calls.claim).toBe(0);
    expect(spy.calls.publish).toBe(0);
    expect(spy.calls.apply).toBe(0);
    expect(spy.order).toContain('readLock');
  });
});

describe('写入编排：合法路径顺序与文件保留语义', () => {
  it('合法路径顺序为目标守卫→预检→密码校验→事务→加锁复核→认领→发布→写入→提交后回读', async () => {
    const { deps, spy } = makeDeps({ precheckState: emptyState() });
    const result = await runMockDataWriteFlow(deps);
    expect(result.apply.created.businessChain).toBe(true);
    expect(spy.calls.claim).toBe(1);
    expect(spy.calls.publish).toBe(1);
    expect(spy.calls.apply).toBe(1);
    expect(spy.calls.verify).toBe(1);
    expect(spy.order.indexOf('readLock')).toBeGreaterThan(spy.order.indexOf('passwordPolicy'));
    expect(spy.order.indexOf('claim')).toBeGreaterThan(spy.order.indexOf('readLock'));
    expect(spy.order.indexOf('publish')).toBeGreaterThan(spy.order.indexOf('claim'));
    expect(spy.order.indexOf('apply')).toBeGreaterThan(spy.order.indexOf('publish'));
    expect(spy.order.indexOf('verify')).toBeGreaterThan(spy.order.indexOf('txEnd'));
  });

  it('发布成功但写入失败：错误注明文件已保留不删除，且不做提交后回读', async () => {
    const { deps, spy } = makeDeps({
      precheckState: emptyState(),
      applyError: new Error('条件更新未命中恰 1 行'),
    });
    await expect(runMockDataWriteFlow(deps)).rejects.toThrow(/事务未确认提交.*保留.*不自动删除/);
    expect(spy.calls.claim).toBe(1);
    expect(spy.calls.publish).toBe(1);
    expect(spy.calls.apply).toBe(1);
    expect(spy.calls.verify).toBe(0);
  });

  it('发布之前失败（无认领无发布）时错误不携带文件保留附注', async () => {
    const { deps } = makeDeps({ precheckState: driftState() });
    await expect(runMockDataWriteFlow(deps)).rejects.toThrow(/^((?!事务未确认提交).)*$/);
  });
});

describe('预检编排：零认领、零发布、零写入', () => {
  it('预检流程只做目标守卫、无锁归属读取与文件只读核对', async () => {
    const { deps, spy } = makeDeps({ precheckState: emptyState() });
    const result = await runMockDataPrecheckFlow({
      dataset: deps.dataset,
      cipher: deps.cipher,
      assertTarget: deps.assertTarget,
      readState: deps.readState,
      verifyFile: deps.verifyFile,
    });
    expect(result.plan.businessChain).toBe('CREATE');
    expect(result.fileVerification.status).toBe('PRESENT');
    expect(spy.calls.claim).toBe(0);
    expect(spy.calls.publish).toBe(0);
    expect(spy.calls.apply).toBe(0);
    expect(spy.calls.readLock).toBe(0);
  });
});

describe('预检-加锁计划比对', () => {
  it('判定形状一致时通过；任一判定变化即拒绝', () => {
    expect(() =>
      assertPlanUnchangedSincePrecheck(
        {
          createOrganization: true,
          accountPlans: [{ loginName: 'a', create: true }],
          createMembershipFor: ['a'],
          createEquipmentModel: true,
          businessChain: 'CREATE',
          resolved: { organizationId: null, accountIds: {}, equipmentModelId: null },
        },
        {
          createOrganization: true,
          accountPlans: [{ loginName: 'a', create: true }],
          createMembershipFor: ['a'],
          createEquipmentModel: true,
          businessChain: 'CREATE',
          resolved: { organizationId: 1, accountIds: { a: 2 }, equipmentModelId: 3 },
        },
      ),
    ).not.toThrow();
    expect(() =>
      assertPlanUnchangedSincePrecheck(
        {
          createOrganization: true,
          accountPlans: [{ loginName: 'a', create: true }],
          createMembershipFor: ['a'],
          createEquipmentModel: true,
          businessChain: 'CREATE',
          resolved: { organizationId: null, accountIds: {}, equipmentModelId: null },
        },
        {
          createOrganization: false,
          accountPlans: [{ loginName: 'a', create: false }],
          createMembershipFor: [],
          createEquipmentModel: false,
          businessChain: 'UNCHANGED',
          resolved: { organizationId: 1, accountIds: { a: 2 }, equipmentModelId: 3 },
        },
      ),
    ).toThrow(/预检结果不作持久许可/);
  });
});

describe('加密同源证据口径：装载器可解密 ≠ API 已核对同源', () => {
  it('空目标（无既有账号）证据为 UNPROVABLE_EMPTY_TARGET，离线结果不声称 API 同源', () => {
    expect(resolveApiSameSourceEvidence(false)).toBe('UNPROVABLE_EMPTY_TARGET');
    expect(resolveApiSameSourceEvidence(false)).not.toBe(
      'EXISTING_META_DIGEST_DECRYPTS_API_UNVERIFIED',
    );
  });

  it('预检发现既有数据集账号（meta_digest 已解密核对通过）只标记装载器可解密，不能证明 API 同源', async () => {
    const { deps } = makeDeps({ precheckState: fullState() });
    const result = await runMockDataPrecheckFlow({
      dataset: deps.dataset,
      cipher: deps.cipher,
      assertTarget: deps.assertTarget,
      readState: deps.readState,
      verifyFile: deps.verifyFile,
    });
    expect(result.precheckAccountsExisted).toBe(true);
    expect(resolveApiSameSourceEvidence(result.precheckAccountsExisted)).toBe(
      'EXISTING_META_DIGEST_DECRYPTS_API_UNVERIFIED',
    );
  });

  it('空库预检 precheckAccountsExisted=false：离线证据到不了 VERIFIED，只报告装载器本地往返', async () => {
    const { deps } = makeDeps({ precheckState: emptyState() });
    const result = await runMockDataPrecheckFlow({
      dataset: deps.dataset,
      cipher: deps.cipher,
      assertTarget: deps.assertTarget,
      readState: deps.readState,
      verifyFile: deps.verifyFile,
    });
    expect(result.precheckAccountsExisted).toBe(false);
    expect(resolveApiSameSourceEvidence(result.precheckAccountsExisted)).toBe(
      'UNPROVABLE_EMPTY_TARGET',
    );
  });
});
