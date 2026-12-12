// @vitest-environment jsdom
/**
 * RecordsTab 组件测试：结构级断言用 react-dom/server 静态渲染，交互级
 * （duplicate key 告警）用真实 createRoot 挂载——故本文件跑在 jsdom 下。
 *
 * 回归目标（2026-08-24 bug）：过滤（如「外部」）无结果时旧实现**提前 return
 * 空态**，把含过滤按钮的工具栏一并丢弃——用户被卡死在空态页无法切换过滤。
 * 修复后工具栏恒渲染；空态只在内容区呈现，并按原因区分文案。
 *
 * 另含自 records-merge-dup.spec.tsx 合并来的渲染级回归锁（R-D2）：合并时段的
 * 重复条目必须先去重，否则 React 报 duplicate key（同卡片重复行）。
 */
import { describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { RecordsTab } from '../../src/client/records/index.tsx'
import { zh } from '../../src/client/locales.ts'
import type { TurnWorkRecord, WorkEntry } from '../../src/host/types.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false

/** 翻译桩：直接读 zh 字典（键集合与 GitKey 同源）。 */
const t = (key: keyof typeof zh): string => zh[key]

/** 构造一个 turn（可覆盖）。 */
function turn(overrides: Partial<TurnWorkRecord>): TurnWorkRecord {
  return {
    turn: 1, startAt: 0, endAt: 1_000_000, hasWork: true, narrative: null, internal: [], sibling: [], external: [],
    ...overrides,
  }
}

/** 一条工作条目。 */
function entry(path: string, state: WorkEntry['state'] = 'dirty'): WorkEntry {
  return { path, status: 'modified', state, firstSeenAt: 0, commitHash: null, attribution: 'authoritative' }
}

/** 渲染 RecordsTab 为静态 HTML 字符串。 */
function render(records: readonly TurnWorkRecord[] | null, initialFilter: 'all' | 'internal' | 'sibling' | 'external' = 'all', loadFailed = false): string {
  return renderToStaticMarkup(
    <RecordsTab records={records} loadFailed={loadFailed} t={t} onOpenDiff={() => {}} initialFilter={initialFilter} />,
  )
}

describe('RecordsTab — 过滤空态不卡死（回归）', () => {
  it('过滤无结果时：工具栏与三个过滤按钮仍渲染，可切换退出', () => {
    // 只有 internal 条目；切到「外部」过滤 → 无结果
    const records = [turn({ turn: 1, internal: [entry('src/a.ts')] })]
    const html = render(records, 'external')

    // 空态文案（区分于「无时段」）
    expect(html).toContain(t('work.emptyFiltered'))
    expect(html).not.toContain(t('work.emptySessions'))

    // 三个过滤按钮（退出通道）全部在场
    expect(html).toContain(t('work.filter.all'))
    expect(html).toContain(t('work.group.internal'))
    expect(html).toContain(t('work.group.sibling'))
    expect(html).toContain(t('work.group.external'))
    // 「外部」为激活态（aria-pressed）
    expect(html).toContain('aria-pressed="true"')
    // 摘要仍显示（会话级统计不随过滤丢失；模板占位符已被替换）
    expect(html).toContain('1 个时段')
  })

  it('无任何时段时：显示「还没有工作时段」但工具栏仍在', () => {
    const records = [turn({ turn: 1, hasWork: false })]
    const html = render(records)

    expect(html).toContain(t('work.emptySessions'))
    // 工具栏（摘要 + 过滤）不被空态吞掉
    expect(html).toContain(t('work.filter.all'))
    expect(html).toContain(t('work.group.external'))
  })

  it('records=null：显式 loadFailed 显示失败态；缺省显示加载中（R4 三分）', () => {
    const failed = render(null, 'all', true)
    expect(failed).toContain(t('work.loadFailed'))
    const loading = render(null)
    expect(loading).toContain(t('center.loading'))
    expect(loading).not.toContain(t('work.loadFailed'))
  })
})

describe('RecordsTab — 正常展示', () => {
  it('全部过滤下渲染时段卡片与展开条目（最近时段默认展开）', () => {
    const records = [turn({
      turn: 1,
      internal: [entry('src/a.ts')],
      sibling: [entry('gen/c.ts')],
      external: [entry('docs/b.md')],
    })]
    const html = render(records)

    expect(html).toContain('src/a.ts')
    expect(html).toContain('gen/c.ts')
    expect(html).toContain('docs/b.md')
    // 三个分组标题在场（本会话 / 其他会话 / 外部）
    expect(html).toContain(t('work.group.internal'))
    expect(html).toContain(t('work.group.sibling'))
    expect(html).toContain(t('work.group.external'))
  })

  it('「其他会话」过滤下仅保留含 sibling 条目的时段', () => {
    const records = [
      turn({ turn: 1, internal: [entry('src/a.ts')] }),
      turn({ turn: 2, startAt: 2_000_000, endAt: 3_000_000, sibling: [entry('gen/c.ts')] }),
    ]
    const html = render(records, 'sibling')
    expect(html).toContain('gen/c.ts')
    expect(html).not.toContain('src/a.ts')
  })
})

describe('RecordsTab — 任务叙事', () => {
  it('时段卡片头部渲染用户指令摘要(叙事优先于时间窗)', () => {
    const records = [turn({ turn: 1, narrative: '修复登录超时', internal: [entry('src/a.ts')] })]
    const html = render(records)
    expect(html).toContain('修复登录超时')
  })
})

describe('RecordsTab — 时段批量暂存（B1 行动闭环）', () => {
  it('execute 注入且存在仍变更条目时渲染「暂存 AI 变更 / 暂存全部」操作条', () => {
    const records = [turn({
      turn: 1,
      internal: [entry('src/a.ts')],
      sibling: [entry('gen/c.ts')],
      external: [entry('docs/b.md')],
    })]
    const html = renderToStaticMarkup(
      <RecordsTab records={records} t={t} onOpenDiff={() => {}} execute={async () => true} />,
    )
    expect(html).toContain(t('work.stage.ai'))
    expect(html).toContain(t('work.stage.all'))
  })

  it('无 execute 注入时不渲染操作条（测试/降级形态一致）', () => {
    const records = [turn({ turn: 1, internal: [entry('src/a.ts')] })]
    const html = render(records)
    expect(html).not.toContain(t('work.stage.ai'))
  })

  it('全部条目已提交（无 dirty）时不渲染操作条', () => {
    const records = [turn({ turn: 1, internal: [entry('src/a.ts', 'committed')] })]
    const html = renderToStaticMarkup(
      <RecordsTab records={records} t={t} onOpenDiff={() => {}} execute={async () => true} />,
    )
    expect(html).not.toContain(t('work.stage.ai'))
    expect(html).not.toContain(t('work.stage.all'))
  })
})

describe('RecordsTab — 提交跳转（B2 深链）', () => {
  it('已提交且带哈希的条目渲染为可点击链接（查看提交）', () => {
    const committed = { ...entry('src/a.ts', 'committed'), commitHash: 'd'.repeat(40) }
    const records = [turn({ turn: 1, internal: [committed] })]
    const html = renderToStaticMarkup(
      <RecordsTab records={records} t={t} onOpenDiff={() => {}} onOpenCommit={() => {}} />,
    )
    expect(html).toContain('src/a.ts')
    expect(html).toContain(t('work.jumpCommit'))
  })

  it('已提交但无哈希的条目保持纯展示(不可点击)', () => {
    const records = [turn({ turn: 1, internal: [entry('src/a.ts', 'committed')] })]
    const html = render(records)
    expect(html).not.toContain(t('work.jumpCommit'))
  })
})

describe('RecordsTab — 无变更产出时段(可展开 + 标注)', () => {
  it('一个 hasWork 但无任何条目的时段:头部标注「无变更产出」,展开显示空态', () => {
    const records = [turn({ turn: 1, internal: [], sibling: [], external: [] })]
    const html = render(records)
    // 头部徽章(基于时段真实条目数)。
    expect(html).toContain(t('work.noChange'))
    // 最近时段默认展开 → 展开区空态文案在场。
    expect(html).toContain(t('work.noChangeEmpty'))
  })

  it('过滤下无该组条目但时段真实有条目:不误标「无变更产出」', () => {
    const records = [turn({ turn: 1, internal: [entry('src/a.ts')] })]
    const html = render(records, 'sibling')
    expect(html).not.toContain(t('work.noChange'))
  })
})

// 本组渲染用例依赖文件头的 `@vitest-environment jsdom`；移除 pragma 会因缺少 DOM 而失败。
describe('RecordsTab — 合并时段重复条目不产生 duplicate key（回归锁 R-D2）', () => {
  it('相邻 turn 写同一路径 + 跨窗口重复外部条目 → 渲染零 key 告警', async () => {
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      const text = args.map((a) => (typeof a === 'string' ? a : '')).join(' ')
      if (text.includes('key')) errors.push(text)
    })
    const records = [
      turn({ turn: 1, internal: [entry('a.ts')] }),
      turn({ turn: 2, internal: [entry('a.ts')] }),
      turn({ turn: 3, external: [{ ...entry('ext.log'), firstSeenAt: 1500 }] }),
      turn({ turn: 4, external: [{ ...entry('ext.log'), firstSeenAt: 2500 }] }),
    ]
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    root.render(
      <RecordsTab records={records} t={t} onOpenDiff={() => {}} initialFilter="internal" />,
    )
    await new Promise((r) => setTimeout(r, 50))
    root.unmount()
    spy.mockRestore()
    // eslint-disable-next-line no-console
    console.log(`[R-D2] duplicate-key errors=${errors.length}`)
    expect(errors.length).toBe(0)
  }, 10_000)
})
