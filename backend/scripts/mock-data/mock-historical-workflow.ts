import { randomUUID } from 'node:crypto';
import {
  checkHistoricalBytes,
  historicalActors,
  historicalDraft,
  historicalScenes,
  historicalSha256,
  type HistoricalActor,
  type HistoricalOriginal,
  type HistoricalScene,
} from './mock-historical-scenes';
import { positive, record, type HistoricalJournal, type Json } from './mock-historical-journal';
import { HIST_UUID } from './mock-historical-target';

export type HistoricalActorFact = Readonly<{ id: number; companyId: number; modelId: number }>;
export type HistoricalFact = Readonly<{
  id: number;
  authorId: number;
  creatorId: number;
  companyId: number;
  source: string;
  repairRequestId: number | null;
  createdAt: string;
  status: string;
  submissionKey: string | null;
  documentCount: number;
  versionCount: number;
}>;
export type HistoricalFile = Readonly<{ fileId: string; uploadContextId: string }>;
export type HistoricalFormal = Readonly<{
  reportId: number;
  versionId: number;
  referenceDocumentId: number;
}>;
export type HistoricalDetail = Readonly<{
  id: number;
  source: string;
  repairRequestId: number | null;
  status: string;
  canEdit: boolean;
  content: Json;
  files: readonly {
    id: number;
    fileId: string | null;
    filename: string;
    mime: string;
    size: number;
  }[];
}>;
export type HistoricalInput = Readonly<{
  sourceType: 'HISTORICAL_CASE';
  draft: ReturnType<typeof historicalDraft>;
  attachment?: HistoricalFile;
}>;
export type HistoricalSubmit = HistoricalInput & { readonly submissionRequestId: string };
export interface HistoricalSession {
  upload(spec: HistoricalOriginal): Promise<HistoricalFile>;
  create(input: HistoricalInput): Promise<number>;
  submit(input: HistoricalSubmit): Promise<HistoricalFormal>;
  confirm(input: HistoricalSubmit): Promise<HistoricalFormal>;
  detail(id: number): Promise<HistoricalDetail>;
  findOwn(
    id: number,
    kind: 'DRAFT' | 'FORMAL',
  ): Promise<{ status: string; documentId: number | null }>;
  document(id: number): Promise<{ reportId: number; versionId: number }>;
  download(fileId: string): Promise<Uint8Array>;
  downloadPublished(documentId: number, attachmentId: number): Promise<Uint8Array>;
}
export interface HistoricalWorkflow {
  gate: () => void;
  actors: ReadonlyMap<HistoricalActor['login'], HistoricalActorFact>;
  facts: () => readonly HistoricalFact[];
  uploadedIds: () => readonly string[];
  login: (actor: HistoricalActor, expected: HistoricalActorFact) => Promise<HistoricalSession>;
  verifyStaged: (
    file: HistoricalFile,
    spec: HistoricalOriginal,
    actor: HistoricalActorFact,
    reportId: number | null,
  ) => void;
  journal: HistoricalJournal;
}

export class HistoricalAccessDenied extends Error {}
export class HistoricalOutcomeUnknown extends Error {}

function requireOwner(row: HistoricalFact, expected: HistoricalActorFact) {
  if (
    row.authorId !== expected.id ||
    row.creatorId !== expected.id ||
    row.companyId !== expected.companyId ||
    row.source !== 'HISTORICAL_CASE' ||
    row.repairRequestId !== null ||
    !row.createdAt
  )
    throw new Error('登记报告的作者、公司或来源不符');
}

function checkedId(raw: unknown) {
  return typeof raw === 'string' && HIST_UUID.test(raw);
}
function storedFile(row: Json, spec: HistoricalOriginal): HistoricalFile {
  if (!checkedId(row.fileId) || !checkedId(row.uploadContextId) || row.sha256 !== spec.sha256)
    throw new Error('原件回执与合成清单不符');
  return { fileId: String(row.fileId), uploadContextId: String(row.uploadContextId) };
}
function contentHash(detail: HistoricalDetail) {
  return historicalSha256(JSON.stringify({ content: detail.content, files: detail.files }));
}

type Saved = {
  id: number;
  createdAt: string;
  contentHash: string;
  status: string;
  formal?: HistoricalFormal;
};
function readSaved(value: Json): Saved {
  const id = positive(value.id);
  if (
    typeof value.createdAt !== 'string' ||
    !value.createdAt ||
    typeof value.contentHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.contentHash) ||
    (value.status !== 'DRAFT' && value.status !== 'SUBMITTED')
  )
    throw new Error('历史补档终态回执损坏');
  if (value.status === 'DRAFT' && value.formal !== undefined) throw new Error('草稿不能有正式回执');
  const formal = value.status === 'SUBMITTED' ? record(value.formal) : null;
  return {
    id,
    createdAt: value.createdAt,
    contentHash: value.contentHash,
    status: value.status,
    ...(formal
      ? {
          formal: {
            reportId: id,
            versionId: positive(formal.versionId),
            referenceDocumentId: positive(formal.referenceDocumentId),
          },
        }
      : {}),
  };
}
type Entry = {
  scene: HistoricalScene;
  actor: HistoricalActorFact;
  saved: Saved | null;
  staged: HistoricalFile | null;
  submissionKey: string | null;
};
function enrollEntries(deps: Pick<HistoricalWorkflow, 'actors' | 'journal'>): Entry[] {
  if (
    !historicalActors.every(({ login }) => deps.actors.has(login)) ||
    deps.actors.size !== historicalActors.length
  )
    throw new Error('未核实全部四位工程师');
  const actors = historicalActors.map(({ login }) => {
    const actor = deps.actors.get(login);
    if (!actor) throw new Error('工程师未登记');
    positive(actor.id);
    positive(actor.modelId);
    positive(actor.companyId);
    return actor;
  });
  if (
    new Set(actors.map(({ id }) => id)).size !== 4 ||
    actors[0].companyId !== actors[1].companyId ||
    actors[2].companyId !== actors[3].companyId ||
    actors[0].companyId === actors[2].companyId
  )
    throw new Error('四位工程师或两家公司归属不符');
  return historicalScenes.map((scene) => {
    const actor = deps.actors.get(scene.actor.login);
    if (!actor) throw new Error('工程师未登记');
    const read = (stage: Parameters<HistoricalJournal['read']>[1]) =>
      deps.journal.read(scene.key, stage);
    const uploaded = read('upload-receipt');
    const uploadPending = read('upload-pending');
    const create = read('create-pending');
    const submit = read('submit-pending');
    const verified = read('verified');
    const saved = verified ? readSaved(verified) : null;
    if (uploadPending && (!scene.original || uploadPending.sha256 !== scene.original.sha256))
      throw new Error('上传预约内容不符，禁止重复上传');
    if (Boolean(uploaded) !== Boolean(uploadPending))
      throw new Error('上传回执不明确，禁止重复上传');
    const staged = scene.original && uploaded ? storedFile(uploaded, scene.original) : null;
    if ((create || submit || saved) && scene.original && !staged)
      throw new Error('报告预约缺少原件回执');
    if (create && !saved) throw new Error('草稿创建结果不明，禁止重复创建');
    if (saved && (scene.variant === 'F1' ? !submit || !saved.formal : !create || saved.formal))
      throw new Error('预约和终态回执不闭合');
    for (const mark of [create, submit]) {
      if (mark && (mark.authorId !== actor.id || mark.companyId !== actor.companyId))
        throw new Error('历史补档预约归属不符');
    }
    if (
      (scene.variant === 'F1' && create) ||
      (scene.variant !== 'F1' && submit) ||
      (submit && !checkedId(submit.submissionKey))
    )
      throw new Error('提交预约不符');
    return {
      scene,
      actor,
      saved,
      staged,
      submissionKey: submit ? String(submit.submissionKey) : null,
    };
  });
}

function checkKnownFacts(entries: readonly Entry[], facts: readonly HistoricalFact[]) {
  const known = new Set<number>();
  for (const entry of entries) {
    const { saved, submissionKey, actor } = entry;
    const rows = facts.filter((row) =>
      saved ? row.id === saved.id : submissionKey !== null && row.submissionKey === submissionKey,
    );
    if (rows.length > 1 || (saved && rows.length !== 1))
      throw new Error('登记记录缺失或重号；可能是库恢复或日志漂移');
    for (const row of rows) {
      requireOwner(row, actor);
      if (
        known.has(row.id) ||
        (saved && row.createdAt !== saved.createdAt) ||
        (submissionKey && row.submissionKey !== submissionKey) ||
        (saved?.status === 'SUBMITTED' && row.status !== 'SUBMITTED')
      ) {
        throw new Error('登记记录身份或正式终态漂移');
      }
      known.add(row.id);
    }
  }
  if (known.size !== facts.length)
    throw new Error('目标含未登记的历史记录；禁止按标题认领或当成首次装载');
}
async function denied(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    if (error instanceof HistoricalAccessDenied) return;
    throw error;
  }
  throw new Error('权限隔离未通过');
}

async function readOwn(session: HistoricalSession, id: number) {
  const detail = await session.detail(id);
  if (detail.id !== id || detail.source !== 'HISTORICAL_CASE' || detail.repairRequestId !== null) {
    throw new Error('报告详情与登记 ID 或来源不符');
  }
  const formal = detail.status === 'SUBMITTED';
  if ((!formal && detail.status !== 'DRAFT') || detail.canEdit === formal)
    throw new Error('报告状态或可编辑性不符');
  const listing = await session.findOwn(id, formal ? 'FORMAL' : 'DRAFT');
  if (listing.status !== detail.status || formal !== (listing.documentId !== null))
    throw new Error('本人新版列表与报告详情不符');
  return { detail, listing };
}

async function proveVisibility(
  entry: Entry,
  id: number,
  own: HistoricalSession,
  sessions: ReadonlyMap<string, HistoricalSession>,
  formal: HistoricalFormal | undefined,
  verifyOriginal: boolean,
) {
  const { scene, actor } = entry;
  const { detail, listing } = await readOwn(own, id);
  if (formal && (formal.reportId !== id || formal.referenceDocumentId !== listing.documentId))
    throw new Error('正式回执与已发布资料不符');
  let original: HistoricalDetail['files'][number] | undefined;
  if (verifyOriginal && scene.original) {
    const spec = scene.original;
    original = detail.files.find((file) => file.fileId === entry.staged?.fileId);
    if (
      detail.files.length !== 1 ||
      !original?.fileId ||
      original.filename !== spec.filename ||
      original.mime !== spec.mime ||
      original.size !== spec.byteSize
    )
      throw new Error('已绑定原件与回执不符');
    checkHistoricalBytes(spec, await own.download(original.fileId));
  } else if (verifyOriginal && detail.files.length !== 0) {
    throw new Error('无原件场景意外绑定了原件');
  }
  if (listing.documentId !== null) {
    const ownDoc = await own.document(listing.documentId);
    if (
      ownDoc.reportId !== id ||
      (formal && ownDoc.versionId !== formal.versionId) ||
      (detail.content.currentVersionNo !== 1 && formal !== undefined)
    )
      throw new Error('正式资料与报告冻结来源不符');
  }
  for (const [login, peer] of sessions) {
    if (login === scene.actor.login) continue;
    await denied(() => peer.detail(id));
    await denied(() => peer.findOwn(id, detail.status === 'SUBMITTED' ? 'FORMAL' : 'DRAFT'));
    const peerActor = historicalActors.find((person) => person.login === login);
    if (!peerActor) throw new Error('工程师未登记');
    const documentId = listing.documentId;
    if (documentId === null) continue;
    if (peerActor.company === scene.actor.company) {
      const document = await peer.document(documentId);
      if (document.reportId !== id || (formal && document.versionId !== formal.versionId))
        throw new Error('同公司正式资料读回不符');
      if (original && scene.original)
        checkHistoricalBytes(scene.original, await peer.downloadPublished(documentId, original.id));
    } else {
      await denied(() => peer.document(documentId));
      if (original) {
        const attachmentId = original.id;
        await denied(() => peer.downloadPublished(documentId, attachmentId));
      }
    }
  }
  return { detail, actor: actor.id };
}

type HistoricalPreflight = Pick<
  HistoricalWorkflow,
  'gate' | 'actors' | 'facts' | 'journal' | 'verifyStaged'
>;

function inspectHistoricalEntries(deps: HistoricalPreflight) {
  deps.gate();
  const entries = enrollEntries(deps);
  const initialFacts = deps.facts();
  checkKnownFacts(entries, initialFacts);
  for (const entry of entries) {
    const { staged, saved, scene, submissionKey, actor } = entry;
    if (!saved && staged && scene.original) {
      const bound =
        submissionKey === null
          ? undefined
          : initialFacts.find((row) => row.submissionKey === submissionKey);
      deps.verifyStaged(staged, scene.original, actor, bound?.id ?? null);
    }
  }
  return { entries, initialFacts };
}

export function preflightHistoricalWorkflow(
  deps: HistoricalPreflight,
  suspectUploadedIds: (verifiedReportIds: readonly number[]) => readonly string[],
) {
  const { entries } = inspectHistoricalEntries(deps);
  const known = new Set(entries.flatMap(({ staged }) => (staged ? [staged.fileId] : [])));
  const savedIds = entries.flatMap(({ saved }) => (saved ? [saved.id] : []));
  if (suspectUploadedIds(savedIds).some((id) => !known.has(id)))
    throw new Error('存在未登记的维修报告原件；不可当作首次上传');
  return { registered: savedIds.length, pending: entries.length - savedIds.length };
}

export async function runHistoricalWorkflow(deps: HistoricalWorkflow) {
  const { entries, initialFacts } = inspectHistoricalEntries(deps);
  const sessions = new Map<string, HistoricalSession>();
  for (const person of historicalActors) {
    const { login } = person;
    const actor = deps.actors.get(login);
    if (!actor) throw new Error('工程师未登记');
    deps.gate();
    sessions.set(login, await deps.login(person, actor));
  }
  const result: { key: string; id: number; status: string; changed: boolean; created: boolean }[] =
    [];

  // A restored or lost journal must not turn a separately staged upload into a fresh run.
  // User replacements are allowed by their currently verified report binding, never by filename.
  const knownFiles = new Set(entries.flatMap(({ staged }) => (staged ? [staged.fileId] : [])));
  // Prove all existing entries before uploading or creating anything new.
  for (const entry of entries.filter(({ saved }) => saved !== null)) {
    const { saved, scene } = entry;
    const own = sessions.get(scene.actor.login);
    if (!saved || !own) throw new Error('缺少报告读回上下文');
    const observed = await readOwn(own, saved.id);
    for (const { fileId } of observed.detail.files) if (fileId) knownFiles.add(fileId);
    const changed =
      contentHash(observed.detail) !== saved.contentHash || observed.detail.status !== saved.status;
    const actual = await proveVisibility(entry, saved.id, own, sessions, saved.formal, !changed);
    result.push({
      key: scene.key,
      id: saved.id,
      status: actual.detail.status,
      changed,
      created: false,
    });
  }
  if (deps.uploadedIds().some((fileId) => !knownFiles.has(fileId))) {
    throw new Error('存在未登记的维修报告原件；不可当作首次上传');
  }
  for (const entry of entries.filter(({ saved }) => saved === null)) {
    const { scene, actor } = entry;
    const own = sessions.get(scene.actor.login);
    if (!own) throw new Error('缺少报告写入上下文');
    deps.gate();
    if (scene.original && !entry.staged) {
      const spec = scene.original;
      checkHistoricalBytes(spec, Buffer.from(spec.text, 'utf8'));
      deps.journal.append(scene.key, 'upload-pending', { sha256: spec.sha256 });
      deps.gate();
      const file = await own.upload(spec);
      entry.staged = storedFile({ ...file, sha256: spec.sha256 }, spec);
      deps.journal.append(scene.key, 'upload-receipt', { ...file, sha256: spec.sha256 });
      deps.verifyStaged(entry.staged, spec, actor, null);
    }
    const input: HistoricalInput = {
      sourceType: 'HISTORICAL_CASE',
      draft: historicalDraft(scene, actor.modelId),
      ...(entry.staged ? { attachment: entry.staged } : {}),
    };
    let formal: HistoricalFormal | undefined;
    let id: number;
    const resuming = entry.submissionKey !== null;
    const presentBeforeRun =
      resuming && initialFacts.some((row) => row.submissionKey === entry.submissionKey);
    if (scene.variant === 'F1') {
      const submissionRequestId = entry.submissionKey ?? randomUUID();
      const digest = historicalSha256(JSON.stringify(input));
      if (resuming) {
        if (deps.journal.read(scene.key, 'submit-pending')?.digest !== digest)
          throw new Error('原提交内容变动；禁止用同键发送不同载荷');
      } else
        deps.journal.append(scene.key, 'submit-pending', {
          authorId: actor.id,
          companyId: actor.companyId,
          submissionKey: submissionRequestId,
          digest,
        });
      entry.submissionKey = submissionRequestId;
      const submitted = { ...input, submissionRequestId };
      deps.gate();
      // Confirmation is potentially a write and is gated exactly like submit.
      try {
        formal = resuming ? await own.confirm(submitted) : await own.submit(submitted);
      } catch (error) {
        if (resuming || !(error instanceof HistoricalOutcomeUnknown)) throw error;
        deps.gate();
        formal = await own.confirm(submitted);
      }
      id = formal.reportId;
    } else {
      deps.journal.append(scene.key, 'create-pending', {
        authorId: actor.id,
        companyId: actor.companyId,
      });
      deps.gate();
      id = await own.create(input);
    }
    deps.gate();
    const row = deps.facts().find((fact) => fact.id === id);
    if (!row) throw new Error('独立读回缺少正式 API 回执对应记录');
    requireOwner(row, actor);
    if (
      row.status !== (formal ? 'SUBMITTED' : 'DRAFT') ||
      row.documentCount !== (formal ? 1 : 0) ||
      row.versionCount !== (formal ? 1 : 0) ||
      (formal && row.submissionKey !== entry.submissionKey)
    ) {
      throw new Error('独立记录状态或提交标识不符');
    }
    const { detail } = await proveVisibility(entry, id, own, sessions, formal, true);
    if (detail.status !== row.status || detail.content.title !== scene.title)
      throw new Error('首次装载详情不符');
    deps.journal.append(scene.key, 'verified', {
      id,
      createdAt: row.createdAt,
      status: detail.status,
      contentHash: contentHash(detail),
      ...(formal ? { formal } : {}),
    });
    result.push({
      key: scene.key,
      id,
      status: detail.status,
      changed: false,
      created: !presentBeforeRun,
    });
  }
  checkKnownFacts(enrollEntries(deps), deps.facts());
  return result;
}
