// src/entities/assistant-session/index.ts

import type { MessageKey } from '@/shared/i18n';

export type AssistantMessageRole = 'assistant' | 'user';

export type AssistantMessage = {
  content: string;
  /** 固定助手文案的词条键：存在时按当前语言渲染，切换语言即重译 */
  contentKey?: MessageKey;
  id: string;
  role: AssistantMessageRole;
};

export type AssistantRouteCandidate = {
  description: string;
  id: string;
  label: string;
  path: string;
  tags: readonly string[];
};

export type AssistantRouteSuggestion = {
  description: string;
  id: string;
  label: string;
  path: string;
};

export type AssistantReply = {
  content: string;
  contentKey?: MessageKey;
  suggestions: AssistantRouteSuggestion[];
};
