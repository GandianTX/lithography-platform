import { LOCAL_RUNTIME_ERROR, PERMISSION_ERROR } from '@core/common/errors/domain-error';
import { resolveBackupViewOrganization } from './local-backup-view-organization';

describe('backup view company scope', () => {
  it('preserves global compatibility and accepts an explicit company for level one', () => {
    expect(resolveBackupViewOrganization(null, undefined)).toBeNull();
    expect(resolveBackupViewOrganization(null, 14)).toBe(14);
  });

  it('uses the trusted company for scoped roles and rejects divergent company filters', () => {
    expect(resolveBackupViewOrganization(4, null)).toBe(4);
    expect(resolveBackupViewOrganization(4, 4)).toBe(4);
    expect(() => resolveBackupViewOrganization(4, 14)).toThrow(
      expect.objectContaining({ code: PERMISSION_ERROR.INSUFFICIENT_PERMISSIONS }),
    );
  });

  it.each([0, -1, 0.5, Number.NaN])('rejects invalid ID %s', (id) => {
    expect(() => resolveBackupViewOrganization(null, id)).toThrow(
      expect.objectContaining({ code: LOCAL_RUNTIME_ERROR.INVALID_PARAMS }),
    );
  });
});
