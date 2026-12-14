import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const ROUTE = '/business-sync/records';
const maxBytes = 512 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const checksum = /^[a-f0-9]{64}$/;

export interface MockConflictReceiverConfig {
  readonly credential: string;
  readonly organizationId: number;
  readonly installationId: string;
  readonly accountId: number;
  readonly recordUuid: string;
  readonly resourceType: 'REPAIR_REQUEST' | 'MAINTENANCE_REPORT' | 'REFERENCE_DOCUMENT';
  readonly sourceVersion: number;
  readonly localHash: string;
  readonly cloudVersion: number;
  readonly cloudSnapshot: Record<string, unknown>;
}

function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('object');
  return Object.fromEntries(Object.entries(raw));
}

function eq(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function validConfig(c: MockConflictReceiverConfig) {
  if (
    !/^[a-f0-9]{64}$/.test(c.credential) ||
    !uuid.test(c.recordUuid) ||
    !uuid.test(c.installationId)
  )
    throw new Error('invalid receiver credentials or identities');
  for (const n of [c.organizationId, c.accountId, c.sourceVersion, c.cloudVersion])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('invalid numeric identity');
  if (!checksum.test(c.localHash) || c.cloudVersion <= c.sourceVersion)
    throw new Error('invalid version or digest');
  if (!['REPAIR_REQUEST', 'MAINTENANCE_REPORT', 'REFERENCE_DOCUMENT'].includes(c.resourceType))
    throw new Error('invalid fixture scope');
  if (!Object.keys(object(c.cloudSnapshot)).length) throw new Error('missing cloud snapshot');
}

function scope(c: MockConflictReceiverConfig) {
  return {
    organization_id: c.organizationId,
    installation_id: c.installationId,
    account_id: c.accountId,
    resource_type: c.resourceType,
    record_uuid: c.recordUuid,
    version_no: c.sourceVersion,
  };
}

async function original(form: FormData, list: unknown, expectedHash: string) {
  if (!Array.isArray(list) || list.length !== 1) throw new Error('one original is required');
  const entry = object(list[0]);
  const path = entry.relative_path;
  if (typeof path !== 'string' || !/^originals\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(path))
    throw new Error('invalid file name');
  const bits = form.getAll(path);
  const part = bits[0];
  if (bits.length !== 1 || !(part instanceof Blob)) throw new Error('original missing');
  const bytes = Buffer.from(await part.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (
    !bytes.length ||
    entry.byte_size !== bytes.length ||
    entry.sha256 !== actual ||
    actual !== expectedHash
  )
    throw new Error('original integrity mismatch');
  if ([...form.keys()].length !== 2) throw new Error('unexpected part');
  return { relative_path: path, byte_size: bytes.length, sha256: actual };
}

async function handleMultipart(
  contentType: string,
  bytes: Buffer,
  config: MockConflictReceiverConfig,
) {
  try {
    const form = await new Response(new Uint8Array(bytes), {
      headers: new Headers([['content-type', contentType]]),
    }).formData();
    const metadata = form.get('metadata');
    if (!(metadata instanceof Blob) || metadata.size > 65_536) throw new Error('invalid metadata');
    const data = object(JSON.parse(await metadata.text()) as unknown);
    for (const [key, value] of Object.entries(scope(config)))
      if (data[key] !== value) return { status: 422 };
    if (
      typeof data.manifest_checksum !== 'string' ||
      !checksum.test(data.manifest_checksum) ||
      typeof data.idempotency_key !== 'string' ||
      !data.idempotency_key
    )
      return { status: 422 };
    const received = await original(form, data.originals, config.localHash);
    return {
      status: 200,
      result: {
        status: 'CONFLICT',
        reason: 'CLOUD_NEWER',
        organization_id: config.organizationId,
        record_uuid: config.recordUuid,
        version_no: config.cloudVersion,
        received_originals: [received],
        snapshot: config.cloudSnapshot,
      },
    };
  } catch {
    return { status: 422 };
  }
}

export function createMockConflictHandler(config: MockConflictReceiverConfig) {
  validConfig(config);
  return async (
    method: string | undefined,
    path: string | undefined,
    headers: IncomingMessage['headers'],
    bytes: Buffer,
  ) => {
    if (method !== 'POST' || path !== ROUTE) return { status: 404 };
    if (
      headers['x-cloud-purpose'] !== 'BUSINESS_SYNC' ||
      typeof headers.authorization !== 'string' ||
      !eq(headers.authorization, 'Bearer ' + config.credential)
    )
      return { status: 403 };
    if (!bytes.length || bytes.length > maxBytes) return { status: 413 };
    if (
      typeof headers['content-type'] !== 'string' ||
      !headers['content-type'].startsWith('multipart/form-data;')
    )
      return { status: 415 };
    return handleMultipart(headers['content-type'], bytes, config);
  };
}

function send(res: ServerResponse, code: number, payload: unknown) {
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.writeHead(code);
  res.end(JSON.stringify(payload));
}

async function receive(
  req: IncomingMessage,
  res: ServerResponse,
  handle: ReturnType<typeof createMockConflictHandler>,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) throw new Error('invalid HTTP body');
      size += chunk.length;
      if (size > maxBytes) {
        res.setHeader('connection', 'close');
        send(res, 413, {});
        return;
      }
      chunks.push(chunk);
    }
    const r = await handle(req.method, req.url, req.headers, Buffer.concat(chunks));
    send(res, r.status, r.result ?? {});
  } catch {
    if (!res.headersSent) send(res, 400, {});
  }
}

function serve() {
  const [, , confirm, configFile, portString] = process.argv;
  if (confirm !== '--confirm=LOCAL-MOCK-CONFLICT' || process.argv.length !== 5)
    throw new Error('confirmation');
  const configPath = realpathSync(configFile);
  const info = lstatSync(configFile);
  if (
    configFile !== configPath ||
    !info.isFile() ||
    (info.mode & 0o077) !== 0 ||
    info.size > 65536 ||
    !/^\/home\/gandiantx\/secure\/s2f-[a-z0-9-]+\/business-sync\.json$/.test(configPath)
  )
    throw new Error('private config required');
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as MockConflictReceiverConfig;
  const port = Number(portString);
  if (!Number.isInteger(port) || port < 40000 || port > 49151) throw new Error('invalid port');
  const handle = createMockConflictHandler(raw);
  const server = createServer((req, res) => {
    void receive(req, res, handle);
  });
  server.requestTimeout = 10_000;
  server.on('error', () => {
    process.stderr.write('Mock conflict receiver unavailable\n');
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write('Controlled Mock conflict receiver ready\n');
  });
}

if (require.main === module) {
  try {
    serve();
  } catch {
    process.stderr.write('Mock conflict receiver setup refused\n');
    process.exitCode = 1;
  }
}
