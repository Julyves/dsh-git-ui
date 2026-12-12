import { describe, expect, it } from 'vitest'
import { completedTurnCount, type TurnSignalSnapshot } from '../../src/client/turn-signal.ts'

function signal(turns: readonly number[]): TurnSignalSnapshot {
  return { turnEnds: new Map(turns.map((turn, index) => [turn, index])) }
}

describe('completedTurnCount', () => {
  it('returns 0 for an empty window', () => {
    expect(completedTurnCount(signal([]))).toBe(0)
  })

  it('returns the single completed turn', () => {
    expect(completedTurnCount(signal([3]))).toBe(3)
  })

  it('returns the highest completed turn regardless of insertion order', () => {
    expect(completedTurnCount(signal([5, 9, 3, 7]))).toBe(9)
  })

  it('does not drop when older turns leave the window (only the max matters)', () => {
    // 窗口滑动:turn 4 完成的同时 turn 1 被移出。
    const before = completedTurnCount(signal([1, 2, 3]))
    const after = completedTurnCount(signal([2, 3, 4]))
    expect(after).toBeGreaterThan(before)
  })

  it('stays flat when the window loses a turn without a new completion', () => {
    // 仅移出:max key 不变——不产生误触发。
    const before = completedTurnCount(signal([1, 2, 3, 4]))
    const after = completedTurnCount(signal([2, 3, 4]))
    expect(after).toBe(before)
  })
})
