// src/features/error-feedback/ui/error-block.spec.tsx

import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { ErrorBlock } from './error-block';

function renderBlock(tone: 'error' | 'neutral' | 'warning') {
  return render(
    <MemoryRouter>
      <ErrorBlock
        actions={[]}
        description="说明"
        icon={<span aria-hidden>!</span>}
        statusCode={404}
        title="页面不存在"
        tone={tone}
      />
    </MemoryRouter>,
  );
}

describe('ErrorBlock 状态色', () => {
  it('中性态使用可访问的三级文字 token，不使用 quaternary 弱色', () => {
    const { container } = renderBlock('neutral');
    const code = container.querySelector('.error-block-status-code');

    expect(code?.getAttribute('style')).toContain('var(--ant-color-text-tertiary)');
    expect(code?.getAttribute('style')).not.toContain('quaternary');
  });

  it('警告态使用警告文本 token，不使用低对比琥珀原色', () => {
    const { container } = renderBlock('warning');
    const code = container.querySelector('.error-block-status-code');

    expect(code?.getAttribute('style')).toContain('var(--ant-color-warning-text)');
    expect(code?.getAttribute('style')).not.toContain('var(--ant-color-warning)');
  });
});
