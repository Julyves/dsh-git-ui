/**
 * locale disposer 生命周期回归测试。
 *
 * 背景（dsh 0.2.2-rc.5，`packages/client/locale/src/client/index.ts:393-435`）：
 * `ctx.locale.register(ns, dicts)` 返回 disposer；同一 (namespace, locale)
 * 重复注册会**同步抛错** `locale namespace "git" already has locale "zh"`
 * （:419-423）。而 cordis 的 `effect` 只收集 body 返回的 function/iterable，
 * 返回 undefined 会被丢弃。
 *
 * 回归点：旧实现 `registerLocale` 丢弃了 `ctx.locale.register` 的返回值 →
 * effect 收集不到清理器 → 插件 fiber 重跑（HMR / 重连 / reload）时第二次
 * 注册必抛，`apply` 失败、Pill 消失。这里用严格模拟 locale 服务的桩证明：
 * 重跑在 fiber 清理后不再抛，且清理器确实被 effect 收集。
 */
import { describe, expect, it } from 'vitest'
import { adaptDshClientContext, type DshClientContext } from '../../src/adapters/dsh/client-adapter.ts'
import type { ClientPlatform, GitRemoteLike, LocaleDicts } from '../../src/contracts/client-platform.ts'
import {
  activatePlugin,
  type ControllerLike,
  type PluginDependencies,
} from '../../src/contracts/plugin-activation.ts'

/** 与真实 dsh locale 服务同语义的桩：重复 (ns, locale) 抛错，返回幂等 disposer。 */
function createLocaleService(): {
  register(namespace: string, dictionaries: LocaleDicts): () => void
  has(namespace: string, locale: string): boolean
} {
  const dicts = new Map<string, Map<string, Record<string, string>>>()
  return {
    register(namespace, dictionaries) {
      let locales = dicts.get(namespace)
      if (locales === undefined) {
        locales = new Map()
        dicts.set(namespace, locales)
      }
      // 与 dsh :419-423 相同：先整体校验，任何一个 locale 已存在都不写入。
      for (const locale of Object.keys(dictionaries)) {
        if (locales.has(locale)) {
          throw new Error(`locale namespace "${namespace}" already has locale "${locale}"`)
        }
      }
      for (const [locale, entries] of Object.entries(dictionaries)) locales.set(locale, entries)
      return () => {
        for (const locale of Object.keys(dictionaries)) locales.delete(locale)
      }
    },
    has(namespace, locale) {
      return dicts.get(namespace)?.has(locale) ?? false
    },
  }
}

/** gitInfo Remote 桩：所有方法都返回失败信封（本测试不消费业务结果）。 */
const gitInfoStub: GitRemoteLike = {
  snapshot: async () => ({ ok: false, error: { code: 'timeout' } }),
  run: async () => ({ ok: false, error: { message: 'stub' } }),
  query: async () => ({ ok: false, error: { message: 'stub' } }),
  storageRead: async () => ({ ok: false, error: { message: 'stub' } }),
  storageWrite: async () => ({ ok: false, error: { message: 'stub' } }),
  getPreset: async () => ({ ok: false, error: { message: 'stub' } }),
}

interface Harness {
  ctx: DshClientContext
  locale: ReturnType<typeof createLocaleService>
  /** effect / on / slot provider 注册的清理器数量（cordis 的清理表）。 */
  cleanupCount(): number
  /** 模拟 fiber 卸载：按注册逆序执行并清空全部清理器。 */
  disposeFiber(): void
}

/** 最小 Cordis Context 桩：effect 收集 body 返回值，slots 立即「挂载」。 */
function createHarness(): Harness {
  const locale = createLocaleService()
  const cleanups: (() => void | Promise<void>)[] = []
  const liveSlotEntries = new Set<string>()

  const collect = (cleanup: (() => void | Promise<void>) | void): void => {
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }

  const ctx: DshClientContext = {
    on() {
      const off = (): void => {}
      collect(off)
      return off
    },
    effect(callback) {
      // 真实 cordis 语义：body 执行后收集返回值；undefined 不进入清理表。
      collect(callback())
    },
    async plugin(definition) {
      // 真实 cordis 会新建 child fiber 并在 inject 就绪后 apply；桩里服务已在。
      await definition.apply(ctx)
    },
    remote: {
      async $mount() {
        return async () => {}
      },
      gitInfo: gitInfoStub,
    },
    slots: {
      inject(_slotName, provider) {
        // 桩里把「slot 已挂载」提前到 inject 调用时：provider 立刻执行并登记清理。
        collect(provider())
      },
      register(options) {
        const key = `${options.name}#${options.id}`
        if (liveSlotEntries.has(key)) {
          throw new Error(`slot entry already registered: ${key}`)
        }
        liveSlotEntries.add(key)
        return () => {
          liveSlotEntries.delete(key)
        }
      },
    },
    locale,
  }

  return {
    ctx,
    locale,
    cleanupCount: () => cleanups.length,
    disposeFiber() {
      for (const cleanup of cleanups.splice(0).reverse()) void cleanup()
    },
  }
}

const dicts: LocaleDicts = { zh: { title: '标题' }, en: { title: 'Title' } }

function makeDeps(): PluginDependencies {
  const controller: ControllerLike = {
    subscribe: () => () => {},
    getSnapshot: () => ({ state: 'cold' }),
    refresh: async () => {},
    resync: () => {},
    run: async () => ({ ok: false, error: { code: 'git-error' } }),
    query: async () => ({ ok: false, message: 'stub' }),
    dispose: () => {},
  }
  return {
    remoteContribution: { package: 'dsh-git-ui', descriptors: [] },
    locales: dicts,
    createController: () => controller,
  }
}

/** 两轮激活之间的「fiber 重跑」：先清理旧 fiber，再用同一 platform 激活。 */
async function rerunActivation(harness: Harness, platform: ClientPlatform): Promise<void> {
  await activatePlugin(platform, makeDeps(), () => null)
  harness.disposeFiber()
  await activatePlugin(platform, makeDeps(), () => null)
}

describe('locale disposer lifecycle', () => {
  it('adapter returns the locale disposer instead of dropping it', () => {
    const harness = createHarness()
    const platform = adaptDshClientContext(harness.ctx)

    const dispose = platform.registerLocale('git', dicts)
    expect(typeof dispose).toBe('function')

    // 未撤销前，重复注册就是 dsh 的同步抛错路径（:419-423）。
    expect(() => platform.registerLocale('git', dicts)).toThrow(/already has locale/)
    ;(dispose as () => void)()
    expect(harness.locale.has('git', 'zh')).toBe(false)
    expect(() => platform.registerLocale('git', dicts)).not.toThrow()
  })

  it('effect collects the disposer (undefined would be dropped by cordis)', () => {
    const harness = createHarness()
    const platform = adaptDshClientContext(harness.ctx)

    platform.effect(() => platform.registerLocale('git', dicts), 'dsh-git-ui: dictionaries')
    // 收集到 1 个清理器 = effect body 返回了 disposer；若返回 undefined 则为 0。
    expect(harness.cleanupCount()).toBe(1)

    harness.disposeFiber()
    expect(harness.locale.has('git', 'zh')).toBe(false)
    // fiber 卸载后字典回卷，重新注册不再撞车。
    expect(() => platform.registerLocale('git', dicts)).not.toThrow()
  })

  it('re-running activation on the same platform after fiber cleanup does not throw', async () => {
    const harness = createHarness()
    const platform = adaptDshClientContext(harness.ctx)

    await rerunActivation(harness, platform)
    // 第二轮激活后字典仍然在场（清理发生在两轮之间）。
    expect(harness.locale.has('git', 'zh')).toBe(true)
    expect(harness.locale.has('git', 'en')).toBe(true)
  })

  it('documents the failure mode: without fiber cleanup the second apply throws', async () => {
    const harness = createHarness()
    const platform = adaptDshClientContext(harness.ctx)

    await activatePlugin(platform, makeDeps(), () => null)
    // 不执行 fiber 清理（旧实现丢弃 disposer 时的等效状态）→ 第二次必抛。
    await expect(activatePlugin(platform, makeDeps(), () => null)).rejects.toThrow(
      /locale namespace "git" already has locale/,
    )
  })
})
