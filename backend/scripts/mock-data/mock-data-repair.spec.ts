import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MOCK_S2_CATALOG } from './mock-data-catalog';
import { parseMockDataCliArgs } from './mock-data-cli-options';
import {
  claimMockStorageDirectory,
  publishMockFileAsset,
  verifyMockFileAsset,
} from './mock-data-file-asset';
import {
  MOCK_REPAIR_SCENARIOS,
  MOCK_REPAIR_VERSION,
  mockRepairManifest,
  mockRepairMissingForClose,
  type MockRepairAsset,
} from './mock-data-repair-dataset';
import { runMockRepair, type MockRepairPorts } from './mock-data-repair';
import type { MockDataExecutor, MockDataTargetFacts } from './mock-data-target';

type Row = Record<string, unknown>;
const cipher = { encrypt: (value: string) => value, decrypt: (value: string) => value };
const target: MockDataTargetFacts = {
  database: 'lithography_s2c_test',
  serverUuid: '00000000-0000-4000-8000-000000000000',
  serverVersion: 'offline',
  executedMigrationCount: 0,
  migrationFingerprint: 'offline',
};

function catalogRows() {
  const orgs = MOCK_S2_CATALOG.companies.map((o, i) => ({
    id: i + 1,
    organization_code: o.code,
    name: o.name,
    kind: 'CLIENT',
    status: 'ACTIVE',
    is_service_provider: 1,
    is_managed_company: 1,
  }));
  const accounts = MOCK_S2_CATALOG.accounts.map((o, i) => {
    const org = orgs.find((row) => row.organization_code === o.companyCode);
    return {
      id: i + 31,
      account_uuid: o.accountUuid,
      identity_hint: o.role,
      login_name: o.loginName,
      login_email: o.loginEmail,
      admin_level: o.adminLevel,
      status: 'ACTIVE',
      info_id: i + 51,
      access_group: [o.role],
      meta_digest: JSON.stringify([o.role]),
      user_state: 'ACTIVE',
      customer_organization_id: o.role === 'ENGINEER' ? null : org?.id,
    };
  });
  const memberships = MOCK_S2_CATALOG.accounts.map((o, i) => ({
    account_id: i + 31,
    member_role: o.role,
    status: 'ACTIVE',
    organization_id: orgs.find((row) => row.organization_code === o.companyCode)?.id,
  }));
  const models = MOCK_S2_CATALOG.models.map((o, i) => ({
    id: i + 71,
    model_code: o.code,
    model_name: o.name,
    enabled: Number(o.enabled),
  }));
  return { orgs, accounts, memberships, models };
}

function harness(realDirectory?: string) {
  const catalog = catalogRows();
  const db: Record<string, Row[]> = {
    repair_request: [],
    repair_request_intake: [],
    stored_file: [],
    repair_request_diagnostic_step: [],
    repair_request_fault_panel: [],
  };
  const mutations: string[] = [];
  let nextId = 100;
  const executor: MockDataExecutor = {
    query: (input, params = []) =>
      Promise.resolve().then(() => {
        const sql = input.replace(/\s+/g, ' ');
        const [first, second, third] = params;
        if (sql.includes('FROM organization WHERE'))
          return catalog.orgs.filter((row) => row.organization_code === first);
        if (sql.includes('FROM base_user_account a LEFT JOIN'))
          return catalog.accounts.filter(
            (row) =>
              row.login_name === first || row.account_uuid === second || row.login_email === third,
          );
        if (sql.includes('FROM organization_membership m JOIN'))
          return catalog.memberships.filter(
            (row) => row.organization_id === first && row.member_role === 'SUPER_ADMIN',
          );
        if (sql.includes('FROM organization_membership WHERE'))
          return catalog.memberships.filter((row) => row.account_id === first);
        if (sql.includes('FROM equipment_model WHERE'))
          return catalog.models.filter((row) => row.model_code === first);
        const selector = /FROM (\w+) WHERE (.+?)(?: FOR UPDATE)?$/.exec(sql);
        if (!selector || !db[selector[1]]) throw new Error('Unknown SELECT test input: ' + sql);
        const rows = db[selector[1]];
        const clauses = [...selector[2].matchAll(/(\w+) (?:<=>|=) \?/g)].map((entry) => entry[1]);
        const matchers = clauses.map((key, index) => (row: Row) => row[key] === params[index]);
        return rows.filter((row) =>
          selector[2].includes(' OR ')
            ? matchers.some((fn) => fn(row))
            : matchers.every((fn) => fn(row)),
        );
      }),
    execute: (sql, params = []) =>
      Promise.resolve().then(() => {
        mutations.push(sql);
        const write = /INSERT INTO (\w+) \(([^)]+)\)/.exec(sql);
        if (write) {
          if (!db[write[1]]) throw new Error('unexpected write table ' + write[1]);
          const id = nextId++;
          const row: Row = { id };
          write[2].split(', ').forEach((col, i) => {
            row[col] = params[i];
          });
          db[write[1]].push(row);
          return { insertId: id, affectedRows: 1 };
        }
        const row = sql.startsWith('UPDATE repair_request_intake')
          ? db.repair_request_intake.find(
              (x) => x.id === params[1] && x.converted_request_id === null,
            )
          : db.stored_file.find(
              (x) =>
                x.file_id === params[1] &&
                x.business_id === null &&
                x.binding_status === 'TEMPORARY',
            );
        if (!row) throw new Error('test backfill target not found');
        if (sql.startsWith('UPDATE repair_request_intake')) row.converted_request_id = params[0];
        else {
          row.business_id = params[0];
          row.binding_status = 'BOUND';
        }
        return { insertId: null, affectedRows: 1 };
      }),
  };
  const owned = new Map<string, string>();
  const verify = jest.fn((a: MockRepairAsset) => {
    if (realDirectory)
      return verifyMockFileAsset(realDirectory, a.reference, a.byteSize, a.sha256).status;
    return !owned.has(a.reference)
      ? 'MISSING'
      : owned.get(a.reference) === a.text
        ? 'PRESENT'
        : 'MISMATCH';
  });
  const publish = jest.fn((a: MockRepairAsset) => {
    if (realDirectory)
      return publishMockFileAsset(
        realDirectory,
        a.reference,
        Buffer.from(a.text),
        a.byteSize,
        a.sha256,
      ).status;
    if (owned.has(a.reference)) return 'UNCHANGED';
    owned.set(a.reference, a.text);
    return 'PUBLISHED';
  });
  const claim = jest.fn(() => {
    if (realDirectory)
      claimMockStorageDirectory(
        realDirectory,
        target.database,
        target.serverUuid,
        MOCK_REPAIR_VERSION,
      );
  });
  const inTransaction = jest.fn(async (fn: (tx: MockDataExecutor) => Promise<void>) =>
    fn(executor),
  );
  const assertTarget = jest.fn(() => Promise.resolve(target));
  const run = (mode: MockRepairPorts['mode'] = 'write') =>
    runMockRepair({
      executor,
      cipher,
      mode,
      verify,
      claim,
      publish,
      inTransaction,
      assertTarget,
    });
  return {
    catalog,
    db,
    mutations,
    verify,
    publish,
    claim,
    inTransaction,
    assertTarget,
    run,
    owned,
  };
}

describe('S2 repair workbench', () => {
  it('reuses the real close-completeness rules with initial fault and optional fields empty', () => {
    const draft = MOCK_REPAIR_SCENARIOS.find((item) => item.key.endsWith('XC-02'));
    const ready = MOCK_REPAIR_SCENARIOS.find((item) => item.key.endsWith('YG-02'));
    if (!draft || !ready) throw new Error('required scenario missing');
    expect(mockRepairMissingForClose(draft, 71)).toEqual(
      expect.arrayContaining(['steps', 'faults']),
    );
    expect(mockRepairMissingForClose(ready, 71)).toEqual([]);
    expect(ready.maintenance).toMatchObject({ resetResult: null, supplementaryNote: null });
    for (const closed of MOCK_REPAIR_SCENARIOS.filter((item) => item.stage === 'CLOSED')) {
      expect(mockRepairMissingForClose(closed, 71)).toEqual([]);
    }
  });
  it('installs the two-company scenarios and the legally cross-company chain; never writes summaries or reports', async () => {
    const h = harness();
    const preview = await h.run('precheck');
    expect(preview.createRequests).toHaveLength(7);
    expect(preview.createAssets).toHaveLength(3);
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.mutations).toEqual([]);
    await h.run();
    expect(h.inTransaction).toHaveBeenCalledTimes(1);
    expect(h.db.repair_request).toHaveLength(7);
    expect(h.db.repair_request_intake).toHaveLength(7);
    expect(h.db.stored_file).toHaveLength(3);
    expect(h.db.repair_request.filter((x) => x.closure_status === 'CLOSED')).toHaveLength(2);
    const cross = h.db.repair_request.find((x) => x.request_no === 'MOCK-RR-S2-XC-YG-01');
    expect(cross).toMatchObject({
      customer_organization_id: 1,
      owner_organization_id: 1,
      service_organization_id: 2,
      customer_account_id: 35,
      accepted_by_engineer_account_id: 38,
    });
    expect(h.db.repair_request_intake.find((x) => x.id === cross?.intake_id)).toMatchObject({
      customer_organization_id: 1,
      service_organization_id: 2,
      converted_request_id: cross?.id,
    });
    expect(
      h.db.stored_file.find((x) => x.file_id === cross?.maintenance_attachment_file_id),
    ).toMatchObject({
      owner_organization_id: 2,
      uploaded_by_account_id: 38,
      business_type: 'REPAIR_PROCESS',
      business_id: String(cross?.id),
      binding_status: 'BOUND',
    });
    expect(
      h.mutations.every(
        (sql) =>
          !/(maintenance_report|reference_document|async_task|repair_process_entry)/.test(sql),
      ),
    ).toBe(true);
    h.mutations.length = 0;
    h.claim.mockClear();
    h.publish.mockClear();
    expect(await h.run()).toMatchObject({ createRequests: [], createAssets: [] });
    expect(h.mutations).toEqual([]);
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('requires catalog and rejects the wrong live target before file reads or writes', async () => {
    const h = harness();
    h.catalog.models.shift();
    await expect(h.run()).rejects.toThrow(/缺少完整/);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.mutations).toEqual([]);
    expect(h.claim).not.toHaveBeenCalled();
    const h2 = harness();
    h2.assertTarget.mockRejectedValueOnce(new Error('bad UUID'));
    await expect(h2.run()).rejects.toThrow('bad UUID');
    expect(h2.verify).not.toHaveBeenCalled();
    expect(h2.inTransaction).not.toHaveBeenCalled();
  });
  it('rejects an existing wrong service company before publishing or writing', async () => {
    const h = harness();
    await h.run();
    h.db.repair_request[0].service_organization_id = 2;
    h.mutations.length = 0;
    h.publish.mockClear();
    h.claim.mockClear();
    await expect(h.run()).rejects.toThrow(/同键异主/);
    expect(h.mutations).toEqual([]);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
  });
  it('rejects role binding drift found only by the locked recheck before claiming or writing', async () => {
    const h = harness();
    h.inTransaction.mockImplementationOnce(async (fn) => {
      h.catalog.memberships[0].organization_id = 2;
      return fn({
        query: (sql, params) =>
          Promise.resolve().then(() => {
            if (sql.includes('FROM organization WHERE'))
              return h.catalog.orgs.filter((row) => row.organization_code === params?.[0]);
            if (sql.includes('FROM base_user_account a LEFT JOIN'))
              return h.catalog.accounts.filter((row) => row.login_name === params?.[0]);
            if (sql.includes('FROM organization_membership'))
              return h.catalog.memberships.filter((row) => row.account_id === params?.[0]);
            throw new Error('Unexpected recheck query: ' + sql);
          }),
        execute: () => Promise.reject(new Error('Recheck may not write')),
      });
    });
    await expect(h.run()).rejects.toThrow(/等级、角色、可信公司事实漂移/);
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.mutations).toEqual([]);
  });

  it('adds only a missing complete chain within the same version', async () => {
    const h = harness();
    await h.run();
    const row = h.db.repair_request.find((o) => o.request_no === 'MOCK-RR-S2-YG-03');
    h.db.repair_request = h.db.repair_request.filter((o) => o !== row);
    h.db.repair_request_intake = h.db.repair_request_intake.filter((o) => o.id !== row?.intake_id);
    h.db.repair_request_diagnostic_step = h.db.repair_request_diagnostic_step.filter(
      (o) => o.request_id !== row?.id,
    );
    h.db.repair_request_fault_panel = h.db.repair_request_fault_panel.filter(
      (o) => o.request_id !== row?.id,
    );
    h.publish.mockClear();
    expect(await h.run()).toMatchObject({ createRequests: ['MOCK-RR-S2-YG-03'], createAssets: [] });
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.db.repair_request).toHaveLength(7);
  });
  it('writes readable UTF-8 originals in temp storage; a mismatched file is not replaced', async () => {
    const parent = mkdtempSync(join(tmpdir(), 's2-repair-offline-'));
    try {
      const dir = join(parent, target.database);
      mkdirSync(dir);
      const h = harness(dir);
      await h.run();
      for (const f of mockRepairManifest()) {
        const filename = join(dir, f.reference);
        expect(readFileSync(filename, 'utf8')).toContain(f.requestNo);
        expect(readFileSync(filename)).toEqual(
          readFileSync(join(__dirname, 'fixtures/s2-repair', f.filename)),
        );
        expect(verifyMockFileAsset(dir, f.reference, f.byteSize, f.sha256).status).toBe('PRESENT');
      }
      const asset = mockRepairManifest()[0];
      const p = join(dir, asset.reference);
      writeFileSync(p, 'foreign data');
      h.mutations.length = 0;
      h.publish.mockClear();
      await expect(h.run()).rejects.toThrow(/原件归属或校验不符/);
      expect(readFileSync(p, 'utf8')).toBe('foreign data');
      expect(h.publish).not.toHaveBeenCalled();
      expect(h.mutations).toEqual([]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
  it('requires an explicit dataset and dedicated storage root', () => {
    const flags = [
      '--config-env',
      'test.env',
      '--expect-database',
      'x_test',
      '--expect-server-uuid',
      'uuid',
    ];
    expect(
      parseMockDataCliArgs([...flags, '--dataset', 's2-repair', '--storage-root', '/tmp/x_test'])
        .dataset,
    ).toBe('s2-repair');
    expect(() => parseMockDataCliArgs([...flags, '--dataset', 's2-repair'])).toThrow(
      /storage-root/,
    );
    expect(parseMockDataCliArgs([...flags, '--dataset', 's2-catalog']).storageRoot).toBe('');
  });
});
