/**
 * Git 状态 pill + 弹窗。通过框架标准的 observable 形态消费注入的按会话
 * controller：slot 运行时把 inject 面的 `hooks.git` observable 绑定成
 * `useGit` 选择器 hook（见 dsh-client-web-react 中的 bindInjectHooks），
 * 因此组件用 `useGit()` 读取视图，而无需手工订阅。cold/no-cwd 状态渲染
 * 为空，降级状态渲染为变暗的占位。
 *
 * 布局契约：弹窗是固定定位的卡片，portal 到 document.body 并锚定到包装
 * 元素的 rect——与 host 的 Menu/HoverCard 所用机制完全一致。它从不参与
 * 顶栏布局，因此打开弹窗不会撑开顶栏。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { JSX } from 'react'
import { completedTurnCount, type TurnSignalSnapshot } from './turn-signal.ts'
import type { GitView } from './controller.ts'
import type { GitInjected } from '../contracts/client-platform.ts'
import { GitCenter } from './GitCenter.tsx'
import type { GitKey } from './locales.ts'
import { shouldClosePopup } from './popup-close.ts'
import { useSettings } from './settings/use-settings.ts'
import { renderPill } from './pill-segments.tsx'
import { useTurnRecords } from './use-turn-records.ts'
import { latestWorkTurn, turnEntryCounts } from './work-record-meta.ts'
import { countUnseen, markSeen, readSeenAt } from './records/unread.ts'
import { applyAuthorOverrides, mergeOverrides, OVERRIDES_FILE, parseOverrides, serializeOverrides, setOverride, type AuthorOverrideMap } from './records/overrides.ts'
import type { GitCenterTab } from './GitCenter.tsx'
import { GitPopupBody } from './pill/popup/GitPopupBody.tsx'
import { DegradedPill } from './pill/popup/DegradedPill.tsx'
import * as css from './styles.ts'

// 只注入一次插件的交互样式（幂等，仅浏览器环境）。
css.ensureGlobalCss()

// 为向后兼容而重新导出
export type { GitInjected } from '../contracts/client-platform.ts'

/** slot 运行时从 `hooks.git` 绑定的选择器 hook 形态。 */
export type UseGit = <S = GitView>(
  selector?: (view: GitView) => S,
  equality?: (a: S, b: S) => boolean,
) => S

export type { TurnSignalSnapshot } from './turn-signal.ts'

/** git pill 入口的完整 props（框架 kit + 本插件的 inject + 语言包）。 */
export interface GitPillProps extends GitInjected {
  /** 来自标准 session kit 的会话作用域标识。 */
  readonly sessionId: string
  /** 由 slot 运行时从 `hooks.git` 绑定的选择器 hook。 */
  readonly useGit: UseGit
  /** 标准 session kit 选择器 hook（收窄为 turn 信号）。 */
  readonly useSession: <S>(selector: (snapshot: TurnSignalSnapshot) => S) => S
  /** 绑定命名空间的字典访问器。 */
  readonly t: (key: GitKey) => string
}

// 弹窗几何参数（与 host 的 Menu/HoverCard portal 模式一致）。
const POPUP_WIDTH = 340
const POPUP_MAX_HEIGHT = 420
const POPUP_GAP = 6
const POPUP_GUTTER = 6
const VIEW_GUTTER = 8

/**
 * 顶栏工具入口：一个分支 pill，用于打开 portal 化的详情弹窗
 * 以及 Git 中心管理面板。
 */
export function GitPill({ sessionId, useGit, useSession, refresh, run, query, storageRead, storageWrite, t }: GitPillProps): JSX.Element | null {
  // 选择器 hook 要求传入选择器函数（with-selector 会无条件调用）；
  // 恒等选择即读取整个视图快照。
  const view = useGit((view) => view)
  // 最近稳定视图：刷新进行中时 controller 报告
  // 'loading'；此时渲染上一份内容而不是卸载（此处返回 null
  // 会卸载整个入口，并让同一座位里的兄弟工具在每次轮询时
  // 出现闪烁）。
  // 稳定态 = ready 或 error（cold/no-cwd 渲染 null，记忆与否无视觉差）。
  // 旧实现只记忆 ready——「无 Git 仓库」等 error 会话永远不会 ready，
  // 每次 30s 轮询的 loading 相位 pill 整体卸载再重挂载，可见周期性闪烁；
  // 记忆任意稳定态后，轮询期间的降级 pill 保持挂载、内容不变（零闪烁）。
  const lastStable = useRef<GitView | null>(null)
  if (view.state !== 'loading') lastStable.current = view
  const display: GitView = view.state === 'loading' && lastStable.current !== null ? lastStable.current : view

  // 设置（插件级全局）；Pill 与弹窗展示按此切片。置于 records hook 之前(顺序依赖)。
  const uiSettings = useSettings()

  // Turn 工作记录:按快照刷新键拉取(轮询/手动刷新/操作后自动重拉)。
  // 数据**恒拉取**(复用快照缓存,0 git 命令)——设置开关只控制 pill 徽章与
  // 弹窗分组的显隐,不切断数据源:Git 中心「记录」Tab 是主动入口,恒可用
  // (蓝图意图;关闭开关的意义是"减少 pill 打扰",不是禁用功能)。
  // 拉取失败或未就绪 → records=null → 徽章与弹窗分组静默隐藏(确定降级)。
  const { records, failed: recordsFailed } = useTurnRecords(
    (q) => query(q),
    display.state === 'ready' ? display.snapshot.checkedAt : -1,
  )

  // 尽力而为的活动触发：一个 agent turn 完成是最可能
  // 改动工作树的时刻，因此立即刷新，而不是等待下一轮
  // 轮询。轮询仍作为兜底（外部编辑、
  // 窗口 slot 未命中）。ref 以当前计数为初值，避免挂载时的
  // 首次触发（见下）被重复；切换会话会重新挂载并重置它。
  const turnCount = useSession((s) => completedTurnCount(s))
  const lastTurnRef = useRef(turnCount)
  useEffect(() => {
    if (turnCount <= lastTurnRef.current) return
    lastTurnRef.current = turnCount
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按契约 refresh 在单个会话内保持稳定。
  }, [turnCount])

  const wrapRef = useRef<HTMLSpanElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [centerOpen, setCenterOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  /** 从 pill 变更行点击「打开 Git 中心并定位该文件 diff」的请求。 */
  const [centerRequest, setCenterRequest] = useState<{ path: string; base: 'worktree' | 'staged' } | null>(null)
  /** 从 pill 最近提交点击「打开 Git 中心 → 历史页定位该提交」的请求
   *  (nonce 保证重复点击同一提交也重触发定位,H8 语义)。 */
  const [centerCommitRequest, setCenterCommitRequest] = useState<{ hash: string; nonce: number } | null>(null)
  /** Git 中心初始 Tab：常规打开 = 历史（默认首项）；齿轮打开 = 设置；记录入口 = 记录。 */
  const [centerTab, setCenterTab] = useState<GitCenterTab>('history')
  /** 工作记录已读时刻(未读徽章的增量基准;查看即刷新)。 */
  const [seenAt, setSeenAt] = useState(() => readSeenAt(sessionId))
  /** 人工改判归因(仓库级,overrides.json;一次加载,改动即持久化)。 */
  const [overrides, setOverrides] = useState<AuthorOverrideMap>({})
  /** 内存态 ref 镜像:reclassify 的异步写前合并要读「尚未落盘的最新意图」。 */
  const overridesRef = useRef(overrides)
  overridesRef.current = overrides
  const overridesLoaded = useRef(false)
  useEffect(() => {
    if (overridesLoaded.current || display.state !== 'ready') return
    overridesLoaded.current = true
    void storageRead(OVERRIDES_FILE).then((raw) => setOverrides(parseOverrides(raw)))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 首个就绪快照后加载一次
  }, [display.state])

  /** 改判一条归因:**写前合并**——磁盘(他实例的并发改判)∪ 本实例内存
 * (尚未落盘的连续快速改判)后再写,盲写会静默抹掉他人状态(P2-5);
 * 副作用独立于 setState updater(StrictMode 安全)。失败静默,内存态仍生效。 */
  const reclassify = (path: string, to: 'internal' | 'sibling' | 'external'): void => {
    const root = display.state === 'ready' ? display.snapshot.root : ''
    void (async () => {
      const raw = await storageRead(OVERRIDES_FILE).catch(() => null)
      const next = setOverride(mergeOverrides(overridesRef.current, parseOverrides(raw)), root, path, to)
      setOverrides(next)
      await storageWrite(OVERRIDES_FILE, serializeOverrides(next)).catch(() => {})
    })()
  }

  /** 展示层记录 = host 记录 ∪ 人工改判(弹窗/记录页/未读计数统一走此视图)。 */
  const workspaceRoot = display.state === 'ready' ? display.snapshot.root : ''
  const viewRecords = records === null ? null : applyAuthorOverrides(records, workspaceRoot, overrides)

  /** 查看即已读:弹窗打开(且其工作记录区块在场)或 Git 中心停驻记录页时
   * 标记,未读徽章清零。
   * BUG-R5 修复:已读基准不仅随「开始查看」的边沿刷新,也随**查看期间的记录
   * 流入**刷新——记录数据经 checkedAt 刷新键持续到达(30s 轮询 + turn 完成
   * 即刷),旧边沿实现下用户正看着新条目出现,「new N」却在上涨,关闭后
   * 点开全是已看内容,未读信号失信。
   * v5 分离守卫:弹窗工作记录区块被关闭时弹窗内无记录可看——打开弹窗
   * 不得清未读(用户没看到却清零 = 未读信号失信)。 */
  const markWorkSeen = (): void => setSeenAt(markSeen(sessionId))
  const viewingRecords = (open && uiSettings.popup.workRecord) || (centerOpen && centerTab === 'records')
  useEffect(() => {
    if (viewingRecords) markWorkSeen()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 查看态边沿 + 查看期间每批记录到达各标记一次
  }, [viewingRecords, viewRecords])

  /** 打开 Git 中心并定位到「记录」Tab（弹窗工作记录「全部 turn 记录」入口）。 */
  const openRecordsInCenter = (): void => {
    setCenterTab('records')
    setOpen(false)
    setPos(null)
    setCenterOpen(true)
  }

  /** 打开 Git 中心并直接定位到该文件的对照视图（关 popup、切 changes 标签、查询 diff）。 */
  const openDiffInCenter = (path: string, base: 'worktree' | 'staged'): void => {
    setCenterTab('changes')
    setCenterRequest({ path, base })
    setOpen(false)
    setPos(null)
    setCenterOpen(true)
  }

  /** 打开 Git 中心并定位该提交（最近提交行点击 → 历史页哈希直达选中）。 */
  const openCommitInCenter = (hash: string): void => {
    setCenterTab('history')
    setCenterCommitRequest({ hash, nonce: Date.now() })
    setOpen(false)
    setPos(null)
    setCenterOpen(true)
  }

  /** 打开 Git 中心（默认历史页——浏览是只读高频入口）。 */
  const openCenter = (): void => {
    setCenterTab('history')
    setOpen(false)
    setPos(null)
    setCenterOpen(true)
  }

  /** 打开 Git 中心并定位设置页（弹窗齿轮入口）。 */
  const openSettingsInCenter = (): void => {
    setCenterTab('settings')
    setOpen(false)
    setPos(null)
    setCenterOpen(true)
  }

  useEffect(() => {
    // 仅首次挂载：触发一次 controller（单飞；cold 的
    // controller 会加载，no-cwd 的会重试）。inject 面在
    // 会话内稳定，因此重新渲染时不得再次触发 controller
    // ——首个快照之后由轮询接管。
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅挂载时触发；按契约 refresh 在单个会话内保持稳定。
  }, [])

  // 将弹窗锚定到包装元素的 rect；打开期间在滚动/缩放时重新定位。
  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const wrapper = wrapRef.current
    if (wrapper === null) return
    const place = (): void => {
      const r = wrapper.getBoundingClientRect()
      const left = Math.max(VIEW_GUTTER, Math.min(r.right - POPUP_WIDTH, window.innerWidth - POPUP_WIDTH - VIEW_GUTTER))
      const below = r.bottom + POPUP_GAP
      const top = (below + POPUP_MAX_HEIGHT > window.innerHeight - VIEW_GUTTER)
        ? Math.max(VIEW_GUTTER, r.top - POPUP_MAX_HEIGHT - POPUP_GUTTER)
        : below
      setPos({ top, left })
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open])

  // 对向上打开的弹窗，按其实际测量高度进行校正。
  useLayoutEffect(() => {
    if (!open || pos === null) return
    const h = popRef.current?.offsetHeight ?? POPUP_MAX_HEIGHT
    if (pos.top + h > window.innerHeight - VIEW_GUTTER) {
      setPos({ left: pos.left, top: Math.max(VIEW_GUTTER, window.innerHeight - h - VIEW_GUTTER) })
    }
  }, [open, pos])

  // 点击外部或按 Escape 关闭（弹窗已 portal 到 body，包装元素的
  // ref 覆盖不到它——因此还要显式检查卡片 ref）。
  useEffect(() => {
    if (!open) return
    const close = (): void => { setOpen(false); setPos(null) }
    const onDown = (e: MouseEvent): void => {
      if (shouldClosePopup(e.target, wrapRef.current, popRef.current)) close()
    }
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') close() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (display.state === 'cold' || display.state === 'no-cwd') return null
  if (display.state === 'loading') {
    // 仅首次加载：尚无内容可显示。
    return null
  }
  if (display.state === 'error') {
    if (display.error.code === 'not-a-git-repo') {
      return <DegradedPill label={t('pill.noRepo')} t={t} />
    }
    return (
      <DegradedPill
        label={t('pill.unavailable')}
        title={display.error.code === 'git-unavailable' ? display.error.detail : display.error.code}
        t={t}
      />
    )
  }

  const render = renderPill(display, uiSettings.pill, t)

  const workWindow = latestWorkTurn(viewRecords)
  const { internal: internalCount, sibling: siblingCount, external: externalCount } = turnEntryCounts(workWindow)
  const unseenCount = uiSettings.pill.workRecord ? countUnseen(viewRecords, seenAt) : 0
  const showWorkBadge = uiSettings.pill.workRecord
    && (internalCount > 0 || siblingCount > 0 || externalCount > 0 || unseenCount > 0)
  const workBadgeTitle = () => {
    const lines: string[] = []
    if (unseenCount > 0) lines.push(t('work.unreadBadge').replace('{n}', String(unseenCount)))
    lines.push(t('work.badge').replace('{internal}', String(internalCount)).replace('{external}', String(externalCount)))
    if (workWindow !== undefined) {
      if (workWindow.internal.length > 0) lines.push(`${t('work.group.turnInternal')}: ${workWindow.internal.map((e) => e.path).join(', ')}`)
      if (workWindow.sibling.length > 0) lines.push(`${t('work.group.sibling')}: ${workWindow.sibling.map((e) => e.path).join(', ')}`)
      if (workWindow.external.length > 0) lines.push(`${t('work.group.external')}: ${workWindow.external.map((e) => e.path).join(', ')}`)
    }
    return lines.join('\n')
  }

  return (
    <span ref={wrapRef} style={{ display: 'inline-flex' }}>
      <button
        type="button"
        className="dsh-git-ui__pill"
        style={css.pill}
        onClick={() => setOpen(!open)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${display.snapshot.root}\n${render.summary}${showWorkBadge ? `\n${workBadgeTitle()}` : ''}`}
      >
        {render.nodes}
        {showWorkBadge && (
          <span style={css.workBadges}>
            {unseenCount > 0 && (
              <span style={css.workBadgeUnread} title={t('work.unreadBadge').replace('{n}', String(unseenCount))}>
                {t('work.unreadShort').replace('{n}', String(unseenCount))}
              </span>
            )}
            {unseenCount === 0 && internalCount > 0 && (
              <span style={css.workBadgeInternal} title={t('work.group.turnInternal')}>
                <span style={css.workBadgeDotInternal} aria-hidden="true" />
                {t('work.badgeInternalShort').replace('{n}', String(internalCount))}
              </span>
            )}
            {unseenCount === 0 && siblingCount > 0 && (
              <span style={css.workBadgeSibling} title={t('work.group.sibling')}>
                <span style={css.workBadgeDotSibling} aria-hidden="true" />
                {t('work.badgeSiblingShort').replace('{n}', String(siblingCount))}
              </span>
            )}
            {unseenCount === 0 && externalCount > 0 && (
              <span style={css.workBadgeExternal} title={t('work.group.external')}>
                <span style={css.workBadgeDotExternal} aria-hidden="true" />
                {t('work.badgeExternalShort').replace('{n}', String(externalCount))}
              </span>
            )}
          </span>
        )}
      </button>
      {open && pos !== null && createPortal(
        <div
          ref={popRef}
          className="dsh-git-ui__pop"
          style={{ ...css.popup, top: pos.top, left: pos.left }}
          role="dialog"
          aria-label={t('popup.title')}
        >
          <GitPopupBody
            view={display}
            settings={uiSettings}
            refresh={refresh}
            openCenter={openCenter}
            openRecords={openRecordsInCenter}
            openSettings={openSettingsInCenter}
            onOpenDiff={openDiffInCenter}
            onOpenCommit={openCommitInCenter}
            run={run}
            query={query}
            records={viewRecords}
            onReclassify={reclassify}
            t={t}
          />
        </div>,
        document.body,
      )}
      <GitCenter
        open={centerOpen}
        onClose={() => setCenterOpen(false)}
        initialTab={centerTab}
        snapshot={display.snapshot}
        run={run}
        query={query}
        t={t}
        openRequest={centerRequest}
        commitRequest={centerCommitRequest}
        records={viewRecords}
        recordsFailed={recordsFailed}
        onReclassify={reclassify}
      />
    </span>
  )
}
