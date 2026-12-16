import type { AiPartId } from '../domain/litho-geometry';

type LocalPoint = readonly [x: number, z: number, lift?: number];
type Motion = 'circuit' | 'slot' | 'pivot' | 'slide' | 'vacuum' | 'beam' | 'align' | 'lens';

type Profile = {
  readonly scan: 'X' | 'Z';
  readonly motion: Motion;
  readonly zh: string;
  readonly en: string;
  readonly reach?: number;
  readonly angle?: number;
};

/** Coordinates are normalized to each part's local box, never supplied by the model. */
export const DIAGNOSTIC_MOTION_PROFILES: Readonly<Record<AiPartId, Profile>> = {
  controller: { scan: 'X', motion: 'circuit', zh: '信号巡检', en: 'Signal sweep' },
  reticle_cassette: {
    scan: 'Z',
    motion: 'slot',
    zh: '掩模板槽位',
    en: 'Reticle slots',
    reach: 0.58,
  },
  reticle_arm: { scan: 'X', motion: 'pivot', zh: '转动行程', en: 'Rotation travel', angle: 0.67 },
  reticle_table: { scan: 'X', motion: 'slide', zh: '取板行程', en: 'Table travel', reach: 0.72 },
  reticle_vacuum: { scan: 'Z', motion: 'vacuum', zh: '吸附面检查', en: 'Suction surface' },
  positioning_laser: { scan: 'X', motion: 'beam', zh: '定位光路', en: 'Positioning beam' },
  wafer_cassette: { scan: 'X', motion: 'slot', zh: '晶圆槽位', en: 'Wafer slots', reach: -0.68 },
  wafer_arm: {
    scan: 'X',
    motion: 'pivot',
    zh: '晶圆手臂转动',
    en: 'Wafer arm rotation',
    angle: -0.52,
  },
  alignment_table: { scan: 'Z', motion: 'align', zh: '双轴对位', en: 'Two-axis alignment' },
  wafer_stage: { scan: 'Z', motion: 'slide', zh: '行程', en: 'Travel' },
  projection_lens: { scan: 'Z', motion: 'lens', zh: '镜头光轴', en: 'Lens optical axis' },
};

export function diagnosticLocalPoint(profile: Profile, u: number, feedback: boolean): LocalPoint {
  switch (profile.motion) {
    case 'pivot': {
      const theta = u * (profile.angle ?? 0.67);
      return [-0.86 + 1.63 * Math.cos(theta), 1.91 * Math.sin(theta)];
    }
    case 'slide':
      return [u * (profile.reach ?? 1), feedback ? 0.26 * (u - 0.44) : profile.reach ? -0.22 : 0];
    case 'circuit':
      return [u, u < -0.4 ? -0.58 : u < 0.25 ? -0.58 + (u + 0.4) * 1.65 : 0.49];
    case 'slot':
      return [(profile.reach ?? 0.58) * (u < 0.25 ? -1 : 1) * 0.54, u, 0.06];
    case 'vacuum':
      return [0.68 * Math.cos(u * 2.75), 0.68 * Math.sin(u * 2.75), 0.04];
    case 'beam':
      return [u, u * 0.54, 0.08 + (u + 0.83) * 0.36];
    case 'align':
      return [Math.min(u + 0.24, 0.24), Math.max(0, u) - 0.25];
    case 'lens':
      return [0.42 * Math.cos(u * 3.1), 0.42 * Math.sin(u * 3.1), 0.06 + (u + 0.83) * 0.33];
  }
}
