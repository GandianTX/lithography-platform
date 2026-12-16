import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  historicalJournalPath,
  withHistoricalJournal,
  type HistoricalJournal,
  type Json,
} from './mock-historical-journal';
import {
  checkHistoricalBytes,
  historicalActors,
  historicalScenes,
  HISTORICAL_VERSION,
  type HistoricalActor,
} from './mock-historical-scenes';
import {
  HistoricalAccessDenied,
  HistoricalOutcomeUnknown,
  preflightHistoricalWorkflow,
  runHistoricalWorkflow,
  type HistoricalDetail,
  type HistoricalFact,
  type HistoricalInput,
  type HistoricalSession,
} from './mock-historical-workflow';

function fixture() {
  const actors = new Map(
    historicalActors.map(({ login }, index) => [
      login,
      { id: index + 30, companyId: index < 2 ? 7 : 8, modelId: 12 + (index % 2) },
    ]),
  );
  const rows = new Map<number, HistoricalFact>();
  const marks = new Map<string, Json>();
  const views = new Map<number, HistoricalDetail>();
  const bytes = new Map<string, Uint8Array>();
  const writes = { create: 0, upload: 0, submit: 0, confirm: 0 };
  const counters = { peerDocument: 0, peerAttachment: 0, denied: 0 };
  const keys: string[] = [];
  const flags = {
    loseCreate: false,
    loseUpload: false,
    loseSubmit: false,
    wrongDownload: false,
    loseReceipt: false,
    badAccess: false,
  };
  let nextFile = 1;
  const journal: HistoricalJournal = {
    read: (key, stage) => marks.get(key + '/' + stage) ?? null,
    append(key, stage, value) {
      const name = key + '/' + stage;
      if (marks.has(name)) throw new Error('duplicate reservation');
      if (stage === 'verified' && flags.loseReceipt) throw new Error('disk receipt failed');
      marks.set(name, value);
    },
  };
  function access() {
    counters.denied++;
    return new HistoricalAccessDenied('not found');
  }
  function session(person: HistoricalActor): HistoricalSession {
    const author =
      actors.get(person.login) ??
      (() => {
        throw new Error('bad actor');
      })();
    function add(input: HistoricalInput, submissionKey: string | null) {
      if (
        input.sourceType !== 'HISTORICAL_CASE' ||
        'repairRequestId' in input ||
        'aiUsage' in input.draft
      )
        throw new Error('not a pure historical fixture');
      const old =
        submissionKey &&
        Array.from(rows.values()).find((row) => row.submissionKey === submissionKey);
      if (old) return old.id;
      const id = rows.size + 100;
      const status = submissionKey ? 'SUBMITTED' : 'DRAFT';
      const asset = historicalScenes.find(({ title }) => title === input.draft.title)?.original;
      const files =
        input.attachment && asset
          ? [
              {
                id: id + 900,
                fileId: input.attachment.fileId,
                filename: asset.filename,
                mime: asset.mime,
                size: asset.byteSize,
              },
            ]
          : [];
      rows.set(id, {
        id,
        authorId: author.id,
        creatorId: author.id,
        companyId: author.companyId,
        createdAt: '2026-01-01 12:00:00',
        status,
        submissionKey,
        source: 'HISTORICAL_CASE',
        repairRequestId: null,
        documentCount: submissionKey ? 1 : 0,
        versionCount: submissionKey ? 1 : 0,
      });
      views.set(id, {
        id,
        status,
        canEdit: !submissionKey,
        source: input.sourceType,
        repairRequestId: null,
        files,
        content: { ...input.draft, currentVersionNo: submissionKey ? 1 : 0 },
      });
      return id;
    }
    const formal = (id: number) => ({
      reportId: id,
      referenceDocumentId: id + 1000,
      versionId: id + 2000,
    });
    function own(id: number) {
      const row = rows.get(id);
      if ((!flags.badAccess && row?.authorId !== author.id) || row?.companyId !== author.companyId)
        throw access();
      const view = views.get(id);
      if (!row || !view) throw access();
      return view;
    }
    function document(doc: number) {
      const id = doc - 1000;
      const row = rows.get(id);
      if (row?.status !== 'SUBMITTED' || row.companyId !== author.companyId) throw access();
      if (row.authorId !== author.id) counters.peerDocument++;
      return { reportId: id, versionId: id + 2000 };
    }
    function download(fileId: string) {
      const buffer = bytes.get(fileId);
      if (!buffer) throw access();
      return flags.wrongDownload ? Buffer.from('different bytes') : buffer;
    }
    return {
      upload: async (spec) => {
        writes.upload++;
        const fileId = 'a0000000-0000-0000-0000-' + String(nextFile++).padStart(12, '0');
        bytes.set(fileId, Buffer.from(spec.text, 'utf8'));
        if (flags.loseUpload) throw new HistoricalOutcomeUnknown('lost upload');
        return Promise.resolve({ fileId, uploadContextId: 'a0000000-0000-0000-0000-111111111111' });
      },
      create: async (input) => {
        writes.create++;
        const id = add(input, null);
        if (flags.loseCreate) throw new HistoricalOutcomeUnknown('lost create');
        return Promise.resolve(id);
      },
      submit: async (input) => {
        writes.submit++;
        keys.push(input.submissionRequestId);
        const id = add(input, input.submissionRequestId);
        if (flags.loseSubmit) throw new HistoricalOutcomeUnknown('lost submit');
        return Promise.resolve(formal(id));
      },
      confirm: async (input) => {
        writes.confirm++;
        keys.push(input.submissionRequestId);
        return Promise.resolve(formal(add(input, input.submissionRequestId)));
      },
      detail: async (id) => Promise.resolve(own(id)),
      findOwn: async (id, kind) => {
        const { status } = own(id);
        if ((kind === 'DRAFT') !== (status === 'DRAFT')) throw access();
        return Promise.resolve({ status, documentId: status === 'DRAFT' ? null : id + 1000 });
      },
      document: async (id) => Promise.resolve(document(id)),
      download: async (id) => Promise.resolve(download(id)),
      downloadPublished: async (documentId, attachmentId) => {
        const doc = document(documentId);
        const file = views.get(doc.reportId)?.files.find(({ id }) => id === attachmentId)?.fileId;
        if (!file) throw access();
        counters.peerAttachment++;
        return Promise.resolve(download(file));
      },
    };
  }
  const gate = jest.fn();
  const login = jest.fn((actor: HistoricalActor) => Promise.resolve(session(actor)));
  const deps = {
    gate,
    actors,
    facts: () => [...rows.values()],
    uploadedIds: () => [...bytes.keys()],
    journal,
    login,
    verifyStaged: () => undefined,
  };
  const run = () => runHistoricalWorkflow(deps);
  return { deps, actors, rows, marks, views, flags, writes, keys, run, gate, login, counters };
}

it('creates twelve historical reports for the four exact actors, then does not write on rerun', async () => {
  const h = fixture();
  const results = await h.run();
  expect(new Set(results.map(({ key }) => key))).toEqual(
    new Set(historicalScenes.map(({ key }) => key)),
  );
  const actors = [...h.actors.values()];
  for (const actor of actors) {
    const rows = [...h.rows.values()].filter(({ authorId }) => authorId === actor.id);
    expect(rows.map(({ status }) => status)).toEqual(['DRAFT', 'DRAFT', 'SUBMITTED']);
    expect(rows.every(({ companyId }) => companyId === actor.companyId)).toBe(true);
    expect(rows.map(({ id }) => h.views.get(id)?.files.length)).toEqual([0, 1, 1]);
  }
  expect(h.writes).toEqual({ create: 8, submit: 4, upload: 8, confirm: 0 });
  expect(h.counters.peerAttachment).toBe(4);
  expect(h.counters.denied).toBeGreaterThan(0);
  expect((await h.run()).every((row) => !row.created && !row.changed)).toBe(true);
  expect(h.writes).toEqual({ create: 8, submit: 4, upload: 8, confirm: 0 });
});
it('never recreates a report when creation succeeded but the response or disk receipt was lost', async () => {
  for (const flag of ['loseCreate', 'loseReceipt'] as const) {
    const h = fixture();
    h.flags[flag] = true;
    await expect(h.run()).rejects.toThrow();
    expect(h.rows.size).toBe(1);
    h.flags[flag] = false;
    await expect(h.run()).rejects.toThrow(/禁止重复创建/);
    expect(h.writes.create).toBe(1);
  }
});
it('never uploads again when the remote upload result was lost', async () => {
  const h = fixture();
  h.flags.loseUpload = true;
  await expect(h.run()).rejects.toThrow();
  h.flags.loseUpload = false;
  await expect(h.run()).rejects.toThrow(/禁止重复上传/);
  expect(h.writes.upload).toBe(1);
});
it('does not reupload when only a remotely staged file survives a lost journal segment', async () => {
  const h = fixture();
  h.flags.loseUpload = true;
  await expect(h.run()).rejects.toThrow();
  h.marks.delete('HIS-XC-E1-D2/upload-pending');
  h.flags.loseUpload = false;
  await expect(h.run()).rejects.toThrow(/未登记的维修报告原件/);
  expect(h.writes.upload).toBe(1);
});
it('uses precisely the original request key to confirm a lost formal response', async () => {
  const h = fixture();
  h.flags.loseSubmit = true;
  await h.run();
  expect(h.writes).toEqual({ create: 8, submit: 4, upload: 8, confirm: 4 });
  expect(h.rows.size).toBe(12);
  for (let i = 0; i < h.keys.length; i += 2) expect(h.keys[i]).toBe(h.keys[i + 1]);
});
it('keeps user edits, attachment changes and a manually submitted former draft', async () => {
  const h = fixture();
  await h.run();
  const original = h.views.get(101);
  const submitted = h.views.get(100);
  const row = h.rows.get(100);
  if (!original || !submitted || !row) throw new Error('missing fixtures');
  const edited = {
    ...original,
    content: { title: 'user edit', repairActions: 'user edit' },
    files: [],
  };
  h.views.set(101, edited);
  h.views.set(100, { ...submitted, status: 'SUBMITTED', canEdit: false });
  h.rows.set(100, { ...row, status: 'SUBMITTED', documentCount: 1, versionCount: 1 });
  const output = await h.run();
  expect(output.filter(({ changed }) => changed).map(({ id, status }) => [id, status])).toEqual([
    [100, 'SUBMITTED'],
    [101, 'DRAFT'],
  ]);
  expect(h.views.get(101)).toBe(edited);
  expect(h.writes).toEqual({ create: 8, submit: 4, upload: 8, confirm: 0 });
});
it.each(['wrong author', 'wrong company', 'restore missing ID', 'lost journal'])(
  '%s stops before another write',
  async (mode) => {
    const h = fixture();
    await h.run();
    const row = h.rows.get(100);
    if (!row) throw new Error('missing fixture');
    if (mode === 'wrong author') h.rows.set(100, { ...row, authorId: 700 });
    if (mode === 'wrong company') h.rows.set(100, { ...row, companyId: 800 });
    if (mode === 'restore missing ID') h.rows.delete(100);
    if (mode === 'lost journal') h.marks.clear();
    await expect(h.run()).rejects.toThrow();
    expect(h.writes).toEqual({ create: 8, submit: 4, upload: 8, confirm: 0 });
  },
);
it('rejects bad downloaded bytes and keeps the incomplete reservation', async () => {
  const h = fixture();
  h.flags.wrongDownload = true;
  await expect(h.run()).rejects.toThrow(/SHA-256/);
  expect(h.marks.has('HIS-XC-E1-D2/create-pending')).toBe(true);
  expect(h.marks.has('HIS-XC-E1-D2/verified')).toBe(false);
  expect(() => {
    const spec = historicalScenes[1].original;
    if (!spec) throw new Error('missing fixture');
    checkHistoricalBytes(spec, Buffer.from('mismatch'));
  }).toThrow(/SHA-256/);
});
it('rejects an API that exposes another author’s report even within the same company', async () => {
  const h = fixture();
  h.flags.badAccess = true;
  await expect(h.run()).rejects.toThrow(/权限隔离/);
  expect(h.writes.create).toBe(1);
});
it('fails before login, upload or report writes if the live target gate rejects', async () => {
  const h = fixture();
  h.gate.mockImplementation(() => {
    throw new Error('correct probe but wrong API schema');
  });
  await expect(h.run()).rejects.toThrow(/wrong API/);
  expect(h.login).not.toHaveBeenCalled();
  expect(h.writes).toEqual({ create: 0, submit: 0, upload: 0, confirm: 0 });
});
it('does not treat startup verification as authorization for later mutations', async () => {
  const h = fixture();
  for (let i = 0; i < 6; i++) h.gate.mockImplementationOnce(() => undefined);
  h.gate.mockImplementation(() => {
    throw new Error('changed target');
  });
  await expect(h.run()).rejects.toThrow(/changed target/);
  expect(h.writes.create).toBe(0);
});
it('serializes the real private journal and never recreates missing enrollment', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mock-historical-'));
  const target = {
    database: 'lithography_hist_unit_test',
    serverUuid: '12345678-abcd-abcd-abcd-123456789abc',
  };
  const dir = historicalJournalPath(root, target);
  try {
    mkdirSync(dirname(dir), { mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    await expect(withHistoricalJournal(root, target, () => Promise.resolve())).rejects.toThrow();
    writeFileSync(
      join(dir, 'enrollment.json'),
      JSON.stringify({ ...target, version: HISTORICAL_VERSION }),
      { mode: 0o600 },
    );
    await withHistoricalJournal(root, target, async (j) => {
      j.append('HIS-XC-E1-D1', 'create-pending', { authorId: 30 });
      await expect(withHistoricalJournal(root, target, () => Promise.resolve())).rejects.toThrow();
    });
    await withHistoricalJournal(root, target, async (j) => {
      expect(j.read('HIS-XC-E1-D1', 'create-pending')).toEqual({ authorId: 30 });
      expect(() => j.append('HIS-XC-E1-D1', 'create-pending', {})).toThrow();
      return Promise.resolve();
    });
    writeFileSync(join(dir, 'enrollment.json'), JSON.stringify({ ...target, version: 'v-next' }), {
      mode: 0o600,
    });
    await expect(withHistoricalJournal(root, target, () => Promise.resolve())).rejects.toThrow(
      /版本/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('preflights partial success without login or publication, and resumes only missing scenarios', async () => {
  const h = fixture();
  const append = h.deps.journal.append;
  const blockedKey = historicalScenes[1].key;
  h.deps.journal.append = (key, stage, value) => {
    if (key === blockedKey && stage === 'upload-pending')
      throw new Error('pre-request interruption');
    append(key, stage, value);
  };
  await expect(h.run()).rejects.toThrow('pre-request interruption');
  expect(h.writes).toEqual({ create: 1, submit: 0, upload: 0, confirm: 0 });
  h.deps.journal.append = append;
  h.login.mockClear();
  expect(preflightHistoricalWorkflow(h.deps, () => [])).toEqual({ registered: 1, pending: 11 });
  expect(h.login).not.toHaveBeenCalled();
  const resumed = await h.run();
  expect(resumed.filter(({ created }) => created)).toHaveLength(11);
  h.marks.clear();
  h.login.mockClear();
  expect(() => preflightHistoricalWorkflow(h.deps, () => [])).toThrow(/未登记/);
  await expect(h.run()).rejects.toThrow(/未登记/);
  expect(h.login).not.toHaveBeenCalled();
  expect(h.writes).toEqual({ create: 8, submit: 4, upload: 8, confirm: 0 });
});

it('requires the same fixed and intact private demo enrollment, without creating it at preflight', async () => {
  const root = mkdtempSync(join(tmpdir(), 'demo-hist-'));
  const database = 'simulated_existing_demo';
  const serverUuid = 'abcdef11-abcd-abcd-abcd-123456789abc';
  const parent = join(root, 'demo-journal');
  const directory = join(parent, database + '--' + serverUuid);
  const demo = {
    directory,
    enrollmentId: serverUuid,
    apiOrigin: 'http://127.0.0.1:14081',
    originals: '/var/local/demo-originals',
  };
  const enrollment = join(directory, 'enrollment.json');
  const run = jest.fn(async (store: HistoricalJournal) =>
    Promise.resolve(store.read(historicalScenes[0].key, 'verified')),
  );
  const read = (target = { database, serverUuid, demo }) =>
    withHistoricalJournal(root, target, run, true);
  try {
    await expect(read()).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    mkdirSync(parent, { mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(
      enrollment,
      JSON.stringify({ database, serverUuid, mode: 'demo', version: HISTORICAL_VERSION, ...demo }),
      { mode: 0o600 },
    );
    await expect(read()).resolves.toBeNull();
    await expect(read({ database: 'renamed_db', serverUuid, demo })).rejects.toThrow();
    await expect(
      read({ database, serverUuid: 'abcdef22-abcd-abcd-abcd-123456789abc', demo }),
    ).rejects.toThrow();
    await expect(
      read({ database, serverUuid, demo: { ...demo, directory: parent } }),
    ).rejects.toThrow();
    await expect(
      read({ database, serverUuid, demo: { ...demo, originals: '/var/local/other-originals' } }),
    ).rejects.toThrow();
    writeFileSync(join(directory, '.running'), 'held', { flag: 'wx', mode: 0o600 });
    await expect(read()).rejects.toThrow(/运行锁/);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
