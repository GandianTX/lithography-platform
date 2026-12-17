// src/shared/litho-parts/index.ts
// Stable protocol part identity and labels shared by the repair form and the diagnostic canvas.

import type { MessageKey } from '@/shared/i18n';

export const LITHO_PART_LABELS = {
  controller: 'ai.part.controller',
  reticle_cassette: 'ai.part.reticle_cassette',
  reticle_arm: 'ai.part.reticle_arm',
  reticle_table: 'ai.part.reticle_table',
  reticle_vacuum: 'ai.part.reticle_vacuum',
  positioning_laser: 'ai.part.positioning_laser',
  wafer_cassette: 'ai.part.wafer_cassette',
  wafer_arm: 'ai.part.wafer_arm',
  alignment_table: 'ai.part.alignment_table',
  wafer_stage: 'ai.part.wafer_stage',
  projection_lens: 'ai.part.projection_lens',
} as const satisfies Record<string, MessageKey>;

export type LithoPartId = keyof typeof LITHO_PART_LABELS;
export const LITHO_PART_IDS = Object.keys(LITHO_PART_LABELS) as LithoPartId[];
