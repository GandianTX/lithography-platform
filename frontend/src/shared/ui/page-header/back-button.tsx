// src/shared/ui/page-header/back-button.tsx

import { ArrowLeftOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';

export type PageBackAction = { label: string; onClick: () => void };

export function PageBackButton({ label, onClick }: PageBackAction) {
  return (
    <span className="page-back-button">
      <Tooltip title={label} trigger={['hover', 'focus']}>
        <Button aria-label={label} icon={<ArrowLeftOutlined />} onClick={onClick} shape="circle" />
      </Tooltip>
    </span>
  );
}
