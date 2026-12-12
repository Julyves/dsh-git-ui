/**
 * 构建产物冒烟测试：client bundle 必须注册 ModuleLoader 交接，
 * 且 factory 返回插件形态。在模拟 loader 环境中运行真实 `lib/client.js`
 * （需先 `pnpm build`）。
 *
 * 平台模块（react / zod / @deepseek-ai/*）在 bundle 里是 external，
 * 由模拟的 require 表提供——表内容必须与 dsh 浏览器 seed 表一致：
 * 权威来源 dsh 0.2.2-rc.5 `packages/client/web/src/platform.ts:8-19`
 * （seed 静态表见 `seed.ts`，loader 只认这些词）。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const nodeRequire = createRequire(import.meta.url)

/**
 * 真实 seed 表逐字副本（11 项）。本测试用它同时校验：
 *   1. `build.mjs` 的 PLATFORM_MODULES 与 seed 表逐字一致；
 *   2. bundle 里的外部 require 只出现 seed 词。
 */
const SEED_PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  'zod', '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

/** react 桩：覆盖 bundle 顶层与组件内用到的钩子（memo 为顶层调用）。 */
const reactStub = {
  createElement: () => {},
  jsx: () => {},
  memo: (component: unknown) => component,
  useCallback: (fn: unknown) => fn,
  useLayoutEffect: () => {},
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useState: () => [undefined, () => {}],
  useMemo: (fn: unknown) => (typeof fn === 'function' ? (fn as () => unknown)() : fn),
  createContext: () => ({ Provider: (props: unknown) => props }),
  useContext: () => undefined,
}

/** 模拟 loader 的模块表 require：只认 seed 词（额外 require 直接抛）。 */
function makeRequire(): (spec: string) => unknown {
  return (spec: string): unknown => {
    if (spec === 'react' || spec === 'react/jsx-runtime') return reactStub
    if (spec === 'react-dom') return { createPortal: () => null }
    // zod 已 external，宿主 seed 表提供；测试里用真实 zod 实例模拟 loader 值。
    if (spec === 'zod') return nodeRequire('zod')
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Modal: () => null, Button: () => null, Toast: () => null,
      }
    }
    throw new Error(`unexpected require: ${spec}`)
  }
}

interface Captured {
  id: string
  factory: (requireFn: (spec: string) => unknown) => { name: string; inject: readonly string[]; apply: unknown }
}

function loadBundle(): Captured {
  const code = readFileSync(resolve(import.meta.dirname, '../../lib/client.js'), 'utf8')
    .replace(/\/\/# sourceMappingURL=.*$/s, '')
  let captured: Captured | undefined
  vm.runInNewContext(code, {
    window: { __ModuleLoader__: { load: (payload: Captured) => { captured = payload } } },
    require: makeRequire(),
    module: { exports: {} },
    exports: {},
    console,
    // 浏览器常备定时器：bundle 顶层（语法高亮预热等）会在 factory 执行时用到。
    setTimeout,
    clearTimeout,
  })
  if (captured === undefined) throw new Error('bundle did not register a ModuleLoader handoff')
  return captured
}

describe('client bundle artifact', () => {
  it('registers the dsh-git-ui handoff and returns the plugin shape', () => {
    const { id, factory } = loadBundle()
    expect(id).toBe('dsh-git-ui')
    const plugin = factory(makeRequire())
    expect(plugin.name).toBe('dsh-git-ui')
    expect(plugin.inject).toEqual(['slots', 'remote', 'locale'])
    expect(typeof plugin.apply).toBe('function')
  })

  it('requires only modules in the dsh browser seed table (zod externalized)', () => {
    const code = readFileSync(resolve(import.meta.dirname, '../../lib/client.js'), 'utf8')
    const required = new Set(
      [...code.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]),
    )
    // 不在 seed 表的包一旦 require，materialize 时宿主找不到 → 运行时炸。
    for (const spec of required) expect(SEED_PLATFORM_MODULES).toContain(spec)
    // zod 是 seed 词且体积可观：必须走 external（而不是内联进 bundle）。
    expect(required.has('zod')).toBe(true)
  })

  it('mirrors the seed-table platform modules in build.mjs verbatim', () => {
    const buildSource = readFileSync(resolve(import.meta.dirname, '../../build.mjs'), 'utf8')
    const declaration = /const PLATFORM_MODULES = \[([\s\S]*?)\n\]/.exec(buildSource)
    expect(declaration).not.toBeNull()
    const words = [...declaration![1]!.matchAll(/'([^']+)'/g)].map((match) => match[1])
    expect(words).toEqual(SEED_PLATFORM_MODULES)
    // 快照本身是「11 项、无重复」的权威表（T2.3）：数量/去重都钉死，
    // 避免有人往 PLATFORM_MODULES 里多抄一项宿主种子表没有的词（构建期
    // 守卫拦不住，运行时 loader 的 require 才会炸）。
    expect(SEED_PLATFORM_MODULES).toHaveLength(11)
    expect(new Set(SEED_PLATFORM_MODULES).size).toBe(SEED_PLATFORM_MODULES.length)
  })
})
