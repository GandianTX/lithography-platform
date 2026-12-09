// e2e/registration-organization-name-fault.spec.ts
// B 复审第二轮 P2-01 / P2-02 的**故意失败**反例（真实 MySQL + 真实浏览器）。
//
// 只在显式开关下运行（正常入口通过 testIgnore 排除，不会污染常规回归）：
//   E2E_REG_NM_FAULT=1 E2E_ALLOW_PHYSICAL_CLEANUP=1 E2E_DEDICATED_DB_NAME=lithography_work_e2e \
//     npm run test:e2e:real-backend-dedicated -- registration-organization-name-fault
//
// 覆盖：
// - A（红测）：注册已成功返回账号 ID、在 UI 确认前中断——修复前账号/资料/成员/手填公司
//   全部在账外；修复后响应一到即入账，afterAll 收尾后本轮零残留、哨兵不变、原故障可见。
// - B：公司插入拿到 LAST_INSERT_ID() 后回读失败——真实 ID 不丢，可按台账精确回收。
// - C：账外 base_user_info 指向本轮公司——必须在首删前被 guard 拒绝，实际 DELETE 为 0。
// - D：账外 organization_membership 指向本轮账号——同样首删前拒绝，DELETE 为 0。
// - E：合法完整台账 + 后序删除失败——事务内探针证明前序 DELETE 已执行，且整批回滚。
// - F：成功响应在客户端边界丢失——UI 先失败，提交结论仍是「待确认」。
// - G：重复账号——只认业务细码，结论为「明确拒绝」，本轮零新增。
// - H（S4-A）：待确认只读核查被注入故障——已登记夹具仍按真实 ID 回收，独立台账哨兵
//   不被误动；报告同时保留原注入失败与「核查未完成」。
// - I（S4-B）：注册已提交、浏览器只收到普通 GraphQL 执行错误——结论「待确认」，
//   账号与关联数据不自动入账、不被删除（收尾后按真实 ID 读回）。

import { expect, test } from '@playwright/test';

import {
  mysqlQuery,
  readBackendEnv,
  resolveRealBackendPrerequisite,
  runGuardedFixtureWrite,
} from './helpers/real-backend';
import {
  describeCaptureDiagnosis,
  type RegistrationCapture,
  startRegistrationCapture,
} from './helpers/registration-response-capture';
import {
  cleanupRegistrationRound,
  createRegistrationRoundLedger,
  discoverRegistrationRoundReferences,
  insertRegistrationRoundOrganization,
  isRegistrationRoundLedgerEmpty,
  readRegistrationRoundOrganization,
  registerRegistrationRoundAccount,
  registerRegistrationRoundMembership,
  registerRegistrationRoundUserInfo,
  type RegistrationRoundOrganizationFacts,
} from './helpers/registration-round-cleanup';
import {
  createRegistrationAttemptProbe,
  REGISTRATION_PROBE_FAULT_ENV,
  resolvePendingAccountCount,
  resolveRegistrationProbeQuery,
  runRegistrationTeardown,
} from './helpers/registration-teardown';

const FAULT_ENABLED = process.env.E2E_REG_NM_FAULT === '1';
const RUN_TAG = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const NAME_PREFIX = `E2E-FAULT-${RUN_TAG}-`;
const CODE_PREFIX = `E2E_FAULT_${RUN_TAG}_`;
const TARGET_NAME = `${NAME_PREFIX}TARGET`;
const LOGIN_PASSWORD = 'Str0ng!Passw0rd';
const HINT = '发现同名公司，可从名单选择；手填名称不会自动合并。';
const SUCCESS = '账号已开通，请使用登录邮箱与密码登录。';

const faultEmail = (suffix: string): string => `e2e.fault.${RUN_TAG}.${suffix}@example.com`;
const LOGIN_EMAIL = faultEmail('a');

const utf8Hex = (value: string): string => Buffer.from(value, 'utf8').toString('hex').toUpperCase();

const guardedWrite = (sql: string): string => runGuardedFixtureWrite(readBackendEnv(), sql);

const readRow = (output: string): string[] => {
  const lines = output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const last = lines.at(-1);
  if (last === undefined) {
    throw new Error(`夹具写入未返回结果：${JSON.stringify(output)}`);
  }
  return last.split('\t');
};

const countById = (table: string, id: number): number =>
  Number(mysqlQuery(`SELECT COUNT(*) FROM ${table} WHERE id = ${id}`));

/** 服务器侧 DELETE 计数：用于证明「guard 拒绝时实际 DELETE 为 0」 */
const readDeleteCounter = (): number => {
  const [, value] = mysqlQuery("SHOW GLOBAL STATUS LIKE 'Com_delete'").split('\t');
  return Number(value);
};

const readErrorField = (error: unknown, field: 'stdout' | 'stderr'): string => {
  if (!(error instanceof Error)) {
    return '';
  }
  const value = (error as unknown as Record<string, unknown>)[field];
  if (typeof value === 'string') {
    return value;
  }
  return Buffer.isBuffer(value) ? value.toString('utf8') : '';
};

const readMysqlErrorText = (error: unknown): string =>
  error instanceof Error ? `${error.message}\n${readErrorField(error, 'stderr')}` : String(error);

interface AccountFixture {
  readonly accountId: number;
  readonly userInfoId: number | null;
}

/** 直接建一条外部合成账号（可带资料），不经注册用例 */
function insertAccountFixture(input: {
  readonly loginEmail: string;
  readonly nickname: string;
  readonly customerOrganizationId: number | null;
  readonly withUserInfo: boolean;
}): AccountFixture {
  const statements = [
    `INSERT INTO base_user_account (login_name, login_email, login_password, status, identity_hint) VALUES (NULL, CONVERT(UNHEX('${utf8Hex(input.loginEmail)}') USING utf8mb4), 'e2e-fault-not-used', 'ACTIVE', 'CUSTOMER')`,
    'SET @fault_account = LAST_INSERT_ID()',
  ];

  if (input.withUserInfo) {
    const organizationValue =
      input.customerOrganizationId === null ? 'NULL' : String(input.customerOrganizationId);
    statements.push(
      `INSERT INTO base_user_info (account_id, nickname, email, customer_organization_id, access_group, user_state) VALUES (@fault_account, CONVERT(UNHEX('${utf8Hex(input.nickname)}') USING utf8mb4), CONVERT(UNHEX('${utf8Hex(input.loginEmail)}') USING utf8mb4), ${organizationValue}, JSON_ARRAY('guest'), 'ACTIVE')`,
      'SET @fault_user_info = LAST_INSERT_ID()',
    );
  }

  statements.push(
    input.withUserInfo ? 'SELECT @fault_account, @fault_user_info' : 'SELECT @fault_account',
  );

  const row = readRow(guardedWrite(statements.join('; ')));
  return {
    accountId: Number(row[0]),
    userInfoId: input.withUserInfo ? Number(row[1]) : null,
  };
}

function deleteAccountFixture(fixture: AccountFixture): void {
  const statements = [
    ...(fixture.userInfoId === null
      ? []
      : [`DELETE FROM base_user_info WHERE id = ${fixture.userInfoId}`]),
    `DELETE FROM base_user_account WHERE id = ${fixture.accountId}`,
  ];
  guardedWrite(statements.join('; '));
}

const insertMembershipRow = (accountId: number, organizationId: number): number =>
  Number(
    readRow(
      guardedWrite(
        [
          `INSERT INTO organization_membership (organization_id, account_id, member_role, status) VALUES (${organizationId}, ${accountId}, 'CUSTOMER', 'ACTIVE')`,
          'SELECT LAST_INSERT_ID()',
        ].join('; '),
      ),
    )[0],
  );

const deleteMembershipRow = (membershipId: number): void => {
  guardedWrite(`DELETE FROM organization_membership WHERE id = ${membershipId}`);
};

/** 用例 A 的本轮台账与外部哨兵（afterAll 统一收尾） */
const roundLedger = createRegistrationRoundLedger();
const sentinelLedger = createRegistrationRoundLedger();
let sentinelFacts: Array<{ id: number; facts: RegistrationRoundOrganizationFacts }> = [];
let registrationCapture: RegistrationCapture | null = null;
/** 主用例 UI 断言失败（第三轮 P2：必须在收尾报告里与响应诊断聚合） */
let uiFailure: unknown = null;
/** F：成功响应在客户端边界丢失时，代理侧看到的真实账号 ID 与合成邮箱 */
let lostAttempt: { readonly loginEmail: string; readonly accountId: number } | null = null;

/** I（S4-B）：注册已提交但浏览器只收到执行错误时，按真实 ID 记录的账号图谱 */
interface RegistrationAccountGraph {
  readonly accountId: number;
  readonly membershipId: number;
  readonly organizationId: number;
  readonly userInfoId: number;
}

let pendingOutsideAccount: RegistrationAccountGraph | null = null;

/** 只读：按账号 ID 取本轮真实关联行（用于「收尾后未被删除」的按 ID 读回） */
const readAccountGraph = (accountId: number): RegistrationAccountGraph => ({
  accountId,
  membershipId: Number(
    mysqlQuery(
      `SELECT COALESCE(MAX(id), 0) FROM organization_membership WHERE account_id = ${accountId}`,
    ),
  ),
  organizationId: Number(
    mysqlQuery(
      `SELECT COALESCE(MAX(organization_id), 0) FROM organization_membership WHERE account_id = ${accountId}`,
    ),
  ),
  userInfoId: Number(
    mysqlQuery(`SELECT COALESCE(MAX(id), 0) FROM base_user_info WHERE account_id = ${accountId}`),
  ),
});

test.describe('注册清理故障反例（真实库，故意失败）', () => {
  // 故意不加 serial：A 必然失败（注入异常），但 B–E 仍必须执行并给出独立证据
  test.beforeAll(async () => {
    test.skip(!FAULT_ENABLED, '故障反例仅在 E2E_REG_NM_FAULT=1 时运行');
    const skipReason = await resolveRealBackendPrerequisite();
    test.skip(skipReason !== null, skipReason ?? '');
  });

  test.afterAll(async () => {
    // 已返回的成功响应必须先入账，再清理；失败结论必须显式进入报告（第三轮 P2）
    if (registrationCapture) {
      await registrationCapture.settled;
    }

    // 残留核对需要清理前的台账快照（按真实 ID 逐条回查）
    const organizationIds = roundLedger.organizations.map((item) => item.id);
    const accountIds = roundLedger.accounts.map((item) => item.id);

    // F：响应丢失时只做只读核查，用代理侧看到的账号 ID 与库内实际行互相印证。
    //    S4 可用 E2E_REG_NM_PROBE_FAULT=1 单独让核查抛错（清理依赖保持真实）。
    const probe = createRegistrationAttemptProbe({
      enabled: lostAttempt !== null,
      loginEmail: lostAttempt?.loginEmail ?? LOGIN_EMAIL,
      runQuery: resolveRegistrationProbeQuery(),
    });

    await runRegistrationTeardown({
      capture: registrationCapture,
      loginEmail: lostAttempt?.loginEmail ?? LOGIN_EMAIL,
      probe,
      steps: [
        {
          label: '按台账清理本轮登记数据（真实 ID）',
          run: () => cleanupRegistrationRound(roundLedger),
        },
        {
          label: '核验外部哨兵未被改动',
          run: () => {
            for (const { facts, id } of sentinelFacts) {
              expect(readRegistrationRoundOrganization(id)).toEqual(facts);
            }
          },
        },
        {
          label: '按独立台账回收本轮哨兵',
          run: () => cleanupRegistrationRound(sentinelLedger),
        },
        {
          // I（S4-B）：待确认账号必须活过整个收尾——这是「未自动入账、未被删除」的
          // 收尾后按 ID 证据；没有待确认账号时为空操作。
          label: '待确认账号收尾后按真实 ID 读回（不得被删除）',
          run: () => {
            if (pendingOutsideAccount === null) {
              return;
            }

            const readback = {
              account: countById('base_user_account', pendingOutsideAccount.accountId),
              membership: countById('organization_membership', pendingOutsideAccount.membershipId),
              organization: countById('organization', pendingOutsideAccount.organizationId),
              userInfo: countById('base_user_info', pendingOutsideAccount.userInfoId),
            };
            console.log(
              `S4B_READBACK_AFTER_TEARDOWN=${JSON.stringify({
                ids: pendingOutsideAccount,
                readback,
              })}`,
            );

            if (
              readback.account !== 1 ||
              readback.userInfo !== 1 ||
              readback.membership !== 1 ||
              readback.organization !== 1
            ) {
              throw new Error(
                `待确认账号在收尾后被删除或改动（应保留）：${JSON.stringify({ ids: pendingOutsideAccount, readback })}`,
              );
            }
          },
        },
        {
          // 台账内资源必须零残留（按实际 ID 与唯一名称前缀双向核对）；
          // 台账外账号必须与待确认核查对账——核查未完成时不给任何数值。
          label: '残留核对（台账清零 + 台账外待确认对账）',
          run: () => {
            const probeState = probe.state();
            console.log(
              `FAULT_F_PENDING_PROBE=${
                probeState.status === 'completed' ? probeState.detail : probeState.status
              }`,
            );

            const residue = {
              accountIds: accountIds.filter((id) => countById('base_user_account', id) !== 0)
                .length,
              organizationIds: organizationIds.filter((id) => countById('organization', id) !== 0)
                .length,
              organizations: Number(
                mysqlQuery(`SELECT COUNT(*) FROM organization WHERE name LIKE '${NAME_PREFIX}%'`),
              ),
            };
            console.log(`FAULT_KNOWN_RESIDUE=${JSON.stringify(residue)}`);

            // 台账外账号单独登记：未知提交结果不得并入「零残留」
            const outsideLedger = Number(
              mysqlQuery(
                `SELECT COUNT(*) FROM base_user_account WHERE login_email LIKE 'e2e.fault.${RUN_TAG}%'`,
              ),
            );
            const pending = resolvePendingAccountCount(probeState);
            console.log(
              `FAULT_OUTSIDE_LEDGER_ACCOUNTS=${outsideLedger} PENDING_F_ACCOUNTS=${
                pending.status === 'resolved' ? pending.count : 'unknown'
              }`,
            );

            // 同一段内的多个问题一起报，后面的核对不得覆盖前面的结论。
            const problems: string[] = [];

            if (
              residue.accountIds !== 0 ||
              residue.organizationIds !== 0 ||
              residue.organizations !== 0
            ) {
              problems.push(`台账内仍有残留：${JSON.stringify(residue)}`);
            }

            // 核查未完成：既不报零残留，也不拿默认 0 去对账，只如实记「未完成」。
            if (pending.status === 'incomplete') {
              problems.push(
                `待确认只读核查未完成，台账外账号 ${outsideLedger} 无法对账（不得计为零残留）：${pending.detail}`,
              );
            } else {
              // 只读核查命中的 ID 必须与代理侧观测一致，否则不得认定「已找到同一账号」。
              if (lostAttempt !== null && !probeState.accountIds.includes(lostAttempt.accountId)) {
                problems.push(
                  `待确认账号与代理侧观测不一致：代理 ${lostAttempt.accountId}，核查 ${JSON.stringify(probeState.accountIds)}`,
                );
              }

              // 台账外账号 = 只读核查确认的待确认账号（F）+ 已提交但浏览器只收到
              // 执行错误的账号（I，按真实 ID 确认存在且未被删除）。
              const expectedOutside = pending.count + (pendingOutsideAccount === null ? 0 : 1);
              if (outsideLedger !== expectedOutside) {
                problems.push(
                  `台账外账号数 ${outsideLedger} 与待确认核查 ${pending.count} + 已确认待确认账号 ${pendingOutsideAccount === null ? 0 : 1} 不一致（无台账不得计为零残留）`,
                );
              }
            }

            if (problems.length > 0) {
              throw new Error(problems.join('；'));
            }
          },
        },
      ],
      uiFailure,
    });
  });

  test('A. 注册成功后、UI 确认前中断：响应先入账，收尾后零残留', async ({ page }) => {
    test.setTimeout(120_000);

    insertRegistrationRoundOrganization(roundLedger, {
      isManagedCompany: true,
      kind: 'CLIENT',
      name: TARGET_NAME,
      organizationCode: `${CODE_PREFIX}TARGET`,
    });
    for (const sentinel of [
      {
        isManagedCompany: false,
        kind: 'CLIENT' as const,
        name: TARGET_NAME,
        organizationCode: `${CODE_PREFIX}SENTINEL_NAME`,
        status: 'ACTIVE',
      },
      {
        isManagedCompany: false,
        kind: 'CLIENT' as const,
        name: `${NAME_PREFIX}SENTINEL`,
        organizationCode: `${CODE_PREFIX}SENTINEL_CODE`,
        status: 'ACTIVE',
      },
    ]) {
      const id = insertRegistrationRoundOrganization(sentinelLedger, sentinel);
      sentinelFacts = [...sentinelFacts, { facts: readRegistrationRoundOrganization(id), id }];
    }

    await page.goto('/register/customer');
    await page.getByLabel('登录邮箱').fill(LOGIN_EMAIL);
    await page.getByLabel('密码').fill(LOGIN_PASSWORD);
    await page.getByLabel('自家公司名称').fill(TARGET_NAME);
    await expect(page.getByText(HINT)).toBeVisible({ timeout: 10_000 });

    registrationCapture = startRegistrationCapture(page, roundLedger, {
      expectedSelfFilledName: TARGET_NAME,
      loginEmail: LOGIN_EMAIL,
    });
    await page.getByRole('button', { name: '注册并开通' }).click();

    // 不等待成功文案：先等真实响应接管收敛
    await registrationCapture.settled;
    if (registrationCapture.error) {
      throw registrationCapture.error;
    }

    // 修复前：此处账号/资料/成员/手填公司全部在账外（红测的核心断言）
    expect(registrationCapture.located).not.toBeNull();
    expect(roundLedger.accounts).toHaveLength(1);
    expect(roundLedger.userInfos).toHaveLength(1);
    expect(roundLedger.memberships).toHaveLength(1);
    console.log(
      `FAULT_A_LEDGER=${JSON.stringify({
        accounts: roundLedger.accounts.map((item) => item.id),
        memberships: roundLedger.memberships.map((item) => item.id),
        organizations: roundLedger.organizations.map((item) => item.id),
        userInfos: roundLedger.userInfos.map((item) => item.id),
      })}`,
    );

    throw new Error('注入：注册成功后、UI 确认前中断');
  });

  test('B. 公司插入返回 ID 后回读失败：真实 ID 保留并可按台账回收', () => {
    const ledger = createRegistrationRoundLedger();
    const input = {
      isManagedCompany: false,
      kind: 'CLIENT' as const,
      name: `${NAME_PREFIX}B`,
      organizationCode: `${CODE_PREFIX}B`,
    };

    expect(() =>
      insertRegistrationRoundOrganization(ledger, input, {
        query: () => {
          throw new Error('注入：公司插入返回 ID 后读回失败');
        },
        readEnv: readBackendEnv,
        write: runGuardedFixtureWrite,
      }),
    ).toThrow(/读回失败/);

    expect(ledger.organizations).toHaveLength(1);
    const organizationId = ledger.organizations[0].id;
    console.log(`FAULT_B_RETAINED_ORGANIZATION_ID=${organizationId}`);
    expect(countById('organization', organizationId)).toBe(1);

    cleanupRegistrationRound(ledger);

    expect(isRegistrationRoundLedgerEmpty(ledger)).toBe(true);
    expect(countById('organization', organizationId)).toBe(0);
  });

  test('C. 账外资料指向本轮公司：首删前 guard 拒绝，实际 DELETE 为 0', () => {
    const ledger = createRegistrationRoundLedger();
    const organizationId = insertRegistrationRoundOrganization(ledger, {
      isManagedCompany: false,
      kind: 'CLIENT',
      name: `${NAME_PREFIX}C`,
      organizationCode: `${CODE_PREFIX}C`,
    });
    const external = insertAccountFixture({
      customerOrganizationId: organizationId,
      loginEmail: faultEmail('c'),
      nickname: 'E2E 账外资料',
      withUserInfo: true,
    });
    const deleteBefore = readDeleteCounter();

    try {
      let error: unknown = null;
      try {
        cleanupRegistrationRound(ledger);
      } catch (caught) {
        error = caught;
      }

      const text = readMysqlErrorText(error);
      expect(text).toContain('rc_unregistered_in_set_base_user_info_customer_organization_id');
      const deleteDelta = readDeleteCounter() - deleteBefore;
      expect(deleteDelta).toBe(0);
      console.log(
        `FAULT_C_GUARD=rc_unregistered_in_set_base_user_info_customer_organization_id DELETE_DELTA=${deleteDelta}`,
      );
      // 未释放、双方行保持：拒绝发生在首删之前
      expect(ledger.organizations).toHaveLength(1);
      expect(countById('organization', organizationId)).toBe(1);
      expect(countById('base_user_info', external.userInfoId ?? 0)).toBe(1);
      expect(countById('base_user_account', external.accountId)).toBe(1);
    } finally {
      deleteAccountFixture(external);
      cleanupRegistrationRound(ledger);
    }

    expect(countById('organization', organizationId)).toBe(0);
  });

  test('D. 账外成员指向本轮账号：首删前 guard 拒绝，实际 DELETE 为 0', () => {
    const ledger = createRegistrationRoundLedger();
    const externalLedger = createRegistrationRoundLedger();
    const roundOrganizationId = insertRegistrationRoundOrganization(ledger, {
      isManagedCompany: false,
      kind: 'CLIENT',
      name: `${NAME_PREFIX}D`,
      organizationCode: `${CODE_PREFIX}D`,
    });
    const externalOrganizationId = insertRegistrationRoundOrganization(externalLedger, {
      isManagedCompany: false,
      kind: 'CLIENT',
      name: `${NAME_PREFIX}D-EXTERNAL`,
      organizationCode: `${CODE_PREFIX}D_EXTERNAL`,
    });
    const loginEmail = faultEmail('d');
    // 本轮账号：无资料行，确保只有「账外成员」这一条边触发
    const account = insertAccountFixture({
      customerOrganizationId: null,
      loginEmail,
      nickname: 'E2E 账外成员',
      withUserInfo: false,
    });
    registerRegistrationRoundAccount(ledger, {
      id: account.accountId,
      loginEmail,
      loginName: null,
    });
    const membershipId = insertMembershipRow(account.accountId, externalOrganizationId);
    const deleteBefore = readDeleteCounter();

    try {
      let error: unknown = null;
      try {
        cleanupRegistrationRound(ledger);
      } catch (caught) {
        error = caught;
      }

      expect(readMysqlErrorText(error)).toContain(
        'rc_unregistered_in_set_organization_membership_account_id',
      );
      const deleteDelta = readDeleteCounter() - deleteBefore;
      expect(deleteDelta).toBe(0);
      console.log(
        `FAULT_D_GUARD=rc_unregistered_in_set_organization_membership_account_id DELETE_DELTA=${deleteDelta}`,
      );
      expect(ledger.accounts).toHaveLength(1);
      expect(countById('base_user_account', account.accountId)).toBe(1);
      expect(countById('organization_membership', membershipId)).toBe(1);
      expect(countById('organization', roundOrganizationId)).toBe(1);
    } finally {
      deleteMembershipRow(membershipId);
      cleanupRegistrationRound(ledger);
      cleanupRegistrationRound(externalLedger);
    }

    expect(countById('base_user_account', account.accountId)).toBe(0);
    expect(countById('organization', roundOrganizationId)).toBe(0);
  });

  test('E. 后序删除失败：事务内探针证明前序 DELETE 已执行且整批回滚', () => {
    const ledger = createRegistrationRoundLedger();
    const loginEmail = faultEmail('e');
    const organizationId = insertRegistrationRoundOrganization(ledger, {
      isManagedCompany: false,
      kind: 'CLIENT',
      name: `${NAME_PREFIX}E`,
      organizationCode: `${CODE_PREFIX}E`,
    });
    const account = insertAccountFixture({
      customerOrganizationId: organizationId,
      loginEmail,
      nickname: 'E2E 完整登记',
      withUserInfo: true,
    });
    const userInfoId = account.userInfoId ?? 0;
    const membershipId = insertMembershipRow(account.accountId, organizationId);

    registerRegistrationRoundAccount(ledger, {
      id: account.accountId,
      loginEmail,
      loginName: null,
    });
    registerRegistrationRoundUserInfo(ledger, {
      accountId: account.accountId,
      customerOrganizationId: organizationId,
      email: loginEmail,
      id: userInfoId,
    });
    registerRegistrationRoundMembership(ledger, {
      accountId: account.accountId,
      id: membershipId,
      organizationId,
    });

    let error: unknown = null;
    try {
      cleanupRegistrationRound(ledger, {
        discoverReferences: discoverRegistrationRoundReferences,
        query: mysqlQuery,
        readEnv: readBackendEnv,
        write: (env, script) => {
          // 保留首删前的全部校验与删除，去掉 COMMIT，在事务内插入探针后失败
          const head = script.split('; COMMIT')[0];
          const probe = `SELECT 'RC_IN_TX', (SELECT COUNT(*) FROM base_user_account WHERE id = ${account.accountId}), (SELECT COUNT(*) FROM organization_membership WHERE id = ${membershipId}), (SELECT COUNT(*) FROM organization WHERE id = ${organizationId})`;
          return runGuardedFixtureWrite(
            env,
            `${head}; ${probe}; SELECT rc_injected_rollback_probe`,
          );
        },
      });
    } catch (caught) {
      error = caught;
    }

    const text = readMysqlErrorText(error);
    expect(text).toContain('rc_injected_rollback_probe');
    // 事务内可见：账号 / 成员 / 公司均已被前序 DELETE 删除
    const inTxLine = readErrorField(error, 'stdout')
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('RC_IN_TX'));
    expect(inTxLine).toBe('RC_IN_TX\t0\t0\t0');
    console.log(`FAULT_E_IN_TX=${inTxLine ?? '(missing)'}`);

    // 未 COMMIT 且连接关闭 → 整批回滚：行全部还在
    expect(countById('base_user_account', account.accountId)).toBe(1);
    expect(countById('base_user_info', userInfoId)).toBe(1);
    expect(countById('organization_membership', membershipId)).toBe(1);
    expect(countById('organization', organizationId)).toBe(1);
    expect(ledger.accounts).toHaveLength(1);

    // 台账未释放，真实收尾仍可完成
    cleanupRegistrationRound(ledger);
    expect(isRegistrationRoundLedgerEmpty(ledger)).toBe(true);
    expect(countById('base_user_account', account.accountId)).toBe(0);
    expect(countById('organization', organizationId)).toBe(0);
  });

  test('F. 成功响应在客户端边界丢失：UI 先失败仍保留提交结果待确认诊断', async ({ page }) => {
    test.setTimeout(150_000);

    const loginEmail = faultEmail('f');
    // 不落在 NAME_PREFIX 内：本轮台账零残留断言只针对登记过的事实
    const selfFilledName = `E2E-FAULTF-${RUN_TAG}-TARGET`;
    const captureLedger = createRegistrationRoundLedger();

    // 真实执行 registerWeb：代理收到服务端成功响应与账号 ID 后终止向浏览器转发
    await page.route('**/graphql', async (route) => {
      if (!(route.request().postData() ?? '').includes('RegisterCustomer')) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const body = (await response.json()) as {
        data?: { registerWeb?: { accountId?: number | null } | null };
      };
      const accountId = body.data?.registerWeb?.accountId ?? 0;
      if (typeof accountId !== 'number' || accountId <= 0) {
        throw new Error(`代理未取到服务端成功响应与账号 ID：${JSON.stringify(body)}`);
      }
      lostAttempt = { accountId, loginEmail };
      await route.abort('failed');
    });

    await page.goto('/register/customer');
    await page.getByLabel('登录邮箱').fill(loginEmail);
    await page.getByLabel('密码').fill(LOGIN_PASSWORD);
    await page.getByLabel('自家公司名称').fill(selfFilledName);

    registrationCapture = startRegistrationCapture(page, captureLedger, {
      expectedSelfFilledName: selfFilledName,
      loginEmail,
      timeoutMs: 5_000,
    });
    await page.getByRole('button', { name: '注册并开通' }).click();

    // 响应被丢弃 → 成功文案永不出现；主因原样上抛，诊断由 afterAll 聚合
    try {
      await expect(page.getByText(SUCCESS)).toBeVisible({ timeout: 8_000 });
    } catch (error) {
      uiFailure = error;
      throw error;
    }

    throw new Error('响应丢失反例未按预期失败：成功文案出现了');
  });

  test('G. 明确注册拒绝：无新增写入，结论标记为明确拒绝', async ({ page }) => {
    test.setTimeout(90_000);

    const loginEmail = faultEmail('g');
    const existing = insertAccountFixture({
      customerOrganizationId: null,
      loginEmail,
      nickname: 'E2E 已存在账号',
      withUserInfo: false,
    });
    const ledger = createRegistrationRoundLedger();
    // 拒绝是预期结果，用局部 capture：不把「明确拒绝」带进主流程收尾
    const capture = startRegistrationCapture(page, ledger, {
      expectedSelfFilledName: `${NAME_PREFIX}G-TARGET`,
      loginEmail,
      timeoutMs: 20_000,
    });

    try {
      await page.goto('/register/customer');
      await page.getByLabel('登录邮箱').fill(loginEmail);
      await page.getByLabel('密码').fill(LOGIN_PASSWORD);
      await page.getByLabel('自家公司名称').fill(`${NAME_PREFIX}G-TARGET`);
      await page.getByRole('button', { name: '注册并开通' }).click();

      await capture.settled;
      expect(capture.outcome?.kind).toBe('rejected');
      console.log(
        `FAULT_G_DIAGNOSIS=${describeCaptureDiagnosis(capture, { loginEmail }) ?? '(none)'}`,
      );

      // 明确拒绝 = 无新增写入：该邮箱仍只有夹具这一行，本轮台账为空
      expect(
        Number(
          mysqlQuery(`SELECT COUNT(*) FROM base_user_account WHERE login_email = '${loginEmail}'`),
        ),
      ).toBe(1);
      expect(isRegistrationRoundLedgerEmpty(ledger)).toBe(true);
    } finally {
      deleteAccountFixture(existing);
    }
  });

  test('H. S4-A 待确认只读核查故障：已登记夹具仍回收，独立哨兵不被误动', async () => {
    test.setTimeout(90_000);

    // 本轮自建夹具（不依赖其他用例留下的数据），全部登记在可删除台账
    const ledger = createRegistrationRoundLedger();
    const sentinelSession = createRegistrationRoundLedger();
    const loginEmail = faultEmail('h');
    const selfFilledName = `E2E-FAULTH-${RUN_TAG}-TARGET`;
    const organizationId = insertRegistrationRoundOrganization(ledger, {
      isManagedCompany: false,
      kind: 'CLIENT',
      name: selfFilledName,
      organizationCode: `${CODE_PREFIX}H`,
    });
    const account = insertAccountFixture({
      customerOrganizationId: organizationId,
      loginEmail,
      nickname: 'E2E 查询故障夹具',
      withUserInfo: true,
    });
    const userInfoId = account.userInfoId ?? 0;
    const membershipId = insertMembershipRow(account.accountId, organizationId);
    registerRegistrationRoundAccount(ledger, {
      id: account.accountId,
      loginEmail,
      loginName: null,
    });
    registerRegistrationRoundUserInfo(ledger, {
      accountId: account.accountId,
      customerOrganizationId: organizationId,
      email: loginEmail,
      id: userInfoId,
    });
    registerRegistrationRoundMembership(ledger, {
      accountId: account.accountId,
      id: membershipId,
      organizationId,
    });

    // 独立台账里的外部哨兵：清理本轮夹具时不得被误动，必须由自己的台账回收
    const sentinelId = insertRegistrationRoundOrganization(sentinelSession, {
      isManagedCompany: false,
      kind: 'CLIENT',
      name: `${NAME_PREFIX}S4A-SENTINEL`,
      organizationCode: `${CODE_PREFIX}S4A_SENTINEL`,
    });
    const sentinelFactsBefore = readRegistrationRoundOrganization(sentinelId);

    // 清理前：按真实 ID 确认数据确实存在
    expect(countById('organization', organizationId)).toBe(1);
    expect(countById('base_user_account', account.accountId)).toBe(1);
    expect(countById('base_user_info', userInfoId)).toBe(1);
    expect(countById('organization_membership', membershipId)).toBe(1);
    expect(countById('organization', sentinelId)).toBe(1);
    console.log(
      `S4A_FIXTURE_IDS=${JSON.stringify({
        account: account.accountId,
        membership: membershipId,
        organization: organizationId,
        sentinel: sentinelId,
        userInfo: userInfoId,
      })}`,
    );

    // 只让「待确认只读核查」抛错：清理 / 哨兵核验 / 独立回收仍是真实依赖
    const previousProbeFault = process.env[REGISTRATION_PROBE_FAULT_ENV];
    process.env[REGISTRATION_PROBE_FAULT_ENV] = '1';

    const teardownError = await (async () => {
      const probe = createRegistrationAttemptProbe({
        enabled: true,
        loginEmail,
        runQuery: resolveRegistrationProbeQuery(),
      });

      return runRegistrationTeardown({
        capture: { outcome: { detail: 'S4-A：只读核查被注入故障', kind: 'unknown' } },
        loginEmail,
        probe,
        steps: [
          {
            label: '按台账清理本轮登记夹具（真实 ID）',
            run: () => cleanupRegistrationRound(ledger),
          },
          {
            label: '核验外部哨兵未被改动',
            run: () => {
              expect(readRegistrationRoundOrganization(sentinelId)).toEqual(sentinelFactsBefore);
            },
          },
          {
            // 回收前的独立快照：证明哨兵只被自己的台账回收，没有被本轮清理波及
            label: '哨兵独立回收前快照',
            run: () => {
              const intact =
                JSON.stringify(readRegistrationRoundOrganization(sentinelId)) ===
                JSON.stringify(sentinelFactsBefore);
              console.log(`S4A_SENTINEL_INTACT_BEFORE_RECYCLE=${intact ? 1 : 0}`);
              if (!intact) {
                throw new Error('哨兵在独立回收前已被本轮清理改动');
              }
            },
          },
          {
            label: '按独立台账回收本轮哨兵',
            run: () => cleanupRegistrationRound(sentinelSession),
          },
          {
            label: '残留核对（按真实 ID 读回）',
            run: () => {
              const residue = {
                account: countById('base_user_account', account.accountId),
                membership: countById('organization_membership', membershipId),
                organization: countById('organization', organizationId),
                sentinel: countById('organization', sentinelId),
                userInfo: countById('base_user_info', userInfoId),
              };
              console.log(`S4A_AFTER_CLEANUP=${JSON.stringify(residue)}`);

              if (Object.values(residue).some((count) => count !== 0)) {
                throw new Error(`收尾后仍有残留：${JSON.stringify(residue)}`);
              }
            },
          },
        ],
        // 原错误必须与「核查未完成」同时出现在报告里
        uiFailure: new Error('S4-A 原注入失败（必须在报告中保留）'),
      });
    })()
      .then(
        () => null,
        (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
      )
      .finally(() => {
        if (previousProbeFault === undefined) {
          delete process.env[REGISTRATION_PROBE_FAULT_ENV];
        } else {
          process.env[REGISTRATION_PROBE_FAULT_ENV] = previousProbeFault;
        }
      });

    // 按 ID 证明夹具被回收（不是靠「清理函数被调用」或空台账推断）
    expect(countById('organization', organizationId)).toBe(0);
    expect(countById('base_user_account', account.accountId)).toBe(0);
    expect(countById('base_user_info', userInfoId)).toBe(0);
    expect(countById('organization_membership', membershipId)).toBe(0);
    expect(countById('organization', sentinelId)).toBe(0);
    expect(isRegistrationRoundLedgerEmpty(ledger)).toBe(true);
    expect(isRegistrationRoundLedgerEmpty(sentinelSession)).toBe(true);

    // 证据：原注入失败 + 查询未完成，两条都在
    expect(teardownError).not.toBeNull();
    expect(teardownError?.message).toContain('S4-A 原注入失败');
    expect(teardownError?.message).toContain('注入：待确认只读核查失败');
    expect(teardownError?.message).toContain('未完成（不得计为零残留）');
  });

  test('I. S4-B 注册已提交但浏览器只收到执行错误：结论待确认且账号不被删除', async ({ page }) => {
    test.setTimeout(150_000);

    const loginEmail = faultEmail('i');
    const selfFilledName = `E2E-FAULTI-${RUN_TAG}-TARGET`;
    const captureLedger = createRegistrationRoundLedger();
    let registerPosts = 0;
    // 赋值发生在路由闭包里：用对象持有，避免 let 收窄被判定为始终 null
    const dbConfirmedRef: { value: RegistrationAccountGraph | null } = { value: null };

    // 真实注册只发一次：拿到服务端成功响应后，先只读确认已落库，再在浏览器
    // 响应边界回一条普通执行错误（无业务细码，不重发注册）。
    await page.route('**/graphql', async (route) => {
      if (!(route.request().postData() ?? '').includes('RegisterCustomer')) {
        await route.continue();
        return;
      }

      registerPosts += 1;
      const response = await route.fetch();
      const body = (await response.json()) as {
        data?: { registerWeb?: { accountId?: number | null } | null };
      };
      const accountId = body.data?.registerWeb?.accountId ?? 0;
      if (typeof accountId !== 'number' || accountId <= 0) {
        throw new Error(`代理未取到服务端成功响应与账号 ID：${JSON.stringify(body)}`);
      }

      // 1) 落库证据：只读按真实 ID 回查，未确认前不得伪造错误响应
      if (countById('base_user_account', accountId) !== 1) {
        throw new Error(`注册响应返回账号 ${accountId}，但只读查询未查到该行`);
      }
      const graph = readAccountGraph(accountId);
      dbConfirmedRef.value = graph;
      pendingOutsideAccount = graph;
      console.log(`S4B_DB_CONFIRMED=${JSON.stringify(graph)}`);

      // 2) 浏览器边界：普通 GraphQL 执行错误，不携带 errorCode
      await route.fulfill({
        body: JSON.stringify({
          data: null,
          errors: [
            { extensions: { code: 'INTERNAL_SERVER_ERROR' }, message: 'Internal server error' },
          ],
        }),
        contentType: 'application/json',
        status: 200,
      });
    });

    const capture = startRegistrationCapture(page, captureLedger, {
      expectedSelfFilledName: selfFilledName,
      loginEmail,
      timeoutMs: 20_000,
    });

    await page.goto('/register/customer');
    await page.getByLabel('登录邮箱').fill(loginEmail);
    await page.getByLabel('密码').fill(LOGIN_PASSWORD);
    await page.getByLabel('自家公司名称').fill(selfFilledName);
    await page.getByRole('button', { name: '注册并开通' }).click();

    await capture.settled;

    // 只发一次：不得因错误响应而自动重发注册
    expect(registerPosts).toBe(1);
    expect(dbConfirmedRef.value).not.toBeNull();
    const confirmed = dbConfirmedRef.value;
    if (confirmed === null) {
      throw new Error('未取到入库确认结果');
    }

    // 结论：提交结果待确认（不是明确拒绝），且没有把账号登记为可删除资源
    expect(capture.outcome?.kind).toBe('unknown');
    expect(capture.located).toBeNull();
    expect(isRegistrationRoundLedgerEmpty(captureLedger)).toBe(true);
    console.log(`S4B_DIAGNOSIS=${describeCaptureDiagnosis(capture, { loginEmail }) ?? '(none)'}`);

    // 收尾前的即时读回（收尾后的读回由 afterAll 的「按真实 ID 读回」步骤给出）
    expect(countById('base_user_account', confirmed.accountId)).toBe(1);
    expect(countById('base_user_info', confirmed.userInfoId)).toBe(1);
    expect(countById('organization_membership', confirmed.membershipId)).toBe(1);
    expect(countById('organization', confirmed.organizationId)).toBe(1);
  });
});
