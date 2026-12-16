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
      state: 'EXECUTION_HELD',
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
    ).resolves.toMatchObject([{ state: 'ACCEPTED' }]);
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(
        /r.target_installation_id = \? AND r.organization_id = \? AND r.restore_id = \?/,
      ),
      ['local-installation', 4, 'task'],
    );
  });
});
