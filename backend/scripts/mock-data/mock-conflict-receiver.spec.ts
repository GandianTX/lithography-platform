import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createMockConflictHandler } from './mock-conflict-receiver';

const local = readFileSync(join(__dirname, 'fixtures/s2-conflict/local-v2.txt'));
const cfg = {
  credential: 'f'.repeat(64),
  organizationId: 70,
  installationId: '22345678-2554-4c79-ad2a-aa2255ff8899',
  accountId: 12,
  recordUuid: '12345678-2554-4c79-ad2a-aa2255ff8899',
  resourceType: 'REPAIR_REQUEST' as const,
  sourceVersion: 2,
  cloudVersion: 3,
  localHash: '0a84d8b1aea266301547126d0b5550e9583778c45bdf6c556ea50000c541a1e5',
  cloudSnapshot: {
    fixture: 'only a prevalidated download-backed snapshot is accepted operationally',
  },
};
const handler = createMockConflictHandler(cfg);
const route = '/business-sync/records';
const asset = 'originals/local-v2.txt';
const purpose = 'BUSINESS_SYNC';
const authorization = 'Bearer ' + cfg.credential;

async function input(change: Record<string, unknown> = {}, withAsset = true) {
  const form = new FormData();
  const metadata = {
    organization_id: cfg.organizationId,
    installation_id: cfg.installationId,
    account_id: cfg.accountId,
    record_uuid: cfg.recordUuid,
    resource_type: cfg.resourceType,
    version_no: cfg.sourceVersion,
    manifest_checksum: '1'.repeat(64),
    idempotency_key: 'fixture',
    originals: [{ relative_path: asset, sha256: cfg.localHash, byte_size: local.length }],
    ...change,
  };
  form.append('metadata', new Blob([JSON.stringify(metadata)]), 'metadata.json');
  if (withAsset) form.append(asset, new Blob([new Uint8Array(local)]), 'local-v2.txt');
  const req = new Request('http://127.0.0.1' + route, { method: 'POST', body: form });
  return {
    header: Object.fromEntries([
      ['x-cloud-purpose', purpose],
      ['authorization', authorization],
      ['content-type', req.headers.get('content-type') ?? ''],
    ]),
    body: Buffer.from(await req.arrayBuffer()),
  };
}

it('emits only the controlled newer-cloud conflict response after real local original bytes match', async () => {
  const { header, body } = await input();
  await expect(handler('POST', route, header, body)).resolves.toEqual({
    status: 200,
    result: {
      status: 'CONFLICT',
      reason: 'CLOUD_NEWER',
      organization_id: cfg.organizationId,
      record_uuid: cfg.recordUuid,
      version_no: cfg.cloudVersion,
      received_originals: [
        { relative_path: asset, byte_size: local.length, sha256: cfg.localHash },
      ],
      snapshot: cfg.cloudSnapshot,
    },
  });
});

it('refuses another company, stale version, or missing original before a conflict response', async () => {
  for (const options of [{ organization_id: 42 }, { version_no: 4 }]) {
    const { header, body } = await input(options);
    await expect(handler('POST', route, header, body)).resolves.toEqual({ status: 422 });
  }
  const { header, body } = await input({}, false);
  await expect(handler('POST', route, header, body)).resolves.toEqual({ status: 422 });
});

it('refuses alternate routes and missing credentials', async () => {
  const { header, body } = await input();
  await expect(handler('GET', route, header, body)).resolves.toEqual({ status: 404 });
  await expect(
    handler('POST', route, { ...header, authorization: 'invalid' }, body),
  ).resolves.toEqual({ status: 403 });
});
