// src/pages/data-protection/index.tsx

import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';

import { useI18n } from '@/shared/i18n';
import { WorkspaceSectionNav } from '@/shared/ui/workspace-section-nav';

type Section = 'packages' | 'backup' | 'conflicts';

export function DataProtectionPage({
  defaultSection = 'backup',
  panels,
}: {
  defaultSection?: Section;
  panels: Record<Section, ReactNode>;
}) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const requested = params.get('section');
  const active =
    requested === 'packages' || requested === 'backup' || requested === 'conflicts'
      ? requested
      : defaultSection;

  return (
    <div className="page-stack">
      <WorkspaceSectionNav
        sections={[
          {
            current: active === 'packages',
            label: t('recordPackage.title'),
            to: '/local-backup?section=packages',
          },
          {
            current: active === 'backup',
            label: t('local-backup.title'),
            to: '/local-backup?section=backup',
          },
          {
            current: active === 'conflicts',
            label: t('syncConflict.title'),
            to: '/local-backup?section=conflicts',
          },
        ]}
        title={t('workspace.backup.title')}
      />
      {panels[active]}
    </div>
  );
}
