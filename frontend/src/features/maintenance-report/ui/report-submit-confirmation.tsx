// src/features/maintenance-report/ui/report-submit-confirmation.tsx

import { useContext, useState } from 'react';
import { Alert, Button, message, Space } from 'antd';

import { useI18n } from '@/shared/i18n';

import {
  hasPendingReportSubmit,
  ObsoleteReportSubmitError,
  ReportSubmitScopeContext,
  retryPendingReportSubmit,
} from '../application/report-submit-confirmation';

export function ReportSubmitConfirmation({
  target,
  onConfirmed,
  onObsolete,
}: {
  target: Parameters<typeof retryPendingReportSubmit>[0];
  onConfirmed: () => void;
  onObsolete: (error: ObsoleteReportSubmitError) => void;
}) {
  const { t } = useI18n();
  const scope = useContext(ReportSubmitScopeContext);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!hasPendingReportSubmit(target, scope)) return null;
  return (
    <Alert
      showIcon
      type="warning"
      title={t('maintenanceReport.confirmation.title')}
      description={
        <Space orientation="vertical" size="small">
          <span>
            {t(
              failed
                ? 'maintenanceReport.confirmation.failed'
                : 'maintenanceReport.confirmation.description',
            )}
          </span>
          <Button
            loading={busy}
            onClick={() => {
              if (busy) return;
              setBusy(true);
              setFailed(false);
              void retryPendingReportSubmit(target, scope)
                .then(onConfirmed)
                .catch((error: unknown) => {
                  if (error instanceof ObsoleteReportSubmitError) {
                    onObsolete(error);
                    void message.warning(
                      t(
                        error.expiredAttachmentFileId
                          ? 'maintenanceReport.confirmation.attachmentExpired'
                          : 'maintenanceReport.confirmation.obsolete',
                      ),
                    );
                  } else {
                    setFailed(true);
                  }
                })
                .finally(() => setBusy(false));
            }}
          >
            {t('maintenanceReport.confirmation.retry')}
          </Button>
        </Space>
      }
    />
  );
}
