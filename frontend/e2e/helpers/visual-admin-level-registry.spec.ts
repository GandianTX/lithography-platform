// e2e/helpers/visual-admin-level-registry.spec.ts

// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { mysqlQuery, runGuardedFixtureWrite } from './real-backend';
import { createVisualAdminLevelRegistry } from './visual-admin-level-registry';

vi.mock('./real-backend', () => ({
  mysqlQuery: vi.fn(),
  runGuardedFixtureWrite: vi.fn(),
}));

const read = vi.mocked(mysqlQuery);
const write = vi.mocked(runGuardedFixtureWrite);
const env = {};

beforeEach(() => {
  vi.resetAllMocks();
});

describe('visual admin level registry', () => {
  it('does not write or restore a level already present', () => {
    read.mockReturnValueOnce('101\t1');
    const levels = createVisualAdminLevelRegistry(env);

    levels.assign('mock_super_admin', '1');
    levels.restore('mock_super_admin');

    expect(write).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not restore an account when its pre-write read fails', () => {
    read.mockImplementationOnce(() => {
      throw new Error('read failed');
    });
    const levels = createVisualAdminLevelRegistry(env);

    expect(() => levels.assign('mock_super_admin', '1')).toThrow('read failed');
    levels.restore('mock_super_admin');
    levels.restore('mock_admin_peer');

    expect(write).not.toHaveBeenCalled();
  });

  it.each(['0', '', '2'])('does not register an unconfirmed write (%j)', (result) => {
    read.mockReturnValueOnce('101\t2');
    write.mockReturnValueOnce(result);
    const levels = createVisualAdminLevelRegistry(env);

    expect(() => levels.assign('mock_super_admin', '1')).toThrow('不登记恢复');
    levels.restore('mock_super_admin');

    expect(write).toHaveBeenCalledTimes(1);
  });

  it('restores only earlier confirmed writes when a later write throws', () => {
    const lostReceipt = new Error('unknown write result');
    read
      .mockReturnValueOnce('101\tNULL')
      .mockReturnValueOnce('202\t1')
      .mockReturnValueOnce('101\tNULL');
    write
      .mockReturnValueOnce('1')
      .mockImplementationOnce(() => {
        throw lostReceipt;
      })
      .mockReturnValueOnce('1');

    const levels = createVisualAdminLevelRegistry(env);

    levels.assign('mock_super_admin', '1');
    expect(() => levels.assign('mock_admin_peer', '2')).toThrow(
      expect.objectContaining({
        cause: lostReceipt,
        message: expect.stringContaining('不登记恢复'),
      }),
    );
    levels.restore('mock_admin_peer');
    levels.restore('mock_super_admin');

    expect(write).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenNthCalledWith(
      1,
      env,
      expect.stringContaining(
        "id = 101 AND login_name = 'mock_super_admin' AND admin_level <=> NULL; SELECT ROW_COUNT();",
      ),
    );
    expect(write).toHaveBeenLastCalledWith(
      env,
      expect.stringMatching(
        /SET admin_level = NULL WHERE id = 101 .*admin_level <=> 1; SELECT ROW_COUNT\(\);/,
      ),
    );
    expect(read).toHaveBeenLastCalledWith(
      expect.stringContaining("WHERE id = 101 AND login_name = 'mock_super_admin'"),
    );
  });

  it('reports a concurrent change without falling back to an unconditional write', () => {
    read.mockReturnValueOnce('101\t2');
    write.mockReturnValueOnce('1').mockReturnValueOnce('0');
    const levels = createVisualAdminLevelRegistry(env);

    levels.assign('mock_super_admin', '1');
    expect(() => levels.restore('mock_super_admin')).toThrow('不尝试覆盖当前值');

    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      env,
      expect.stringContaining(
        "SET admin_level = 2 WHERE id = 101 AND login_name = 'mock_super_admin' AND admin_level <=> 1",
      ),
    );
  });

  it('checks the readback and does not repeat a confirmed restore', () => {
    read.mockReturnValueOnce('101\t2').mockReturnValueOnce('101\tNULL');
    write.mockReturnValue('1');
    const levels = createVisualAdminLevelRegistry(env);

    levels.assign('mock_super_admin', '1');
    expect(() => levels.restore('mock_super_admin')).toThrow('恢复后回读不符');
    levels.restore('mock_super_admin');

    expect(write).toHaveBeenCalledTimes(2);
  });
});
