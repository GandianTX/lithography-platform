// src/pages/register-customer/index.tsx

import { RegisterCustomerForm } from '@/features/registration';

import { useI18n } from '@/shared/i18n';
import { usePageReturn } from '@/shared/navigation';
import { DataCard } from '@/shared/ui/data-card';
import { PageBackButton } from '@/shared/ui/page-header';

/**
 * 客户注册页（V44 布局）：与登录页共用壳层（灰蓝底 + 左上角品牌）。
 * 主体为居中单列——标题与说明在卡片上方，卡片标题「注册资料」，
 * 返回登录位于标题左侧。
 */
export function RegisterCustomerPage() {
  const { t } = useI18n();
  const back = usePageReturn('/login', t('register.backLogin'));

  return (
    <div className="register-layout">
      <header className="register-header">
        <div className="page-header-title-row register-title-row">
          <PageBackButton {...back} />
          <h1 className="register-title">{t('register.customerTitle')}</h1>
        </div>
        <p className="register-subtitle">{t('register.customerSubtitle')}</p>
      </header>

      <div className="register-panel">
        <DataCard title={t('register.cardTitle')}>
          <RegisterCustomerForm />
        </DataCard>
      </div>
    </div>
  );
}
