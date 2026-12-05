import { afterEach, describe, expect, it } from 'vitest';

import { setRuntimeLanguage } from '@/shared/i18n';

import { GraphQLIngressError, localizedIngressUserMessage } from './errors';

afterEach(() => {
  setRuntimeLanguage('zh-CN');
});

describe('GraphQL 入口错误文案', () => {
  it('中文沿用既有文案', () => {
    setRuntimeLanguage('zh-CN');

    expect(
      localizedIngressUserMessage(new GraphQLIngressError({ type: 'network', message: 'offline' })),
    ).toBe('网络连接异常，请稍后重试。');
  });

  it('英文按错误类型输出英文文案', () => {
    setRuntimeLanguage('en');

    expect(
      localizedIngressUserMessage(new GraphQLIngressError({ type: 'network', message: 'offline' })),
    ).toBe('The network connection is unavailable. Please try again later.');
    expect(
      localizedIngressUserMessage(new GraphQLIngressError({ type: 'graphql', message: 'failed' })),
    ).toBe('The request could not be processed. Please try again later.');
    expect(new GraphQLIngressError({ type: 'graphql', message: 'failed' }).userMessage).toBe(
      'The request could not be processed. Please try again later.',
    );
  });
});
