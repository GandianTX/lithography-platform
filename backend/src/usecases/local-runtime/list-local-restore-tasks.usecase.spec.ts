import {
  LocalRestoreTasksQueryService,
  toLocalRestoreTask,
} from '@src/modules/lithography/queries/local-restore-tasks.query.service';
import { ListLocalRestoreTasksUsecase } from './list-local-restore-tasks.usecase';

const row: Parameters<typeof toLocalRestoreTask>[0] = {
  restoreId: 'task',
  backupId: 'source',
  protectionBackupId: 'protection',
  organizationId: 4,
  status: 'RUNNING',
  checkStatus: 'PASSED',
  checkSnapshot: JSON.stringify({
    checked_at: '2026-12-16T00:00:00.000Z',
    findings: [
      { code: 'MANIFEST_INVALID', message: 'LOCAL_RESTORE_PACKAGE_AUTHENTICATION_FAILED' },
      { code: 'MANIFEST_INVALID', message: '/private/disk/package-path' },
    ],
  }),
  accepted: 1,
  startedAt: new Date('2026-12-16T00:05:00.000Z'),
  finishedAt: null,
  holdRetained: 0,
  resultSummary: '{"claim":{}}',
};

describe('scoped restore task status', () => {
  it('distinguishes acceptance, durable execution hold, and terminal outcome', () => {
    expect(toLocalRestoreTask(row)?.state).toBe('ACCEPTED');
    expect(toLocalRestoreTask({ ...row, holdRetained: 1 })).toMatchObject({
      state: 'MANUAL_INTERVENTION',
      holdRetained: true,
    });
    expect(toLocalRestoreTask({ ...row, status: 'SUCCEEDED', holdRetained: 1 })).toMatchObject({
      state: 'SUCCEEDED',
      holdRetained: true,
    });
    expect(
      toLocalRestoreTask({ ...row, status: 'FAILED', resultSummary: '{"rolledBack":true}' }),
    ).toMatchObject({ state: 'FAILED', rolledBack: true });
  });

  it('distinguishes a live lock, a verified resumable task and an unsafe interruption', () => {
    const held = { ...row, holdRetained: 1, executionLockFree: 1 };
    expect(toLocalRestoreTask({ ...held, executionLockFree: 0, resumeVerified: true })?.state).toBe(
      'EXECUTING',
    );
    expect(toLocalRestoreTask({ ...held, resumeVerified: true })?.state).toBe('RESUMABLE');
    expect(toLocalRestoreTask(held)?.state).toBe('MANUAL_INTERVENTION');
    expect(toLocalRestoreTask({ ...row, executionLockFree: 0 })?.state).toBe('EXECUTING');
  });

  it('displays a cancelled precheck without reporting an executed restore', () => {
    expect(
      toLocalRestoreTask({
        ...row,
        status: 'PENDING',
        checkStatus: 'FAILED',
        accepted: 0,
        protectionBackupId: null,
        resultSummary: '{"cancellation":{"at":"2026-12-16T00:07:00.000Z","actorAccountId":4}}',
      }),
    ).toMatchObject({
      state: 'CANCELLED',
      finishedAt: '2026-12-16T00:07:00.000Z',
      acceptedAt: null,
    });
  });

  it('returns only controlled findings and does not echo raw snapshots or paths', () => {
    const dto = toLocalRestoreTask(row);
    expect(dto?.findings).toEqual([
      { code: 'MANIFEST_INVALID', message: 'LOCAL_RESTORE_PACKAGE_AUTHENTICATION_FAILED' },
    ]);
    expect(JSON.stringify(dto)).not.toContain('private');
    expect(JSON.stringify(dto)).not.toContain('claim');
  });

  it.each([
    [{ role: 'ENGINEER', adminLevel: null, organizationId: 4 }, 4],
    [{ role: 'SUPER_ADMIN', adminLevel: 2, organizationId: 4 }, 5],
    [{ role: 'SUPER_ADMIN', adminLevel: 1, organizationId: null }, undefined],
  ])('rejects invalid scope before querying any task (%p, %p)', async (scope, organizationId) => {
    const query = jest.fn();
    const service = new ListLocalRestoreTasksUsecase(
      { resolve: jest.fn().mockResolvedValue(scope) } as never,
      { readInstallation: jest.fn() } as never,
      new LocalRestoreTasksQueryService({ query } as never),
    );
    await expect(service.execute({ session: {} as never, organizationId })).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  it('counts the extra SQL row before filtering a legacy task, then reports the final page', async () => {
    const newest = Array.from({ length: 49 }, (_, n) => ({ ...row, restoreId: `recent-${n}` }));
    const legacy = { ...row, restoreId: 'legacy', accepted: 0 };
    const old = {
      ...row,
      restoreId: 'old',
      status: 'PENDING',
      accepted: 0,
      protectionBackupId: null,
    };
    const query = jest
      .fn()
      .mockResolvedValueOnce([...newest, legacy, old])
      .mockResolvedValueOnce([old]);
    const service = new LocalRestoreTasksQueryService({ query } as never);
    const first = await service.list('local-installation', 4);
    expect(first.items).toHaveLength(49);
    expect(first.hasMore).toBe(true);
    expect(first.items.some((task) => task.restoreId === 'old')).toBe(false);
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('LIMIT ? OFFSET ?'), [
      'local-installation',
      4,
      51,
      0,
    ]);
    await expect(service.list('local-installation', 4, undefined, 50)).resolves.toMatchObject({
      items: [{ restoreId: 'old', state: 'PRECHECKED' }],
      hasMore: false,
    });
    expect(query).toHaveBeenNthCalledWith(2, expect.any(String), ['local-installation', 4, 51, 50]);
  });

  it('retains forward navigation even when all rows on the current page are unrenderable', async () => {
    const query = jest
      .fn()
      .mockResolvedValue(Array.from({ length: 51 }, () => ({ ...row, accepted: 0 })));
    const service = new LocalRestoreTasksQueryService({ query } as never);
    await expect(service.list('local-installation', 4)).resolves.toEqual({
      items: [],
      hasMore: true,
    });
  });

  it('does not advertise another page when exactly fifty SQL rows exist', async () => {
    const query = jest.fn().mockResolvedValue(Array.from({ length: 50 }, () => row));
    const service = new LocalRestoreTasksQueryService({ query } as never);
    await expect(service.list('local-installation', 4)).resolves.toMatchObject({ hasMore: false });
  });

  it('omitted L2 scope uses session company, and exact IDs stay company and installation scoped', async () => {
    const query = jest.fn().mockResolvedValue([row]);
    const service = new ListLocalRestoreTasksUsecase(
      {
        resolve: jest
          .fn()
          .mockResolvedValue({ role: 'SUPER_ADMIN', adminLevel: 2, organizationId: 4 }),
      } as never,
      {
        readInstallation: jest.fn().mockResolvedValue({ installationId: 'local-installation' }),
      } as never,
      new LocalRestoreTasksQueryService({ query } as never),
    );
    await expect(
      service.execute({ session: {} as never, restoreId: 'task' }),
    ).resolves.toMatchObject({ items: [{ state: 'ACCEPTED' }], hasMore: false });
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(
        /r.target_installation_id = \? AND r.organization_id = \?[\s\S]*AND r.restore_id = \?/,
      ),
      ['local-installation', 4, 'task', 1, 0],
    );
  });
});
