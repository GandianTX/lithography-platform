import { evaluateAdminBinding } from '@src/core/account/policy/admin-binding.policy';
import { createFieldCipher } from '@src/infrastructure/field-encryption/field-encryption.cipher';

import { MOCK_S2_CATALOG, readMockCatalogPlan, runMockCatalog } from './mock-data-catalog';
import { parseMockDataCliArgs } from './mock-data-cli-options';
import { MOCK_XC_DATASET } from './mock-data-dataset';
import { StubMockExecutor, type StubRowSource } from './mock-data-stub-executor';

const cipher = createFieldCipher('0123456789abcdef', 'abcdef0123456789');
const expectedAccounts = [
  ['MOCK-XC', 'mock_xc_admin', '周宁', 'SUPER_ADMIN'],
  ['MOCK-XC', 'mock_xc_eng01', '林峻', 'ENGINEER'],
  ['MOCK-XC', 'mock_xc_eng02', '陈砚', 'ENGINEER'],
  ['MOCK-XC', 'mock_xc_cust01', '许晴', 'CUSTOMER'],
  ['MOCK-XC', 'mock_xc_cust02', '唐越', 'CUSTOMER'],
  ['MOCK-YG', 'mock_yg_admin', '沈岚', 'SUPER_ADMIN'],
  ['MOCK-YG', 'mock_yg_eng01', '顾航', 'ENGINEER'],
  ['MOCK-YG', 'mock_yg_eng02', '陆遥', 'ENGINEER'],
  ['MOCK-YG', 'mock_yg_cust01', '方悦', 'CUSTOMER'],
  ['MOCK-YG', 'mock_yg_cust02', '蒋禾', 'CUSTOMER'],
];
type Row = Record<string, unknown>;

function harness() {
  const organizations: Row[] = [];
  const accounts: Row[] = [];
  const memberships: Row[] = [];
  const models: Row[] = [];
  const source: StubRowSource = (sql, [key, uuid, email]) => {
    if (sql.includes('FROM organization WHERE')) {
      return organizations.filter((row) => row.organization_code === key);
    }
    if (sql.includes('FROM base_user_account a LEFT JOIN')) {
      return accounts.filter(
        (row) => row.login_name === key || row.account_uuid === uuid || row.login_email === email,
      );
    }
    if (sql.includes('FROM organization_membership m JOIN')) {
      return memberships
        .filter((row) => {
          const account = accounts.find((item) => item.id === row.account_id);
          return (
            row.status === 'ACTIVE' &&
            row.organization_id === key &&
            (row.member_role === 'SUPER_ADMIN' || account?.admin_level === 2)
          );
        })
        .map((row) => ({
          ...row,
          admin_level: accounts.find((item) => item.id === row.account_id)?.admin_level,
        }));
    }
    if (sql.replace(/\s+/g, ' ').includes('FROM organization_membership WHERE')) {
      return memberships.filter((row) => row.account_id === key && row.status === 'ACTIVE');
    }
    if (sql.includes('FROM equipment_model WHERE')) {
      return models.filter((row) => row.model_code === key);
    }
    return null;
  };
  const executor = new StubMockExecutor([source]);
  const transaction = jest.fn(async (fn: (tx: StubMockExecutor) => Promise<void>) => fn(executor));
  const target = jest.fn().mockResolvedValue(undefined);
  const run = (mode: 'precheck' | 'write' = 'write') =>
    runMockCatalog({
      mode,
      executor,
      cipher,
      assertTarget: target,
      inTransaction: transaction,
      hashForNewAccounts: () => 'offline-hash',
    });
  const materialize = () => {
    const ids = new Map<number, Row>();
    executor.mutations.forEach(({ sql, params = [] }, i) => {
      const id = 5000 + i;
      if (sql.includes('INSERT INTO organization (')) {
        organizations.push({
          id,
          organization_code: params[0],
          name: params[1],
          short_name: params[2],
          kind: params[3],
          status: 'ACTIVE',
          is_service_provider: params[4],
          is_managed_company: params[5],
        });
      } else if (sql.includes('INSERT INTO base_user_account')) {
        const row = {
          id,
          login_name: params[0],
          login_email: params[1],
          login_password: params[2],
          identity_hint: params[3],
          admin_level: params[4],
          account_uuid: params[5],
          status: 'ACTIVE',
        };
        ids.set(id, row);
        accounts.push(row);
      } else if (sql.includes('INSERT INTO base_user_info')) {
        Object.assign(ids.get(Number(params[0])) ?? {}, {
          info_id: id,
          nickname: params[1],
          real_name: params[2],
          customer_organization_id: params[3],
          company_name: params[4],
          access_group: params[5],
          meta_digest: params[6],
          user_state: 'ACTIVE',
        });
      } else if (sql.includes('INSERT INTO organization_membership')) {
        memberships.push({
          id,
          organization_id: params[0],
          account_id: params[1],
          member_role: params[2],
          status: 'ACTIVE',
        });
      } else if (sql.includes('INSERT INTO equipment_model')) {
        models.push({
          id,
          model_code: params[0],
          model_name: params[1],
          sort_order: params[2],
          enabled: params[3],
        });
      } else {
        throw new Error('unexpected write: ' + sql);
      }
    });
    executor.mutations.length = 0;
  };
  return {
    executor,
    organizations,
    accounts,
    memberships,
    models,
    transaction,
    target,
    run,
    materialize,
  };
}

describe('S2-A catalog through the offline write flow', () => {
  it('creates exactly the authorized catalog and real binding policy reports BOUND for each company', async () => {
    const h = harness();
    const pre = await h.run('precheck');
    expect(pre.createOrganizations).toEqual(['MOCK-XC', 'MOCK-YG']);
    expect(pre.createAccounts).toHaveLength(10);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.executor.mutations).toHaveLength(0);
    await h.run();
    expect(h.transaction).toHaveBeenCalledTimes(1);
    h.materialize();
    expect(
      h.organizations.map((o) => [
        o.organization_code,
        o.name,
        o.kind,
        o.is_service_provider,
        o.is_managed_company,
      ]),
    ).toEqual([
      ['MOCK-XC', '星辰精密', 'CLIENT', 1, 1],
      ['MOCK-YG', '远光科技', 'CLIENT', 1, 1],
    ]);
    expect(
      h.accounts.map((a) => [
        h.organizations.find(
          (o) => o.id === h.memberships.find((m) => m.account_id === a.id)?.organization_id,
        )?.organization_code,
        a.login_name,
        a.real_name,
        a.identity_hint,
      ]),
    ).toEqual(expectedAccounts);
    expect(h.models.map((m) => [m.model_code, m.enabled])).toEqual([
      ['MOCK-LX-210', 1],
      ['MOCK-LX-320', 1],
      ['MOCK-LX-110', 0],
    ]);
    expect(h.memberships).toHaveLength(10);
    for (const o of h.organizations) {
      const memberships = h.memberships.filter((m) => m.organization_id === o.id);
      const admins = memberships.filter((m) => m.member_role === 'SUPER_ADMIN');
      expect(admins).toHaveLength(1);
      for (const m of memberships) {
        const a = h.accounts.find((account) => account.id === m.account_id);
        expect(a?.admin_level).toBe(m.member_role === 'SUPER_ADMIN' ? 2 : null);
        expect(a?.customer_organization_id).toBe(m.member_role === 'ENGINEER' ? null : o.id);
        expect(a?.access_group).toEqual(JSON.stringify([m.member_role]));
        expect(cipher.decrypt(String(a?.meta_digest))).toBe(a?.access_group);
      }
      const candidates = admins.map((m) => {
        const a = h.accounts.find((account) => account.id === m.account_id);
        return {
          accountId: Number(a?.id),
          loginName: String(a?.login_name),
          adminLevel: Number(a?.admin_level),
          accountStatus: String(a?.status),
          userState: String(a?.user_state),
          role: String(a?.identity_hint),
          roleConverged:
            a !== undefined &&
            a.access_group === JSON.stringify([a.identity_hint]) &&
            cipher.decrypt(String(a.meta_digest)) === a.access_group,
          membershipRole: String(m.member_role),
          membershipActive: m.status === 'ACTIVE',
          customerOrganizationId: Number(a?.customer_organization_id),
        };
      });
      expect(
        evaluateAdminBinding({
          organizationId: Number(o.id),
          organizationCode: String(o.organization_code),
          companyStatus: String(o.status),
          isManagedCompany: o.is_managed_company === 1,
          candidates,
        }),
      ).toMatchObject({ status: 'BOUND', boundAccountId: admins[0]?.account_id });
    }
  });

  it('rejects legacy S1, before transaction or any writes', async () => {
    const h = harness();
    h.organizations.push({ organization_code: 'MOCK-XC', is_managed_company: 0 });
    await expect(h.run()).rejects.toThrow('旧版最小包，请使用新的隔离库');
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.executor.mutations).toHaveLength(0);
  });

  it('keeps edited profiles and passwords; exact rerun creates nothing', async () => {
    const h = harness();
    await h.run();
    h.materialize();
    const edited = h.accounts[0];
    Object.assign(edited, {
      nickname: '已编辑',
      real_name: '已编辑实名',
      company_name: '已编辑显示名',
      login_password: 'changed',
    });
    const plan = await h.run();
    expect(plan).toMatchObject({ createOrganizations: [], createAccounts: [], createModels: [] });
    expect(h.executor.mutations).toHaveLength(0);
    expect(edited).toMatchObject({
      nickname: '已编辑',
      real_name: '已编辑实名',
      company_name: '已编辑显示名',
      login_password: 'changed',
    });
  });

  it.each([
    'uuid',
    'wrongCompany',
    'extraBinding',
    'level',
    'identityHint',
    'digest',
    'clientCompany',
    'strayCompanyAdmin',
  ])('rejects %s before any writes', async (defect) => {
    const h = harness();
    await h.run();
    h.materialize();
    h.transaction.mockClear();
    const a = h.accounts[0];
    const member = h.memberships[0];
    const otherOrg = h.organizations[1];
    if (defect === 'uuid') a.account_uuid = 'wrong';
    if (defect === 'wrongCompany') member.organization_id = otherOrg.id;
    if (defect === 'extraBinding') h.memberships.push({ ...member, organization_id: otherOrg.id });
    if (defect === 'level') a.admin_level = 1;
    if (defect === 'identityHint') a.identity_hint = 'ENGINEER';
    if (defect === 'digest') a.meta_digest = cipher.encrypt('["CUSTOMER"]');
    if (defect === 'clientCompany') h.accounts[3].customer_organization_id = otherOrg.id;
    if (defect === 'strayCompanyAdmin') {
      h.accounts.push({ id: 9999, login_name: 'non_fixture_admin', admin_level: 2 });
      h.memberships.push({ ...member, account_id: 9999 });
    }
    const expected =
      defect === 'extraBinding' || defect === 'strayCompanyAdmin'
        ? /重复键或多个归属/
        : /同键异主或等级、角色、可信公司事实漂移/;
    await expect(h.run()).rejects.toThrow(expected);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.executor.mutations).toHaveLength(0);
  });

  it('stops on a target-guard failure before catalog queries or a transaction', async () => {
    const h = harness();
    h.target.mockRejectedValueOnce(new Error('wrong server UUID'));
    await expect(h.run()).rejects.toThrow('wrong server UUID');
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.executor.statements).toHaveLength(0);
    expect(h.executor.mutations).toHaveLength(0);
  });

  it('rejects changes detected only by the locked recheck', async () => {
    const h = harness();
    h.transaction.mockImplementationOnce(async (fn) => {
      h.organizations.push({ organization_code: 'MOCK-XC', is_managed_company: 0 });
      return fn(h.executor);
    });
    await expect(h.run()).rejects.toThrow('旧版最小包');
    expect(h.executor.mutations).toHaveLength(0);
  });

  it('fills missing catalog rows without replacing already-verified rows within S2', async () => {
    const h = harness();
    await h.run();
    h.materialize();
    const removeAccount = h.accounts.pop();
    h.memberships.splice(
      h.memberships.findIndex((row) => row.account_id === removeAccount?.id),
      1,
    );
    h.models.pop();
    const plan = await h.run();
    expect(plan).toMatchObject({
      createOrganizations: [],
      createAccounts: ['mock_yg_cust02'],
      createModels: ['MOCK-LX-110'],
    });
    expect(h.executor.mutations).toHaveLength(4);
    expect(h.executor.mutations.every(({ sql }) => sql.startsWith('INSERT'))).toBe(true);
  });

  it('uses the same CLI and requires an explicit S2 selector', () => {
    const base = [
      '--config-env',
      'sample.env',
      '--expect-database',
      's2_test',
      '--expect-server-uuid',
      'example',
    ];
    expect(parseMockDataCliArgs([...base, '--storage-root', '/fixture']).dataset).toBe(
      's1-minimal',
    );
    expect(parseMockDataCliArgs([...base, '--dataset', 's2-catalog']).dataset).toBe('s2-catalog');
    expect(() => parseMockDataCliArgs([...base, '--dataset', 'unknown'])).toThrow(/dataset/);
  });

  it('preserves stable S1 account keys and main model', () => {
    for (const account of MOCK_XC_DATASET.accounts) {
      expect(
        MOCK_S2_CATALOG.accounts.find((item) => item.loginName === account.loginName),
      ).toMatchObject(account);
    }
    expect(MOCK_S2_CATALOG.models[0]).toBe(MOCK_XC_DATASET.equipmentModel);
  });

  it('retains S1 stable seeds but has a distinct catalog version', async () => {
    const h = harness();
    const plan = await readMockCatalogPlan(h.executor, cipher, false);
    expect(plan.createAccounts).toHaveLength(10);
    expect(MOCK_S2_CATALOG.version).toBe('mock-company-catalog-v2');
    expect(h.executor.mutations).toHaveLength(0);
  });
});
