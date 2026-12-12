/**
 * git 控件（widget）的样式常量。
 *
 * 颜色一律通过 host 主题的 `--dsw-alias-*` 设计 token
 * （ui-theme design-platform.css）解析，因此控件会自动跟随
 * 当前浅色/深色主题——绝不硬编码表面样式。布局镜像
 * 官方 primitives：pill 是 24px 的 `Pill` 风格 chip，弹窗是
 * `Menu` 浮层卡片（border-l1、radius 12、shadow-lv3）。
 *
 * 弹窗是固定定位的卡片，portal 到 document.body（见
 * GitPill.tsx）——它绝不能参与顶栏布局，否则会把顶栏
 * 撑大并使其变形。
 */

/** 样式按域拆分到 styles/ 子目录；此处为聚合 barrel，调用方零改动。 */

export * from './styles/pill.ts'
export * from './styles/work.ts'
export * from './styles/popup.ts'
export * from './styles/shared.ts'
export * from './styles/globals.ts'
export * from './styles/center.ts'
export * from './styles/changes.ts'
export * from './styles/new-file.ts'
export * from './styles/history.ts'
export * from './styles/settings.ts'
export * from './styles/markdown.ts'
