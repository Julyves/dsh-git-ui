/**
 * 兄弟会话写路径适配(sibling-adapter)单元测试。
 * 覆盖:同 cwd 枚举、自身 subagent 子树排除、cwd 不匹配跳过、
 * 冷会话跳过、seed 边界(他人历史不计)、仓库外丢弃。
 */
import { describe, expect, it } from 'vitest'
import { collectSiblingWrites } from '../src/adapters/dsh/sibling-adapter.ts'
import type { SessionsLike } from '../src/adapters/dsh/subagent-adapter.ts'
import type { SessionLike } from '../src/adapters/dsh/session-log.ts'

/** 事件工厂:tagged `session/end-seed` 之前是父历史,之后是该会话自己的工作。 */
function sessionWith(turn: number, calls: Array<[seq: number, name: string, args: string]>, opts: { seedSeq?: number } = {}): SessionLike {
  const seed = opts.seedSeq ?? 1
  const events = [
    { type: 'session/end-seed', seq: seed, time: 1, data: { inherited: true as const } },
    { type: 'turn/start', seq: seed + 1, time: 10, data: { turn } },
    ...calls.map(([seq, name, arguments_], index) => ({
      type: 'tool/call', seq, time: 20 + index, data: { turn, callId: `c${index}`, name, arguments: arguments_ },
    })),
  ]
  return { seq: seed + 2 + calls.length, snapshotEvents: () => events }
}

/** 0.2.2-rc.5 的 session 头是扁平的(origin/parentSession 直接挂在 header 上)。 */
function sessionsOf(
  entries: Array<{ id: string; cwd?: string; origin?: 'subagent'; parentSession?: string }>,
  live: Record<string, SessionLike>,
): SessionsLike {
  return {
    get: (id) => live[id],
    list: () => entries.map((entry) => ({
      id: entry.id,
      header: {
        ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
        ...(entry.origin === undefined ? {} : { origin: entry.origin }),
        ...(entry.parentSession === undefined ? {} : { parentSession: entry.parentSession }),
      },
    })),
  }
}

const ROOT = '/repo'

describe('collectSiblingWrites', () => {
  it('collects same-cwd sibling session writes (post-seed work only)', async () => {
    const sessions = sessionsOf(
      [
        { id: 'self', cwd: ROOT },
        { id: 'sib', cwd: ROOT },
      ],
      {
        sib: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'sib.ts' })]]),
      },
    )
    const writes = await collectSiblingWrites('self', sessions, ROOT, undefined)
    expect([...writes]).toEqual(['sib.ts'])
  })

  it('excludes own subagent subtree (their writes are internal, not sibling)', async () => {
    const sessions = sessionsOf(
      [
        { id: 'self', cwd: ROOT },
        { id: 'sub', cwd: ROOT, origin: 'subagent', parentSession: 'self' },
        { id: 'grandsub', cwd: ROOT, origin: 'subagent', parentSession: 'sub' },
        { id: 'sib', cwd: ROOT },
      ],
      {
        sub: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'sub.txt' })]]),
        grandsub: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'grand.txt' })]]),
        sib: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'sib.ts' })]]),
      },
    )
    const writes = await collectSiblingWrites('self', sessions, ROOT, undefined)
    expect([...writes]).toEqual(['sib.ts'])
  })

  it('skips sessions with a different or missing cwd (conservative)', async () => {
    const sessions = sessionsOf(
      [
        { id: 'self', cwd: ROOT },
        { id: 'elsewhere', cwd: '/other/repo' },
        { id: 'nocwd' },
      ],
      {
        elsewhere: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'x.ts' })]]),
        nocwd: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'y.ts' })]]),
      },
    )
    expect((await collectSiblingWrites('self', sessions, ROOT, undefined)).size).toBe(0)
  })

  it('skips cold sessions and undefined sessions service', async () => {
    const cold = sessionsOf([{ id: 'self', cwd: ROOT }, { id: 'sib', cwd: ROOT }], {})
    expect((await collectSiblingWrites('self', cold, ROOT, undefined)).size).toBe(0)
    expect((await collectSiblingWrites('self', undefined, ROOT, undefined)).size).toBe(0)
  })

  it('drops out-of-repo and normalized-escaping paths', async () => {
    const sessions = sessionsOf(
      [
        { id: 'self', cwd: ROOT },
        { id: 'sib', cwd: ROOT },
      ],
      {
        sib: sessionWith(1, [
          [5, 'write', JSON.stringify({ file_path: '/elsewhere/x.ts' })],
          [6, 'write', JSON.stringify({ file_path: '../escape.ts' })],
          [7, 'write', JSON.stringify({ file_path: 'ok.ts' })],
        ]),
      },
    )
    const writes = await collectSiblingWrites('self', sessions, ROOT, undefined)
    expect([...writes]).toEqual(['ok.ts'])
  })
})

describe('collectSiblingWrites — cwd 匹配(P3-6:realpath 归一 + 子目录)', () => {
  it('matches a sibling whose cwd is a symlinked form of the workspace root', async () => {
    const sessions = sessionsOf(
      [
        { id: 'self', cwd: '/real/repo' },
        { id: 'sib', cwd: '/linked/repo' }, // 启动于符号链接路径
      ],
      {
        sib: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'sib.ts' })]]),
      },
    )
    const writes = await collectSiblingWrites('self', sessions, '/real/repo', undefined, {
      realpath: async (path) => (path === '/linked/repo' ? '/real/repo' : path),
    })
    expect([...writes]).toEqual(['sib.ts'])
  })

  it('includes a sibling whose cwd is a subdirectory of the workspace root', async () => {
    const sessions = sessionsOf(
      [
        { id: 'self', cwd: '/repo' },
        { id: 'subdir', cwd: '/repo/packages/app' },
      ],
      {
        subdir: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'pkg.ts' })]]),
      },
    )
    const writes = await collectSiblingWrites('self', sessions, '/repo', undefined)
    expect([...writes]).toEqual(['pkg.ts'])
  })

  it('realpath failure degrades to exact-match (conservative, old behavior)', async () => {
    const sessions = sessionsOf(
      [
        { id: 'self', cwd: '/real/repo' },
        { id: 'sib', cwd: '/linked/repo' },
      ],
      {
        sib: sessionWith(1, [[5, 'write', JSON.stringify({ file_path: 'sib.ts' })]]),
      },
    )
    const writes = await collectSiblingWrites('self', sessions, '/real/repo', undefined, {
      realpath: async () => { throw new Error('ENOENT') },
    })
    expect(writes.size).toBe(0)
  })
})

/**
 * 一个「既在 sessions.list() 里、又能被 sessions.get() 取到」的会话条目:
 * 0.2.2-rc.5 的 `list()` 返回 `Session` 本体,因此条目自身带 snapshotEvents。
 */
function liveEntry(id: string, cwd: string, calls: Array<[seq: number, name: string, args: string]>, changes: Array<[seq: number, cwd: string]> = []): SessionLike & { id: string } {
  const events = [
    ...changes.map(([seq, to]) => ({ type: 'working-directory/change', seq, time: 5, data: { cwd: to } })),
    { type: 'session/end-seed', seq: 100, time: 10, data: { inherited: true as const } },
    ...calls.map(([seq, name, arguments_], index) => ({
      type: 'tool/call', seq, time: 20 + index, data: { turn: 1, callId: `c${index}`, name, arguments: arguments_ },
    })),
  ]
  return { id, seq: events.length, header: { cwd }, snapshotEvents: () => events }
}

describe('collectSiblingWrites — 兄弟侧 cwd 与自身侧同口径(M2)', () => {
  it('ignores a sibling that cd\'d out of the workspace (header.cwd is stale)', async () => {
    // 创建于本仓库、之后 cd 到别的仓库:只看 header.cwd 会误纳为兄弟,
    // 把它的外部写入错标成 sibling(三分语义最错的桶之一)。
    const sib = liveEntry('sib', ROOT, [[101, 'write', JSON.stringify({ file_path: 'x.ts' })]], [[1, '/other/repo']])
    const sessions: SessionsLike = {
      get: (id) => (id === 'sib' ? sib : undefined),
      list: () => [{ id: 'self', header: { cwd: ROOT } }, sib],
    }
    expect((await collectSiblingWrites('self', sessions, ROOT, undefined)).size).toBe(0)
  })

  it('includes a sibling that cd\'d into a subdirectory of the workspace', async () => {
    // 创建于仓库外、之后 cd 进本仓库:currentWorkingDirectory 折叠后应判为兄弟,
    // 否则其写入既不算 self internal 也不算 sibling,全落「外部(人工)」。
    const sib = liveEntry('sib', '/other/repo', [[101, 'write', JSON.stringify({ file_path: 'pkg.ts' })]], [[1, `${ROOT}/packages/app`]])
    const sessions: SessionsLike = {
      get: (id) => (id === 'sib' ? sib : undefined),
      list: () => [{ id: 'self', header: { cwd: ROOT } }, sib],
    }
    expect([...(await collectSiblingWrites('self', sessions, ROOT, undefined))]).toEqual(['pkg.ts'])
  })
})

describe('collectSiblingWrites — 外部会话读日志失败只跳过自己(M3)', () => {
  it('skips a sibling whose log read throws and keeps the healthy ones', async () => {
    const good = liveEntry('good', ROOT, [[101, 'write', JSON.stringify({ file_path: 'good.ts' })]])
    // ① 折 cwd 时抛错(条目自带 snapshotEvents)
    const badCwd = {
      id: 'bad-cwd',
      header: { cwd: ROOT },
      snapshotEvents: () => { throw new Error('cwd fold unavailable') },
    }
    // ② 候选判定不抛,读自有日志时抛错(live 会话的 snapshotEvents 坏)
    const badLive: SessionLike = {
      seq: 1,
      header: { cwd: ROOT },
      snapshotEvents: () => { throw new Error('session log unavailable') },
    }
    const sessions: SessionsLike = {
      get: (id) => (id === 'good' ? good : id === 'bad-live' ? badLive : undefined),
      list: () => [
        { id: 'self', header: { cwd: ROOT } },
        good,
        badCwd,
        { id: 'bad-live', header: { cwd: ROOT } },
      ],
    }
    // 不得抛:一个坏兄弟会话不能把当前会话的记录查询打崩。
    expect([...(await collectSiblingWrites('self', sessions, ROOT, undefined))]).toEqual(['good.ts'])
  })
})
