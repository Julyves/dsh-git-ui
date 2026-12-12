/**
 * 事故排查:对真实构建产物 lib/host/index.js 做宿主装配冒烟测试。
 * 用最小 stub ctx 实例化 GitStatusService(真实 git subprocess + 伪造会话),
 * 验证:构造不挂起、snapshot/run/query(turn-records)全链路无异常、无未捕获 rejection。
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const ROOT = process.cwd()
const { GitStatusService } = await import(join(ROOT, 'lib/host/index.js'))

/** 真实 git 子进程适配(collect 模式)。 */
function realSubprocess() {
  return {
    spawn(spec) {
      let stdout = ''
      let stderr = ''
      const child = spawn(spec.argv[0] ?? 'git', spec.argv.slice(1), { cwd: spec.cwd, stdio: ['ignore', 'pipe', 'pipe'], signal: spec.signal })
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (c) => { stdout += c })
      child.stderr?.on('data', (c) => { stderr += c })
      const done = new Promise((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }))
      })
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: false }) },
          stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
        },
      }
    },
  }
}

function git(dir, ...args) {
  const r = spawnSyncGit(dir, args)
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}
import { spawnSync } from 'node:child_process'
function spawnSyncGit(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

// ── 造一个真实 git 仓库 + 会话事件 ──────────────────────────────────────
const dir = await mkdtemp(join(tmpdir(), 'dsh-git-ui-smoke-'))
await mkdir(dir, { recursive: true })
git(dir, 'init', '-b', 'main')
git(dir, 'config', 'user.email', 't@t')
git(dir, 'config', 'user.name', 'T')
await writeFile(join(dir, 'readme.txt'), 'hello\n')
git(dir, 'add', '.')
git(dir, 'commit', '-m', 'init')
await writeFile(join(dir, 'docs.txt'), 'agent wrote this\n')

const sequence = { next: 0 }
function ev(type, time, data = {}) {
  return { type, seq: ++sequence.next, time, data }
}

/**
 * 伪造会话:含 turn/start、tool/call(write)、tool/result(meta)、turn/end。
 * 形状按 0.2.2-rc.5 事件表:tool/call 带 step;tool/result 的 callId 在
 * `data.message.toolCallId`(ToolResultMessage),`data.meta` 为工具私有载荷
 * (见 dsh packages/core/session/src/types.ts:363-395)。
 */
const sessionEvents = [
  ev('turn/start', 1000, { turn: 1 }),
  ev('tool/call', 1100, { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: JSON.stringify({ file_path: 'docs.txt', content: 'x' }) }),
  ev('tool/result', 1200, { turn: 1, step: 1, message: { toolCallId: 'c1' }, meta: { diffs: [{ path: 'docs.txt', oldText: null, newText: 'x' }] } }),
  ev('turn/end', 2000, { turn: 1, reason: 'completed' }),
]
/**
 * 伪造会话(0.2.2-rc.5 形状):`Session` 已无 `.events` 属性,同步读是
 * `snapshotEvents(fromSeq?, toSeqExclusive?)`。返回闭包捕获的活数组,
 * 后续测试往里追加事件即可让宿主适配层看到增量。
 */
const sessionRecord = {
  id: 'session-smoke-1',
  header: { cwd: dir },
  seq: sessionEvents.length,
  snapshotEvents: () => sessionEvents,
}
const header = { cwd: dir }

// 插件数据存储隔离:显式 dshHome 指到临时目录,dispose 冲刷不会污染真实 ~/.dsh
const homeDir = await mkdtemp(join(tmpdir(), 'dsh-git-ui-smoke-home-'))

// ── 最小 ctx stub ────────────────────────────────────────────────────────
/** 单个 subprocess 桩:必须复用同一实例,否则下方 spawn 计数补丁打不到
 * 宿主构造时捕获的那个对象(计数恒 0,缓存断言会假绿)。 */
const subprocessStub = realSubprocess()
/** ctx.effect 注册的清理器(dispose 冲刷路径的真实执行入口)。 */
const effectDisposers = []

/** tools 服务桩(平台自证写意图:write/edit → diff 卡)。 */
const toolsStub = {
  get: (name) => {
    if (name === 'write' || name === 'edit') {
      return {
        presentCall: (args) => ({
          card: 'diff',
          diffs: [{ path: args.file_path, oldText: null, newText: '' }],
          locations: [{ path: args.file_path }],
        }),
      }
    }
    return undefined
  },
}

/**
 * 最小 ctx stub。`options.session` 指定宿主看到的会话;`options.tools: false`
 * 模拟「tools 提供者 fiber 尚未 ACTIVE」(M1 启动竞态的时序)。
 */
function stubContext(options = {}) {
  const listeners = new Map()
  const session = options.session ?? sessionRecord
  let toolsService = options.tools === false ? undefined : toolsStub
  return { ctx: {
    get(name) {
      switch (name) {
        case 'subprocess': return subprocessStub
        case 'sessions': return {
          get: (id) => id === session.id ? session : undefined,
          list: () => [], // 无 subagent
          reflect: undefined,
        }
        case 'sessionPersistence': return {
          // 0.2.2-rc.5:inspect() 已删除;stat() 返回 { header },未知会话 → undefined
          stat: async (id) => id === session.id ? { header: session.header ?? header } : undefined,
        }
        case 'tools': return toolsService
        default: return undefined
      }
    },
    inject() {},
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    /**
     * Cordis 的 effect 契约:回调返回值即清理器。宿主用
     * `ctx.effect(() => async () => flushAll())` 挂 dispose 冲刷;这里把清理器
     * 收集起来,脚本末尾真实执行一次(否则 dispose 路径永远是死代码)。
     */
    effect(callback, label) {
      const disposer = callback()
      if (typeof disposer === 'function') effectDisposers.push({ label, disposer })
    },
    plugin() { return Promise.resolve({ dispose: async () => {} }) },
    reflect: { props: {}, provide() {} },
  },
  /** 让 tools 服务「稍后」ACTIVE(M1 回归用)。 */
  enableTools() { toolsService = toolsStub },
  /**
   * 触发一次 ctx 事件派发(G1 回归用):真实 cordis 由宿主 emit,这里直接调用
   * 该 stub 上注册的监听器;返回监听器数量(0 = 宿主从未订阅该事件)。
   */
  dispatch(event, payload) {
    const set = listeners.get(event)
    if (set === undefined) return 0
    for (const listener of set) listener(payload)
    return set.size
  },
  }
}

/** git 命令调用计数(验证快照缓存语义)。补丁必须打在共享的 subprocessStub 上。 */
let gitSpawns = 0
const originalSpawn = subprocessStub.spawn
subprocessStub.spawn = function (spec) {
  gitSpawns += 1
  return originalSpawn.call(this, spec)
}
const mainStub = stubContext()
const ctx = mainStub.ctx
let service
try {
  service = new GitStatusService(ctx, { dshHome: homeDir })
  console.log('[smoke] constructor OK')
} catch (error) {
  console.error('[smoke] CONSTRUCTOR FAILED:', error)
  process.exit(1)
}

// Google: 阈值内等待(构造期无异步,直接跑)
const request = { sessionId: sessionRecord.id }

// 1. snapshot(带 track)
const snapshotStart = Date.now()
const snapshotResult = await service.snapshot(request)
console.log(`[smoke] snapshot ok=${snapshotResult.ok} ms=${Date.now() - snapshotStart}`)
if (!snapshotResult.ok) throw new Error(`snapshot failed: ${JSON.stringify(snapshotResult.error)}`)
if (gitSpawns === 0) {
  console.error('[smoke] EXPECTED the first snapshot to spawn real git commands (counter is dead)')
  process.exit(1)
}

// 2. turn-records 查询(快照缓存:首次无缓存 → 内部跑一次 snapshot)
const gitSpawnsAfterSnapshot = gitSpawns
const recordsStart = Date.now()
const recordsResult = await service.query({ sessionId: sessionRecord.id, query: { kind: 'turn-records' } })
console.log(`[smoke] turn-records ok=${recordsResult.ok} ms=${Date.now() - recordsStart} gitSpawns=${gitSpawns - gitSpawnsAfterSnapshot}`)
if (!recordsResult.ok) throw new Error(`turn-records failed: ${JSON.stringify(recordsResult.error)}`)
if (recordsResult.value.kind !== 'turn-records') throw new Error('unexpected result kind')
const turn = recordsResult.value.turns[0]
console.log(`[smoke] turns=${recordsResult.value.turns.length} internal=${JSON.stringify(turn?.internal.map((e) => e.path))} external=${JSON.stringify(turn?.external.map((e) => e.path))}`)
if (!turn?.internal.some((e) => e.path === 'docs.txt')) {
  console.error('[smoke] EXPECTED docs.txt as internal, got:', JSON.stringify(turn?.internal))
  process.exit(1)
}

// 3. 再次查询(增量幂等 + 快照缓存命中 → 不再 spawn git)
const beforeSecond = gitSpawns
const again = await service.query({ sessionId: sessionRecord.id, query: { kind: 'turn-records' } })
console.log(`[smoke] second turn-records ok=${again.ok} turns=${again.value.turns.length} gitSpawnsDelta=${gitSpawns - beforeSecond}`)
if (gitSpawns - beforeSecond !== 0) {
  console.error('[smoke] EXPECTED cached snapshot (zero git spawns on second query)')
  process.exit(1)
}

// 4. run 操作(stage)
const runResult = await service.run({ sessionId: sessionRecord.id, action: { kind: 'stage', paths: ['docs.txt'] } })
console.log(`[smoke] run stage ok=${runResult.ok}`)

// 5. 权威去向升级:提交 docs.txt → 探测判定 committed;写一个从未提交的文件并删除 → reverted
await writeFile(join(dir, 'docs.txt'), 'agent wrote this v2\n')
git(dir, 'add', 'docs.txt')
git(dir, 'commit', '-m', 'commit docs')
// 事件日志补一条 scratch.txt 的写入(新事件,增量折叠)
sessionEvents.push(ev('tool/call', 2100, { turn: 1, step: 1, callId: 'c2', name: 'write', arguments: JSON.stringify({ file_path: 'scratch.txt', content: 'x' }) }))
sessionRecord.seq = sessionEvents.length
await writeFile(join(dir, 'scratch.txt'), 'never committed\n')
// 触发一次带观测的 snapshot(让 scratch.txt 进入时间线)
await service.snapshot({ sessionId: sessionRecord.id })
await rm(join(dir, 'scratch.txt'))
// 删除后再快照一次:刷新缓存与观测(真实场景由下轮 30s 轮询完成)
await service.snapshot({ sessionId: sessionRecord.id })

const upgraded = await service.query({ sessionId: sessionRecord.id, query: { kind: 'turn-records' } })
if (!upgraded.ok || upgraded.value.kind !== 'turn-records') throw new Error('upgraded query failed')
const internalStates = new Map(upgraded.value.turns[0]?.internal.map((e) => [e.path, e.state]) ?? [])
console.log(`[smoke] internal states: ${JSON.stringify([...internalStates])}`)
// docs.txt 已提交 → committed(权威 git log 探测,不限观测窗口)
const docsState = internalStates.get('docs.txt')
if (docsState !== 'committed') {
  console.error(`[smoke] EXPECTED docs.txt=committed, got ${String(docsState)}`)
  process.exit(1)
}
const scratchState = internalStates.get('scratch.txt')
if (scratchState !== 'reverted') {
  console.error(`[smoke] EXPECTED scratch.txt=reverted, got ${String(scratchState)}`)
  process.exit(1)
}

// 5. 不存在的会话 → 降级
const missing = await service.query({ sessionId: 'nope', query: { kind: 'turn-records' } })
console.log(`[smoke] unknown session -> ok=${missing.ok} code=${missing.error?.code}`)
if (missing.ok || missing.error?.code !== 'session-not-found') {
  console.error('[smoke] EXPECTED unknown session to degrade to session-not-found')
  process.exit(1)
}

// 6. 未捕获 rejection 检查
const warnings = []
process.on('unhandledRejection', (reason) => warnings.push(reason))
await new Promise((resolve) => setTimeout(resolve, 500))
console.log(`[smoke] unhandledRejections: ${warnings.length}`)
if (warnings.length > 0) {
  console.error('[smoke] UNHANDLED REJECTIONS:', warnings)
  process.exit(1)
}

// 7. dispose 冲刷路径(ctx.effect 清理器):真实执行 flushAll → 观测落盘。
// 0.2.2-rc.5 宿主用 `ctx.effect(() => async () => { await flushAll() })` 挂卸载
// 清理;Cordis 没有 'dispose' 事件,异步清理器会被 await(fiber.ts:77-93)。
// 这里 await 每个清理器,并断言 obs-*.jsonl 真的写出来了——若 flushAll 抛错
// 或清理器根本没注册,冒烟立刻红(M5:清理器返回 Promise 才算「等落盘」)。
if (effectDisposers.length === 0) {
  console.error('[smoke] EXPECTED ctx.effect to register at least one disposer')
  process.exit(1)
}
for (const { label, disposer } of effectDisposers) {
  console.log(`[smoke] disposing effect: ${label ?? '(unlabeled)'}`)
  await disposer()
}
await new Promise((resolve) => setTimeout(resolve, 300))
const pluginDataDir = join(homeDir, 'plugin-data', 'dsh-git-ui')
const dataFiles = await readdir(pluginDataDir).catch(() => [])
const obsFile = dataFiles.find((file) => file.startsWith('obs-') && file.endsWith('.jsonl'))
console.log(`[smoke] plugin-data files: ${JSON.stringify(dataFiles)}`)
if (obsFile === undefined) {
  console.error('[smoke] EXPECTED dispose flush to persist an obs-*.jsonl observation file')
  process.exit(1)
}
const obsRaw = await readFile(join(pluginDataDir, obsFile), 'utf8')
console.log(`[smoke] dispose flush wrote ${obsFile} bytes=${obsRaw.length}`)
if (!obsRaw.includes('docs.txt')) {
  console.error('[smoke] EXPECTED flushed observation log to mention docs.txt:', obsRaw.slice(0, 200))
  process.exit(1)
}

// ── 8. M1 回归:tools 服务晚于构造器 ACTIVE,权威归因不得永久丢失 ──────
// 真实 cordis 的 ctx.get 默认 strict(只返回提供者 fiber ACTIVE 的服务,
// vendor/cordis/src/reflect.ts:245-257),而 Loader 并发启动 entry → tools
// 可能晚于本插件 ACTIVE。旧实现在构造器里 `createToolPresenter(ctx.get('tools'))`
// 并固化字段,一旦取到 undefined 就整进程永久退化为 args 启发式。
const lateEvents = [
  ev('turn/start', 1000, { turn: 1 }),
  // 刻意只给 args、不给 tool/result meta:权威 vs 推断的差异完全由 presenter 决定。
  ev('tool/call', 1100, { turn: 1, step: 1, callId: 'late1', name: 'write', arguments: JSON.stringify({ file_path: 'late-tools.txt', content: 'x' }) }),
  ev('turn/end', 2000, { turn: 1, reason: 'completed' }),
]
const lateSession = {
  id: 'session-smoke-late-tools',
  header: { cwd: dir },
  seq: lateEvents.length,
  snapshotEvents: () => lateEvents,
}
const lateStub = stubContext({ session: lateSession, tools: false })
const lateService = new GitStatusService(lateStub.ctx, { dshHome: homeDir })
const attributionOf = (result, path) => result.value.turns
  .flatMap((turn) => turn.internal)
  .find((entry) => entry.path === path)?.attribution
const beforeTools = await lateService.query({ sessionId: lateSession.id, query: { kind: 'turn-records' } })
if (!beforeTools.ok || beforeTools.value.kind !== 'turn-records') throw new Error('late-tools first query failed')
const beforeAttribution = attributionOf(beforeTools, 'late-tools.txt')
lateStub.enableTools() // 现在 tools 提供者才 ACTIVE
const afterTools = await lateService.query({ sessionId: lateSession.id, query: { kind: 'turn-records' } })
if (!afterTools.ok || afterTools.value.kind !== 'turn-records') throw new Error('late-tools second query failed')
const afterAttribution = attributionOf(afterTools, 'late-tools.txt')
console.log(`[smoke] M1 attribution before=${beforeAttribution} after=${afterAttribution}`)
if (beforeAttribution !== 'inferred' || afterAttribution !== 'authoritative') {
  console.error('[smoke] EXPECTED M1 lazy presenter: inferred before tools ACTIVE, authoritative after (old impl stays inferred forever)')
  process.exit(1)
}

// ── 9. M3 回归:当前会话的事件日志读失败 → 可见 git-error ─────────────────
// 读失败被吞成 [] 会伪装成「这一轮没有任何改动」(静默空记录),用户看不到错误。
const hostileSession = {
  id: 'session-smoke-hostile',
  header: { cwd: dir },
  seq: 1,
  snapshotEvents: () => { throw new Error('session log unavailable') },
}
const hostileStub = stubContext({ session: hostileSession })
const hostileService = new GitStatusService(hostileStub.ctx, { dshHome: homeDir })
const hostileResult = await hostileService.query({ sessionId: hostileSession.id, query: { kind: 'turn-records' } })
console.log(`[smoke] M3 hostile session -> ok=${hostileResult.ok} code=${hostileResult.error?.code}`)
if (hostileResult.ok || hostileResult.error?.code !== 'git-error') {
  console.error('[smoke] EXPECTED a throwing session log read to surface git-error (not an empty record set)')
  process.exit(1)
}

// 新增路径产生的异步写盘不得留下未捕获 rejection
await new Promise((resolve) => setTimeout(resolve, 300))
if (warnings.length > 0) {
  console.error('[smoke] UNHANDLED REJECTIONS after M1/M3 sections:', warnings)
  process.exit(1)
}

// ── 5b. G1:session/disposed 派发(方案验收 #7:per-session 状态必须释放)──
// 语义依据:dsh `SessionStore.emitDisposed` 用 scopeTarget 做 scope 派发,而
// **无 scope tag 的监听者一律放行**(packages/core/scope/src/index.ts:170-185),
// 所以根级插件 ctx 会收到全部会话的 disposed。wireLifecycle 靠它释放 records /
// snapshotCache / probeRoots / pathStates。这里通过 stub ctx 真实派发一次,用
// 「disposed 后查询重新跑 git」证明缓存被清——若有人给订阅加 scope 过滤或改
// 事件名,per-session 状态会永久泄漏,这条断言立刻红。
const listenersBeforeDispose = mainStub.dispatch('session/disposed', { id: 'another-session' })
if (listenersBeforeDispose === 0) {
  console.error('[smoke] EXPECTED host to subscribe to session/disposed (wireLifecycle)')
  process.exit(1)
}
const spawnsBeforeOther = gitSpawns
const unrelatedQuery = await service.query({ sessionId: sessionRecord.id, query: { kind: 'turn-records' } })
if (!unrelatedQuery.ok) throw new Error('query after unrelated disposed failed')
if (gitSpawns - spawnsBeforeOther !== 0) {
  console.error('[smoke] EXPECTED session/disposed for ANOTHER session to keep this session cache (per-session cleanup)')
  process.exit(1)
}
const spawnsBeforeDisposed = gitSpawns
mainStub.dispatch('session/disposed', { id: sessionRecord.id })
const afterDisposed = await service.query({ sessionId: sessionRecord.id, query: { kind: 'turn-records' } })
console.log(`[smoke] session/disposed -> ok=${afterDisposed.ok} gitSpawnsDelta=${gitSpawns - spawnsBeforeDisposed} turns=${afterDisposed.ok ? afterDisposed.value.turns.length : 'n/a'}`)
if (!afterDisposed.ok || afterDisposed.value.kind !== 'turn-records') {
  throw new Error(`query after session/disposed failed: ${JSON.stringify(afterDisposed.error)}`)
}
if (gitSpawns - spawnsBeforeDisposed === 0) {
  console.error('[smoke] EXPECTED session/disposed to drop the snapshot cache (zero git spawns = per-session state leaked)')
  process.exit(1)
}
if (!afterDisposed.value.turns.some((turnRecord) => turnRecord.internal.length > 0)) {
  console.error('[smoke] EXPECTED records to be rebuilt after session/disposed, got:', JSON.stringify(afterDisposed.value.turns))
  process.exit(1)
}

// ── 5c. G2:getPreset 行为(此前只钉了 wire 名)────────────────────────────
// host `getPreset(request)` 应把 config.defaultSettings 经 migrateSettings 补全后
// 返回;缺失 / 格式错(migrateSettings 抛错)→ `{ok:true, value:null}`,客户端
// 回退代码内 DEFAULT_SETTINGS。三条路径都钉死。
const PRESET_RAW = {
  pill: { dot: false, branch: true, sync: false, workRecord: true, counts: { staged: false, modified: true, untracked: true } },
  popup: { rootPath: false, statusBar: true, branchSwitcher: false, branchCreate: true, recentCommits: 9, changesList: false, workRecord: true },
  diff: { fontSize: 12 },
  popupOrder: ['workRecord', 'changesList'],
}
const presetService = new GitStatusService(stubContext().ctx, { dshHome: homeDir, defaultSettings: PRESET_RAW })
const preset = await presetService.getPreset({})
console.log(`[smoke] getPreset present -> ok=${preset.ok} null=${preset.value === null}`)
if (!preset.ok || preset.value === null) {
  console.error('[smoke] EXPECTED getPreset to return the migrated config.defaultSettings')
  process.exit(1)
}
const presetChecks = [
  ['pill.dot', preset.value.pill.dot, false],
  ['pill.counts.modified', preset.value.pill.counts.modified, true],
  ['popup.recentCommits', preset.value.popup.recentCommits, 9],
  ['popup.workRecord', preset.value.popup.workRecord, true],
  ['diff.fontSize', preset.value.diff.fontSize, 12],
]
for (const [label, actual, expected] of presetChecks) {
  if (actual !== expected) {
    console.error(`[smoke] EXPECTED getPreset ${label}=${String(expected)}, got ${String(actual)}`)
    process.exit(1)
  }
}
if (!Array.isArray(preset.value.popupOrder) || preset.value.popupOrder[0] !== 'workRecord') {
  console.error('[smoke] EXPECTED getPreset to normalize popupOrder, got:', JSON.stringify(preset.value.popupOrder))
  process.exit(1)
}
// 缺失:主服务构造时没有 config.defaultSettings。
const noPreset = await service.getPreset({})
console.log(`[smoke] getPreset missing -> ok=${noPreset.ok} null=${noPreset.value === null}`)
if (!noPreset.ok || noPreset.value !== null) {
  console.error('[smoke] EXPECTED getPreset without defaultSettings to return {ok:true,value:null}')
  process.exit(1)
}
// 格式错:popupOrder 不是可迭代值 → migrateSettings 抛 TypeError → 归一为 null。
const malformedPresetService = new GitStatusService(stubContext().ctx, { dshHome: homeDir, defaultSettings: { popupOrder: 42 } })
const malformedPreset = await malformedPresetService.getPreset({})
console.log(`[smoke] getPreset malformed -> ok=${malformedPreset.ok} null=${malformedPreset.value === null}`)
if (!malformedPreset.ok || malformedPreset.value !== null) {
  console.error('[smoke] EXPECTED malformed defaultSettings to degrade to {ok:true,value:null}')
  process.exit(1)
}

// 清理
await rm(dir, { recursive: true, force: true })
await rm(homeDir, { recursive: true, force: true })
console.log('[smoke] ALL OK')
process.exit(0)