/**
 * dsh 宿主服务的行为切片（契约文件，非 shim）。
 *
 * 这里声明的是**我们实际消费的那一小部分** dsh 宿主服务行为。与旧的
 * `types/*.d.ts` 模块 shim 的区别：
 *   - 旧 shim 直接 `declare module '@deepseek-ai/cordis'` 重写整个模块，
 *     形状与真实包无关，真实 API 变了也不会报错；
 *   - 本文件不做模块重声明，只提供**结构类型**，再由 `cordis-augment.ts`
 *     把服务键挂到真实的 `Context` 上。`ctx.get()` / `ctx.on()` 因此由
 *     真实 `@deepseek-ai/cordis` 的类型签名校验（`get<K extends keyof this>`）。
 *
 * 形状来源：dsh 0.2.2-rc.5 源码
 *   - sessions            → packages/core/session/src/index.ts（SessionStore）
 *   - sessionPersistence  → packages/session/session-persistence/src/index.ts
 *   - subprocess          → packages/subprocess/subprocess/src/{index,types}.ts
 *   - tools               → packages/core/tools/src/index.ts（ToolRegistry.get）
 */

import type { SessionLike } from './session-log.ts'

/**
 * `SessionHeader` 的切片（0.2.2-rc.5 是**扁平**的，没有 `meta` 层）。
 *
 * 来源：packages/core/session/src/types.ts（`interface SessionHeader`）。
 * `cwd` 是**原始项目目录**，不是当前执行目录（后者见 working-directory 服务）。
 */
export interface SessionHeaderLike {
  /** 会话创建时的绝对工作目录。 */
  readonly cwd?: string
  /** 直接创建者（subagent 场景）。 */
  readonly parentSession?: string
  /** 粗粒度产品分类：subagent 子会话为 'subagent'。 */
  readonly origin?: 'subagent'
  /** 委派深度：顶层无此字段，子会话为父深度 + 1。 */
  readonly delegationDepth?: number
}

/** 一个 live 会话的切片。 */
export type SessionEntryLike = SessionLike & {
  readonly id: string
  readonly header?: SessionHeaderLike
}

/**
 * `sessions` 服务（`SessionStore`）的切片。
 *
 * 0.2.2-rc.5 事实：
 *   - `get(id): Session | undefined`
 *   - `list(): Session[]`（**是 Session 本身，不是 {id, header} 包装**）
 *   - `Session.header` 扁平；`Session.events` 属性不存在（0.1.2-alpha.4 移除），
 *     改用 `snapshotEvents(from?, toExclusive?)`。
 */
export interface SessionsService {
  get(id: string): SessionEntryLike | undefined
  list(): readonly SessionEntryLike[]
}

/**
 * 冷会话元数据查询。
 *
 * 0.2.2-rc.5 事实：`inspect(id)` 已删除（0.1.3-alpha.1 起）；现有抽象面为
 * `create / open / flush / stat / list`。`stat(id)` 返回
 * `SessionPersistenceSnapshot | undefined`，其 **`.header.cwd`** 是持久化的
 * 原始工作目录（`open()` 那条路径才叫 `.meta`）。
 */
export interface SessionPersistenceLike {
  stat(id: string): Promise<{ readonly header: { readonly cwd?: string } } | undefined>
}

/** `tools` 服务（ToolRegistry）的切片：只消费 `get(name).presentCall(args)`。 */
export interface ToolRegistryLike {
  get(name: string, scope?: unknown): { readonly presentCall?: (args: unknown) => unknown } | undefined
}
