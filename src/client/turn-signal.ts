/**
 * git pill 活动触发所用的 turn 完成信号。
 *
 * 客户端运行时的 ConversationSnapshot 携带 `turnEnds`——快照窗口内
 * 已完成的 turn 编号。一个结束的 agent turn 是最可能
 * 改动工作树的时刻，因此 pill 监视最大的已完成 turn，
 * 在其上升时刷新（尽力而为；轮询仍是
 * 兜底）。保持不依赖 React，以便该逻辑无需
 * 浏览器运行时即可做单元测试。
 */

/**
 * pill 为检测活动而观察的会话快照切片。
 * `turnEnds` 把已完成的 turn 编号映射到它们在快照窗口内
 * 收尾事件的 seq（来源：客户端运行时的 ConversationSnapshot）。
 */
export interface TurnSignalSnapshot {
  readonly turnEnds: ReadonlyMap<number, number>
}

/**
 * 快照窗口内最大的已完成 turn 编号，没有则为 0。
 * 在常规活动下单调（一个结束的 turn 只会加入
 * 更大的键），因此 `next > prev` 是可靠的「一个 agent turn 刚结束」
 * 边沿——即立即刷新的尽力而为触发条件。
 */
export function completedTurnCount(snapshot: TurnSignalSnapshot): number {
  let max = 0
  for (const turn of snapshot.turnEnds.keys()) {
    if (turn > max) max = turn
  }
  return max
}
