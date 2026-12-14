// src/pages/register-engineer/index.tsx

import { RegisterEngineerForm } from '@/features/registration';

import { useI18n } from '@/shared/i18n';
import { usePageReturn } from '@/shared/navigation';
import { DataCard } from '@/shared/ui/data-card';
import { PageBackButton } from '@/shared/ui/page-header';

/**
 * 工程师注册页（V44 布局）：与客户注册页、登录页共用壳层与居中单列。
 * 标题与说明在卡片上方，卡片标题「注册资料」，返回登录位于标题左侧。
 */
export function RegisterEngineerPage() {
  const { t } = useI18n();
  const back = usePageReturn('/login', t('register.backLogin'));

  return (
    <div className="register-layout">
      <header className="register-header">
        <div className="page-header-title-row register-title-row">
          <PageBackButton {...back} />
          <h1 className="register-title">{t('register.engineerTitle')}</h1>
        </div>
        <p className="register-subtitle">{t('register.engineerSubtitle')}</p>
      </header>

      <div className="register-panel">
        <DataCard title={t('register.cardTitle')}>
          <RegisterEngineerForm />
        </DataCard>
      </div>
    </div>
  );
}
