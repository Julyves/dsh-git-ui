/**
 * dsh-git-ui 构建脚本（自包含；同时充当 git 安装时的 `prepare`——因此不能假设
 * 自己跑在 monorepo 里，也不能依赖仅开发环境才有的上下文）。
 *
 * 1. Host 半边：tsc 产出 `lib/host/`（ESM + 声明文件）。**永不压缩**——
 *    gateway 的 SRC 模式靠反射方法形参名做参数校验，改名会破坏 wire 契约。
 * 2. Client 半边：esbuild 把 `src/client/index.ts` 打成单文件 `lib/client.js`，
 *    即 dsh-client-modules 加载的 `window.__ModuleLoader__.load({ id, factory })`
 *    闭包格式。平台模块（react、zod、@deepseek-ai/*）保持 external，经 loader
 *    的模块表解析；普通库（shiki 等）内联进产物。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)))

/**
 * 浏览器 loader 提供的平台模块；在产物里必须保持 external。
 *
 * 权威来源：dsh 0.2.2-rc.5 `packages/client/web/src/platform.ts:8-19`
 * （`PLATFORM_MODULES`，seed 静态表见同目录 `seed.ts`）。此处是**逐字镜像**：
 * 多列一个 seed 表里不存在的词不会在构建期报错，但一旦有人 import 它，
 * materialize 时 loader 的 require 找不到对应模块 → 运行时抛错。dsh 升级时
 * 同步这张表（我们的产物只应 require 这里的 specifier）。
 *
 * variant 选择：本插件随 dsh-client-modules 在浏览器里走 ModuleLoader 的
 * `require` 参数，因此任何不在 seed 表里的包都必须内联进产物。
 */
const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  'zod', '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

/** 运行时解析的外部包：宿主 dsh 安装提供 @deepseek-ai/*（peerDependencies）；
 *  Node 内置模块由 esbuild 自动 external。 */
const HOST_EXTERNALS = ['@deepseek-ai/*']

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', encoding: 'utf8' })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

// ── Host 半边：tsc 声明 + esbuild bundle（永不压缩——gateway 的 SRC 模式
//    靠反射方法形参名做参数校验，改名会破坏 wire 契约） ──────────────────────
run('npx', ['tsc', '-p', 'tsconfig.build.json'])
await esbuild.build({
  entryPoints: [resolve(ROOT, 'src/host/index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'es2024',
  external: HOST_EXTERNALS,
  minify: false,
  sourcemap: true,
  outfile: resolve(ROOT, 'lib/host/index.js'),
  logLevel: 'info',
})

// ── Client 半边：单文件 bundle ────────────────────────────────────────────
// 用 CJS 格式 + banner/footer 把整份 bundle 包进 ModuleLoader 的交接格式
// `load({ id, factory: (require) => { ... } })`：factory 体就是 bundle 正文，
// 因此每个 external require（平台模块）都在 materialize 时经 loader 传入的
// `require` 参数解析——与 harness 的 client bundle 契约一致（副作用只在
// factory 内执行）。
await esbuild.build({
  entryPoints: [resolve(ROOT, 'src/client/index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external: PLATFORM_MODULES,
  minify: true,
  sourcemap: true,
  outfile: resolve(ROOT, 'lib/client.js'),
  logLevel: 'info',
  // `var module` / `var exports` 必须声明在 **factory 内部**：放在 factory 外会让
  // 这两个 `var` 落到经典脚本的全局作用域，从而泄漏 `window.module` /
  // `window.exports`（多插件共存或 UMD 探测时会互相干扰）。官方 tsdown 产物的
  // 形状同样是 factory 体首行声明（packages/client/tsdown.client.ts 的 intro）。
  banner: {
    js: 'window.__ModuleLoader__.load({ id: "dsh-git-ui", factory: (require) => {\n'
      + 'var module = { exports: {} }; var exports = module.exports;',
  },
  footer: {
    js: 'return module.exports; } });',
  },
})

// ── 产物断言 ─────────────────────────────────────────────────────────────
const client = readFileSync(resolve(ROOT, 'lib/client.js'), 'utf8')
if (!client.includes('__ModuleLoader__.load')) {
  console.error('build: lib/client.js is missing the __ModuleLoader__.load entry')
  process.exit(1)
}
if (!client.includes("'dsh-git-ui'") && !client.includes('"dsh-git-ui"')) {
  console.error('build: lib/client.js does not carry the bundle id dsh-git-ui')
  process.exit(1)
}
// 产物里的每个外部 require 都必须是 seed 表里的词：多 require 一个宿主没有的
// specifier，构建期不报错、运行时 loader materialize 才炸。这里提前拦住。
const platformModuleSet = new Set(PLATFORM_MODULES)
for (const match of client.matchAll(/\brequire\(\s*['"`]([^'"`]+)['"`]\s*\)/g)) {
  const spec = match[1]
  if (!platformModuleSet.has(spec)) {
    console.error(`build: lib/client.js requires "${spec}", which is not in the dsh browser platform module table`)
    process.exit(1)
  }
}
for (const required of ['lib/host/index.js', 'lib/client.js']) {
  const path = resolve(ROOT, required)
  if (!existsSync(path)) {
    console.error(`build: missing artifact ${required}`)
    process.exit(1)
  }
}
mkdirSync(resolve(ROOT, 'lib'), { recursive: true })
writeFileSync(resolve(ROOT, 'lib/.keep'), '')
console.log('build: OK — lib/host/ (tsc) + lib/client.js (esbuild ModuleLoader closure)')
