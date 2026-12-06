// src/app/theme/index.ts

import { type ThemeConfig } from 'antd';

export const APP_THEME_CSS_VAR_KEY = 'app-theme';

// 视觉基准 gkj.html 的 Token 映射来源：docs/plan/薛-PR1-S1现状与设计映射-20260914.md 第 3 节。
// 2026-09-14 裁定：本期收敛为浅色，暗色算法路径移除（后续有需要再恢复）。
// 字体（负责人 0914）：拉丁/数字走本地 Inter，中文回退系统中文字体；等宽区域（编号/代码/
// 文件名）用本地 JetBrains Mono。字体经 @fontsource-variable 本地打包，运行时零字体 CDN。
// 真源约定：FONT_STACK_SANS 是 AntD 侧唯一真源；原生 CSS 侧的 --font-sans/--font-mono
// 在 index.css 维护镜像（CSS 无法读取 TS 常量），两处必须同步修改。等宽字体暂无 TS
// 消费方，故不导出 FONT_STACK_MONO，待出现消费方（如代码块组件）时再引入。
export const FONT_STACK_SANS =
  "'Inter Variable', -apple-system, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";

type AppThemeConfigInput = {
  fontSize: number;
};

export function createAppThemeConfig({ fontSize }: AppThemeConfigInput): ThemeConfig {
  return {
    cssVar: {
      key: APP_THEME_CSS_VAR_KEY,
    },
    token: {
      // 2026-12-01 紫青成品基准：按钮 10px、卡片 18px、紧凑控件 10px。
      // 原生 CSS 侧镜像为 index.css 的 --radius-action/--radius-control/--panel-radius
      //（CSS 无法读取 TS 常量），三处必须同步修改；状态胶囊 999px 走 --radius-pill。
      borderRadius: 10,
      borderRadiusLG: 18,
      borderRadiusSM: 10,
      colorBgLayout: '#f5f8fa',
      colorBorderSecondary: '#dfe6f1',
      colorError: '#dc2626',
      colorErrorBg: '#fff1f0',
      colorLink: '#5046e5',
      colorPrimary: '#635bff',
      colorPrimaryActive: '#5046e5',
      colorPrimaryBg: '#f0efff',
      // 成功/启用等非危险状态使用蓝紫语义，保留文字或图标区分，不再使用绿色。
      colorSuccess: '#635bff',
      colorSuccessBg: '#f0efff',
      // S04 可访问性实测：旧弱化前景在浅背景不足 4.5:1，收紧文本语义色但保持状态含义。
      colorSuccessText: '#5046e5',
      colorTextPlaceholder: '#5b6478',
      colorTextTertiary: '#5b6478',
      colorWarning: '#d97706',
      colorWarningBg: '#fff7e6',
      colorWarningText: '#92400e',
      fontFamily: FONT_STACK_SANS,
      fontSize,
    },
  };
}
