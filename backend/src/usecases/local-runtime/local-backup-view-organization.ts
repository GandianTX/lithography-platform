import {
  DomainError,
  LOCAL_RUNTIME_ERROR,
  PERMISSION_ERROR,
} from '@core/common/errors/domain-error';

/** A null trusted company is level one (validated by LocalRuntimeScopeResolver). */
export function resolveBackupViewOrganization(
  trusted: number | null,
  requested: number | null | undefined,
): number | null {
  if (requested == null) return trusted;
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new DomainError(LOCAL_RUNTIME_ERROR.INVALID_PARAMS, '备份公司参数无效');
  }
  if (trusted !== null && trusted !== requested) {
    throw new DomainError(PERMISSION_ERROR.INSUFFICIENT_PERMISSIONS, '只能查看本公司的备份');
  }
  return requested;
}
