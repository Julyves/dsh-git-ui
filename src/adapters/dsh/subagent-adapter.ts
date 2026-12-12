/**
 * subagent 子会话写路径适配:枚举子会话 + 折叠子日志 → 归入父 turn。
 *
 * dsh 事实(源码验证):子会话与父会话同库;子会话的 `SessionHeader` 是
 * **扁平**的 —— `origin: 'subagent'` + `parentSession: 父 id`
 * (packages/core/session/src/types.ts:95-136,没有 `meta` 包装层)。
 * 子日志以父日志为 seed。子会话自己的工作 = 最后一个**带 tag** 的
 * `session/end-seed`(`{ inherited: true }`)之后的事件 —— seed 部分是
 * 父会话自己的历史,父侧已折叠,子侧必须跳过(否则双重计数);
 * 不带 tag 的 end-seed 是 restore/resume 生命周期边界,不能当切点
 * (否则恢复前的工作会被当成父历史丢掉)。
 *
 * 归因:子会话的 tool/call 落在父某 turn 窗口 [startAt, endAt/∞] 内 →
 * 子写路径并入该父 turn 的 internal(父会话 agent 的委托工作)。孙代同理:
 * 整棵子树的工作都是父会话 agent 的委托工作。
 *
 * 降级:冷子会话(live 之外)→ 跳过,文档化限制;`sessions` 服务缺失 →
 * 仅父会话 internal。
 */

import type { TurnEventSlice } from '../../host/turns.ts'
import type { ToolPresenter, WritePathDetail } from '../../host/write-paths.ts'
import { extractWritePathDetails } from '../../host/write-paths.ts'
import { seedCutSeq, sliceEvents, subagentSubtreeIds, type SessionLike, type SessionLogSource } from './session-log.ts'
import type { SessionHeaderLike } from './service-contracts.ts'

/** dsh sessions 服务切片(与本插件 host 注入的 'sessions' 一致)。 */
export interface SessionsLike {
  get(id: string): SessionLike | undefined
  /**
   * 0.2.2-rc.5 事实:`list()` 返回 `Session[]` **本体**(不是 `{id, header}`
   * 包装),因此元素自身具备 `snapshotEvents`,可直接折 cwd 事件 —— 兄弟侧
   * 的 cwd 判定必须与自身侧同口径(M2),不能只看 `header.cwd`。
   */
  list(): readonly (SessionLogSource & { readonly id: string; readonly header?: SessionHeaderLike })[]
}

/**
 * 收集父会话**整棵子代理子树(含孙代)**的写路径,按父 turn 归并。
 * 返回 Map<父 turn 号, 写路径明细(含归因置信度)>。
 *
 * 子树筛选与 sibling-adapter 的子树排除共用 `subagentSubtreeIds`(同源):
 * 只有两边闭包语义一致,才不会出现「既不计 internal 也不计 sibling」的
 * 灰区(M4)。分类依据是 `origin === 'subagent'`,不是 `parentSession` 单独
 * 存在(见 `subagentSubtreeIds` 注释)。
 *
 * 归并规则:tool/call 落在某父 turn 窗口 [startAt, endAt/∞] 内 → 归该
 * turn;**窗口外的晚到结算**(异步子代理在父 turn 结束后才产出写入)→
 * 归「时间上最近的前序 turn」——委托工作的结算延迟不改其归属,P2-4:
 * 旧实现整条丢弃,该写入落入观测时间线被误标「外部(人工)」,反向污染
 * 三分语义。早于一切 turn 的孤儿调用照旧丢弃。
 */
export function collectSubagentWrites(
  parentSessionId: string,
  parentTurns: readonly { readonly turn: number; readonly startAt: number; readonly endAt: number | null }[],
  sessions: SessionsLike | undefined,
  repoRoot: string,
  presenter: ToolPresenter | undefined,
): ReadonlyMap<number, readonly WritePathDetail[]> {
  const byParentTurn = new Map<number, WritePathDetail[]>()
  if (sessions === undefined) return byParentTurn
  const subtree = subagentSubtreeIds(parentSessionId, sessions.list() ?? [])
  for (const childId of subtree) {
    if (childId === parentSessionId) continue // 起点是父会话本身,不是子代理
    const session = sessions.get(childId)
    if (session === undefined) continue // 冷子会话:跳过(文档化限制)
    let events: readonly TurnEventSlice[]
    try {
      events = sliceEvents(session)
    } catch {
      // 外部会话读失败:跳过该子会话、继续其余归因(见 session-log.ts 的
      // 分层说明)。一个坏子会话不能让当前会话的记录查询失败。
      continue
    }
    // 最后一个 tagged `session/end-seed` 之后才是该子会话自己的工作。
    const fromSeq = seedCutSeq(events)
    for (const event of events) {
      if (event.type !== 'tool/call' || event.seq < fromSeq) continue
      const details = extractWritePathDetails(event.data.name, event.data.arguments, repoRoot, presenter)
      if (details.length === 0) continue
      const parentTurn = parentTurns.find((turn) => {
        const end = turn.endAt ?? Number.POSITIVE_INFINITY
        return event.time >= turn.startAt && event.time <= end
      }) ?? latestTurnBefore(parentTurns, event.time)
      if (parentTurn === undefined) continue
      const bucket = byParentTurn.get(parentTurn.turn) ?? []
      bucket.push(...details)
      byParentTurn.set(parentTurn.turn, bucket)
    }
  }
  return byParentTurn
}

/** 时间上最近的前序 turn(startAt <= time 的最后一个;turns 升序)。
 * running turn 窗口为 [start, ∞),find 已覆盖——落到这里的一定晚于
 * 某个已结束 turn 的 endAt(晚到结算的归属回填)。 */
function latestTurnBefore(
  turns: readonly { readonly turn: number; readonly startAt: number }[],
  time: number,
): { readonly turn: number; readonly startAt: number } | undefined {
  let match: { readonly turn: number; readonly startAt: number } | undefined
  for (const turn of turns) {
    if (turn.startAt <= time) match = turn
    else break
  }
  return match
}