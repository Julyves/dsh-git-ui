/**
 * 宿主服务键的 Cordis 模块增强（module augmentation）。
 *
 * 为什么需要：真实 `@deepseek-ai/cordis` 的 `Context.get` 签名是
 * `get<K extends string & keyof this>(name: K)` —— 只接受**已在 Context
 * 接口上声明过**的服务键。第三方插件消费的宿主服务由各服务包自己通过
 * `declare module '@deepseek-ai/cordis'` 增强；我们只依赖真实包而不依赖
 * 那一整条服务链，所以在这里补上我们消费的四个键。
 *
 * 这是**声明式**的：它没有重写任何模块形状，只是把键挂上去。服务值的类型
 * 由 `service-contracts.ts` 的切片给出，并由真实 `get()` 签名约束返回值
 * 为 `undefined | 切片`（即我们仍然必须处理"服务未就绪"）。
 *
 * 维护约定：新增消费一个宿主服务 → 在这里加一个键 + 在 service-contracts.ts
 * 加一个切片；不要改回 `declare module` 重写模块的老路子。
 */

import type { SubprocessLike } from '../../host/git.ts'
import type { SessionPersistenceLike, SessionsService, ToolRegistryLike } from './service-contracts.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 会话存储（SessionStore）。 */
    sessions: SessionsService
    /** 冷会话持久化元数据。 */
    sessionPersistence: SessionPersistenceLike
    /** 子进程服务。 */
    subprocess: SubprocessLike
    /** 工具注册表（宿主可缺省 → 一律用 ctx.get 软取）。 */
    tools: ToolRegistryLike
  }

  interface Events {
    /** 会话离开内存存储时发出（SessionStore.emitDisposed）。 */
    'session/disposed'(session: unknown): void
  }
}
