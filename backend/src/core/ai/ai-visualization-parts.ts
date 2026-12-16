// Stable v1 scene identifiers shared by static and animated diagnostic replies.
export const AI_VISUALIZATION_PART_IDS = [
  'controller',
  'reticle_cassette',
  'reticle_arm',
  'reticle_table',
  'reticle_vacuum',
  'positioning_laser',
  'wafer_cassette',
  'wafer_arm',
  'alignment_table',
  'wafer_stage',
  'projection_lens',
] as const;
export type AiVisualizationPartId = (typeof AI_VISUALIZATION_PART_IDS)[number];
const ids = new Set<unknown>(AI_VISUALIZATION_PART_IDS);
export const isAiVisualizationPartId = (partId: unknown): partId is AiVisualizationPartId =>
  ids.has(partId);
