/**
 * dsh 会话事件日志 → 业务切片的适配面。
 *
 * 本文件是 **唯一** 知道「dsh Session/事件真实形状」的地方的一部分:
 * `sliceEvents(session)` 把 `Session.snapshotEvents()`(全量不可变快照)映射为
 * `TurnEventSlice[]`(turns.ts 的输入)。业务层按 seq 增量消费,
 * 重扫同一 seq 区间是幂等的。
 *
 * ## 为什么用 `snapshotEvents()`(而它已被官方标记 @deprecated)
 *
 * dsh 0.1.2-alpha.4 起 `Session.events` 属性被移除,同步读只剩
 * `snapshotEvents(fromSeq?, toSeqExclusive?)` / `eventAt(seq)`(见 dsh 源码
 * packages/core/session/src/index.ts:753,759)。这些 API 的注释写着
 * 「现有逻辑暂可保留未迁移，但禁止新增调用」，
 * 推荐的替代是 projection 的 wire 视图。
 *
 * 但我们**必须**读完整原始日志,不能走 wire 视图:projection 只承载
 * 消息事件(system/user/assistant/tool-result),会丢掉 `tool/call` ——
 * 而本插件的全部价值(写路径提取)就建立在这类事件上。同步、无 I/O、
 * 能在一次查询里拿到全量日志的,只有 `snapshotEvents()`。因此这里保留
 * 迁移期调用,并把它收敛在本文件一个函数里(未来若上游提供 projection 外的
 * 原始日志读,只改这一处)。
 *
 * 防御:宿主更旧/更怪时 `snapshotEvents` 可能不存在或不接受调用 ——
 * **方法不存在**时返回空数组(旧宿主/嵌入桩的跨版本降级),但**调用抛错**
 * 时向上抛(读失败 ≠ 空日志,见 `readEvents` 的分层说明)。
 */

import type { TurnEventSlice } from '../../host/turns.ts'

/**
 * 只承载「读事件日志所需成员」的最小切片:树遍历(`subagentSubtreeIds`)与
 * cwd 折叠只需要 header + snapshotEvents,不需要 `seq`。这样 `sessions.list()`
 * 的元素(0.2.2-rc.5 返回 `Session[]` 本体)可直接传入折事件。
 */
export interface SessionLogSource {
  /** 扁平会话头(0.2.2-rc.5 没有 `meta` 层)。 */
  readonly header?: { readonly cwd?: string }
  /** 全量/区间事件同步快照。可选:旧宿主降级为空日志(见 readEvents)。 */
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly SessionEventLike[]
}

/** dsh Session 的结构化切片(仅本适配器消费的成员)。 */
export interface SessionLike extends SessionLogSource {
  readonly seq: number
}

/** dsh SessionEvent 的结构化切片(只声明折叠关心的字段)。 */
export interface SessionEventLike {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Record<string, unknown>
}

/**
 * 读完整原始日志。分层降级(两类失败语义完全不同,不能合并成 `[]`):
 *
 *   1. **方法不存在** → `[]`。旧宿主/嵌入桩没有同步读,这是跨版本兼容的
 *      正常降级(events 空 → 无 turn、无叙事),不是错误。
 *   2. **调用抛错** → **rethrow**。日志损坏/权限/内部异常是真实读失败,
 *      吞成 `[]` 会把它伪装成「这一轮没有任何改动」——用户看到静默空记录,
 *      却没有任何错误信号(最坏的一种观测错误)。
 *
 * 调用方分层(谁负责兜住这个抛出):
 *   - **当前会话**(host/index.ts 的 `sessionEvents`)不兜:`runTurnRecords`
 *     既有的 catch 会把异常归一成 `git-error`(可见错误优于静默空),本轮
 *     查询明确失败而不是返回空记录;
 *   - **外部会话**(subagent/sibling 适配器遍历子会话/兄弟会话)逐个 try/catch
 *     并跳过该会话:一个坏兄弟会话不允许把当前会话的记录查询打崩——它是
 *     归因补充源,不是本次查询的主体。
 */
function readEvents(session: SessionLogSource): readonly SessionEventLike[] {
  if (typeof session.snapshotEvents !== 'function') return []
  return session.snapshotEvents()
}

/** 把 dsh 会话事件映射为业务切片(超集字段剥除;未知类型不产出)。
 * 读失败会向上抛(见 `readEvents` 的分层说明)。 */
export function sliceEvents(session: SessionLike | undefined): readonly TurnEventSlice[] {
  if (session === undefined) return []
  const slices: TurnEventSlice[] = []
  for (const event of readEvents(session)) {
    const slice = sliceEvent(event)
    if (slice !== null) slices.push(slice)
  }
  return slices
}

function sliceEvent(event: SessionEventLike): TurnEventSlice | null {
  const { type, seq, time, data } = event
  switch (type) {
    case 'turn/start': {
      const turn = numberField(data, 'turn')
      if (turn === null) return null
      return { type, seq, time, data: { turn } }
    }
    case 'turn/end': {
      const turn = numberField(data, 'turn')
      if (turn === null) return null
      return { type, seq, time, data: { turn } }
    }
    case 'tool/call': {
      const turn = numberField(data, 'turn')
      const name = stringField(data, 'name')
      const argumentsJson = stringField(data, 'arguments')
      const callId = stringField(data, 'callId')
      if (turn === null || name === null || argumentsJson === null || callId === null) return null
      return { type, seq, time, data: { turn, callId, name, arguments: argumentsJson } }
    }
    case 'tool/result': {
      const turn = numberField(data, 'turn')
      if (turn === null) return null
      // callId 位于 message.toolCallId(见 dsh-llm ToolResultMessage),
      // 事件级无该字段;meta 为工具私有载荷。
      const message = data.message
      const callId = typeof message === 'object' && message !== null
        ? stringField(message as Record<string, unknown>, 'toolCallId')
        : null
      const meta = data.meta
      return { type, seq, time, data: { turn, ...(callId !== null ? { callId } : {}), ...(meta !== undefined ? { meta } : {}) } }
    }
    case 'session/end-seed': {
      // 0.2.2-rc.5 的 `session/end-seed` 有两种语义(packages/core/session/src/
      // types.ts:435 附近):
      //   - `{ inherited: true }` = fork/派生继承前缀的**切点**(seed 边界);
      //   - 不带 tag = restore/resume 收尾的**生命周期**边界,**不是**切点。
      // 这里透传 tag,让适配器能区分;抹成 {} 会让下游把生命周期边界当 seed
      // 切点,把子会话自己的前期工作误判为父历史而丢弃。
      return { type, seq, time, data: data.inherited === true ? { inherited: true } : {} }
    }
    case 'user/message': {
      // 叙事源:dsh UserMessage.content 为 ContentBlock[],首个 text 块即
      // 用户指令文本(图片/工具结果块跳过)。压缩(compaction)会折叠旧
      // surface 事件——叙事由 turns.ts 折叠时捕获并随 narr 文件持久化,
      // 不依赖事件长期在场。
      //
      // 只认真正的人类输入:`user/message` 是 user-role 消息,宿主还会用它
      // 合成注入上下文 —— cwd 变更通知(kind:'working-directory')、compaction
      // checkpoint(kind:'compact-checkpoint')、agent-instructions、
      // session-reference、model-selection、空重试(kind:'retry')等
      // (packages/llm/llm/src/message.ts:110-115 + packages/api/session-
      // controller/src/types.ts:390-400)。真实人类输入是 source.kind === 'user'
      // (浏览器提交的 'user-rpc' 变体同样是 kind:'user')。不筛的话这些合成
      // 文本会被当成任务标题写进叙事,污染用户看到的记录名。
      //
      // 防御:source 必然存在(rc.5 的 MessageBase.source 是必填字段),缺失
      // 只可能是来源不明的导入/历史事件;此时按**非人类**处理 —— 宁可漏记
      // 一条叙事,也不要把来历不明的文本当成用户意图。
      if (!isHumanUserSource(data.source)) return null
      const text = firstTextBlock(data.content)
      if (text === null) return null
      return { type, seq, time, data: { text } }
    }
    default:
      // `working-directory/change` 等事件不进入 turn 折叠(与 turn 无关),
      // 由 `currentWorkingDirectory()` 单独消费 —— 见该函数。
      return null
  }
}

/** 是否真实人类输入(source 为对象且 kind === 'user')。 */
function isHumanUserSource(source: unknown): boolean {
  if (typeof source !== 'object' || source === null) return false
  return (source as Record<string, unknown>).kind === 'user'
}

/** 从 UserMessage.content 提取首个 text 块的整理文本;无 → null。 */
function firstTextBlock(content: unknown): string | null {
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (typeof block === 'object' && block !== null) {
      const record = block as Record<string, unknown>
      if (record.type === 'text' && typeof record.text === 'string') {
        const normalized = record.text.replace(/\s+/g, ' ').trim()
        if (normalized !== '') return normalized
      }
    }
  }
  return null
}

/**
 * 会话**当前**工作目录(最后一条 `working-directory/change` 的 cwd;
 * 无该事件 → 回落 `header.cwd`);会话不存在 → undefined。
 *
 * 为什么不直接用宿主 `workingDirectory` 服务:它的 `get(session)` 在 projection 态为
 * null 时回落服务的 `defaultDirectory`(部署配置或 `process.cwd()`,
 * packages/session/working-directory/src/index.ts:141-144)。那会把「live 但
 * 没有 cwd」的会话伪装成宿主进程目录,让插件对错误的仓库跑 git。这里自己折
 * 事件,语义与官方 projection 一致(`init = header.cwd ?? null`, `apply` 吃
 * `working-directory/change`,同文件 105-106 行)且没有 defaultDirectory 陷阱。
 *
 * 读日志抛错时的策略与 `sliceEvents` **不同**,这是刻意的:
 * cwd 是**尽力而为的输入**,不是被上报的功能本身。若这里也 rethrow,异常会从
 * `liveCwd` 冒到 `snapshotForSession`,把「事件读失败」升级成整条 snapshot/run
 * 端点失败——而 Git 状态本身（真正用户要看的东西）根本不依赖事件日志。因此
 * 这里退化为 `header.cwd`（原始项目目录）并把失败留在上层可见的 Turn 记录
 * 路径上（`sliceEvents` 仍 rethrow → `git-error`）。
 */
export function currentWorkingDirectory(session: SessionLogSource | undefined): string | undefined {
  if (session === undefined) return undefined
  let cwd: string | undefined
  try {
    for (const event of readEvents(session)) {
      if (event.type !== 'working-directory/change') continue
      const value = stringField(event.data, 'cwd')
      if (value !== null && value !== '') cwd = value
    }
  } catch {
    // 读失败：cwd 退化为原始目录（不跟随 cd），不影响 Git 状态查询。
    return session.header?.cwd
  }
  return cwd ?? session.header?.cwd
}

/** 会话树条目:`sessions.list()` 的元素(0.2.2-rc.5 返回 `Session` 本体,
 * 因此 header 之外还具备 snapshotEvents,可直接折事件)。 */
export interface SessionTreeEntry {
  readonly id: string
  readonly header?: {
    readonly cwd?: string
    /** 直接创建者(subagent 场景;普通 fork 的类似字段不是分类依据)。 */
    readonly parentSession?: string
    /** 分类依据:只有 `'subagent'` 才是子代理会话。 */
    readonly origin?: string
  }
}

/**
 * 子代理**子树闭包**:从 `rootId` 出发,沿扁平 `header.parentSession` 反复
 * 扫描 `sessions.list()`,直到集合不再增长;返回含 `rootId` 自身的 id 集合。
 *
 * 为什么两条路径必须共用本函数(`subagent-adapter` 的子树归并 与
 * `sibling-adapter` 的子树排除):**子树归并与子树排除必须同源**。两处各写
 * 一份闭包时,只要语义漂移(例如一边按 origin 过滤、另一边不过滤),就会出现
 * 既不计 internal 也不计 sibling 的灰区——落进「外部(人工)」,这是三分
 * 语义里最错的一桶(M4 的根因)。
 *
 * 分类依据是 `origin === 'subagent'`,不是 `parentSession` 单独存在:
 * rc.5 的 `SessionHeader.parentSession` 文档明确「仅存在该字段并不足以
 * 将一个 Session 归类为 subagent；这个区分要用 `origin`」
 * (packages/core/session/src/types.ts:107-112),历史普通 fork 可能保留它。
 */
export function subagentSubtreeIds(
  rootId: string,
  entries: readonly SessionTreeEntry[],
): Set<string> {
  const members = new Set<string>([rootId])
  let grew = true
  while (grew) {
    grew = false
    for (const entry of entries) {
      if (members.has(entry.id)) continue
      if (entry.header?.origin !== 'subagent') continue
      const parent = entry.header.parentSession
      if (typeof parent === 'string' && members.has(parent)) {
        members.add(entry.id)
        grew = true
      }
    }
  }
  return members
}

/**
 * seed 切点 = 最后一个**带 tag** 的 `session/end-seed` 的 seq + 1;
 * 找不到 tagged 边界 → 0(整条日志都算该会话自己的工作)。
 *
 * 只用 tagged 标记:untagged 的是 restore/resume 生命周期边界,把它当切点
 * 会把恢复前尚未快照的工作当成「他人的 seed」丢掉。
 */
export function seedCutSeq(events: readonly TurnEventSlice[]): number {
  let cut = 0
  for (const event of events) {
    if (event.type === 'session/end-seed' && event.data.inherited === true) cut = event.seq + 1
  }
  return cut
}

function numberField(data: Record<string, unknown>, key: string): number | null {
  const value = data[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringField(data: Record<string, unknown>, key: string): string | null {
  const value = data[key]
  return typeof value === 'string' ? value : null
}
