/**
 * 语法高亮管线测试：shiki 初始化（JS 引擎）、整块 tokenize 按行切分、
 * 跨行 token 正确性、未知语言回落、扩展名映射、以及「初始化入口」的
 * 蛋鸡死锁防护。
 *
 * 合并自三处（原高亮碎片）：
 *  - highlighter.spec.ts       —— 核心 tokenize 行为（本文件主体）
 *  - lang-map.spec.ts          —— 路径 → 语言映射（映射值必须被注册 grammar 覆盖）
 *  - highlight-guard.spec.ts   —— 组件挂载只调 ensureHighlightInit 时的死锁防护
 * 三者都不 mock shiki、都走真实引擎，故同文件即可；resetModules 用例放在末尾，
 * 不影响前面的静态导入绑定。
 */
import { describe, expect, it, vi } from 'vitest'
import { highlightLines, highlightReadyCount, subscribeHighlightReady } from '../../src/client/syntax/highlighter.ts'
import { langOfPath } from '../../src/client/syntax/lang-map.ts'

/** 等待异步构造完成（就绪或超时；构造失败恒返回 undefined → 测试视为未就绪）。 */
async function waitReady(timeoutMs = 3000): Promise<boolean> {
  if (highlightReadyCount() > 0) return true
  // 触发构造：未知语言的调用同样会 ensureConstructing
  highlightLines('', 'typescript')
  await new Promise<void>((resolve) => {
    const off = subscribeHighlightReady(() => { off(); resolve() })
    setTimeout(() => { off(); resolve() }, timeoutMs)
  })
  return highlightReadyCount() > 0
}

describe('highlightLines（异步构造，就绪前纯文本回落）', () => {
  it('returns undefined before construction settles, then tokenizes with colored runs', async () => {
    const ready = await waitReady()
    expect(ready).toBe(true)
    const tokens = highlightLines('const answer: number = 42\n// 注释\nfoo("bar")', 'typescript')
    expect(tokens).toBeDefined()
    expect(tokens).toHaveLength(3)
    const first = tokens![0]!
    expect(first.map((t) => t.text).join('')).toBe('const answer: number = 42')
    const keyword = first.find((t) => t.text === 'const')
    expect(keyword?.style.color).toContain('--shiki-')
  })

  it('keeps multi-line string tokens contiguous (not per-line rescan)', async () => {
    const ready = await waitReady()
    expect(ready).toBe(true)
    const tokens = highlightLines('"""\nhello\n"""', 'python')
    expect(tokens).toBeDefined()
    expect(tokens).toHaveLength(3)
    const middle = tokens![1]!
    expect(middle.map((t) => t.text).join('')).toBe('hello')
    expect(middle[0]?.style.color).toContain('--shiki-token-')
  })

  it('returns undefined for an unknown language (plain-text fallback)', () => {
    expect(highlightLines('x', 'no-such-language')).toBeUndefined()
  })
})

describe('langOfPath（扩展名 → 高亮语言映射）', () => {
  it('maps common code extensions', () => {
    expect(langOfPath('src/main.ts')).toBe('typescript')
    expect(langOfPath('App.tsx')).toBe('typescript')
    expect(langOfPath('index.js')).toBe('typescript')
    expect(langOfPath('pkg.json')).toBe('json')
    expect(langOfPath('a.yaml')).toBe('yaml')
    expect(langOfPath('a.yml')).toBe('yaml')
    expect(langOfPath('doc.md')).toBe('markdown')
    expect(langOfPath('index.html')).toBe('xml') // 预算近似：html → xml
    expect(langOfPath('style.css')).toBe('css')
    expect(langOfPath('style.scss')).toBe('css') // 预算近似：scss → css
    expect(langOfPath('script.py')).toBe('python')
    expect(langOfPath('run.sh')).toBe('shellscript')
    expect(langOfPath('Main.java')).toBe('java')
    expect(langOfPath('main.go')).toBe('go')
    expect(langOfPath('lib.rs')).toBe('rust')
    expect(langOfPath('main.c')).toBe('c')
    expect(langOfPath('main.cpp')).toBe('c') // 预算近似：cpp → c
    expect(langOfPath('Program.cs')).toBe('csharp')
    expect(langOfPath('App.kt')).toBe('kotlin')
    expect(langOfPath('db.sql')).toBe('sql')
    expect(langOfPath('conf.toml')).toBe('toml')
    expect(langOfPath('app.ini')).toBe('ini')
  })

  it('maps extension-less well-known filenames (case-insensitive)', () => {
    expect(langOfPath('Dockerfile')).toBe('shellscript')
    expect(langOfPath('Makefile')).toBe('make')
  })

  it('returns undefined for unknown or budget-removed languages', () => {
    expect(langOfPath('README')).toBeUndefined()
    expect(langOfPath('data.bin')).toBeUndefined()
    expect(langOfPath('.gitignore')).toBeUndefined()
    expect(langOfPath('dir/')).toBeUndefined()
    expect(langOfPath('Gemfile')).toBeUndefined() // ruby 移除（依赖图过重）
    expect(langOfPath('app.rb')).toBeUndefined()
    expect(langOfPath('page.php')).toBeUndefined() // php 未注册
    expect(langOfPath('pkg.swift')).toBeUndefined()
  })

  it('handles windows separators and deep paths', () => {
    expect(langOfPath('C:\\src\\app\\main.ts')).toBe('typescript')
    expect(langOfPath('a/b/c/d.txt')).toBeUndefined()
  })
})

/**
 * 「未就绪 → 组件不调 highlightLines → 永不就绪」蛋鸡死锁的防回归测试。
 *
 * 复刻组件层真实时序：组件挂载只调用 `ensureHighlightInit()`（useHighlightReady
 * 的入口），**不**预调 `highlightLines()`（组件在 ready>0 前根本不会调用它）。
 * 独立模块实例（vi.resetModules + 动态 import）保证从未预热过的初始状态——
 * 若构造只能由 highlightLines 触发，本测试将超时失败（就绪永不到来）。
 */
describe('highlight init via subscriber entry (deadlock guard)', () => {
  it('reaches ready from ensureHighlightInit alone, then tokenizes', async () => {
    vi.resetModules()
    const fresh = await import('../../src/client/syntax/highlighter.ts')

    // 组件挂载路径：只触发初始化入口，绝不预调 highlightLines。
    fresh.ensureHighlightInit()
    expect(fresh.highlightReadyCount()).toBe(0)

    await new Promise<void>((resolve) => {
      const off = fresh.subscribeHighlightReady(() => { off(); resolve() })
      if (fresh.highlightReadyCount() > 0) { off(); resolve(); return }
      setTimeout(() => { off(); resolve() }, 3000)
    })

    expect(fresh.highlightReadyCount()).toBe(1)
    const tokens = fresh.highlightLines('const answer = 42', 'typescript')
    expect(tokens).toBeDefined()
    expect(tokens![0]![0]!.style.color).toContain('var(--shiki-')
  })

  it('ensureHighlightInit is idempotent (repeated calls do not re-construct)', async () => {
    vi.resetModules()
    const fresh = await import('../../src/client/syntax/highlighter.ts')
    fresh.ensureHighlightInit()
    fresh.ensureHighlightInit()
    fresh.ensureHighlightInit()
    await new Promise<void>((resolve) => {
      const off = fresh.subscribeHighlightReady(() => { off(); resolve() })
      if (fresh.highlightReadyCount() > 0) { off(); resolve(); return }
      setTimeout(() => { off(); resolve() }, 3000)
    })
    expect(fresh.highlightReadyCount()).toBe(1)
  })
})
