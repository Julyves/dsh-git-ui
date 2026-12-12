/**
 * Client 插件平台契约：业务层定义「我需要宿主做什么」，适配层实现「宿主怎么做」。
 *
 * 当 dsh 升级导致 Cordis / typert / slot API 变更时，只需更新
 * `adapters/dsh/client-adapter.ts`，本文件及业务代码零改动。
 */
import type { GitAction, GitActionResult, GitActionRequest, GitQueryRequest, GitQueryResponse, GitSnapshotRequest, GitSnapshotResult, GitStorageReadRequest, GitStorageReadResult, GitStorageWriteRequest, GitStorageWriteResult, GitPresetRequest, GitPresetResult } from '../host/types.ts'

/** 国际化字典：中英双语。 */
export interface LocaleDicts {
  readonly zh: Record<string, string>
  readonly en: Record<string, string>
}

/** RPC 信封：传输层结果（ok/error）包裹业务返回值。 */
export type RemoteEnvelope<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message?: string; readonly details?: unknown } }

/** Git Remote 服务接口：客户端通过此接口与宿主 RPC 通信。 */
export interface GitRemoteLike {
  snapshot(request: GitSnapshotRequest): Promise<RemoteEnvelope<GitSnapshotResult>>
  run(request: GitActionRequest): Promise<RemoteEnvelope<GitActionResult>>
  query(request: GitQueryRequest): Promise<RemoteEnvelope<GitQueryResponse>>
  /** 读取插件数据文件（磁盘 `~/.dsh/plugin-data/dsh-git-ui/<file>`）。 */
  storageRead(request: GitStorageReadRequest): Promise<RemoteEnvelope<GitStorageReadResult>>
  /** 原子写入插件数据文件。 */
  storageWrite(request: GitStorageWriteRequest): Promise<RemoteEnvelope<GitStorageWriteResult>>
  /** 获取出厂预设(config.defaultSettings);null = 部署方未提供。 */
  getPreset(request: GitPresetRequest): Promise<RemoteEnvelope<GitPresetResult>>
}

/** 简化的查询结果：解包 RPC 信封和业务错误。 */
export type GitQueryOutcome =
  | { readonly ok: true; readonly value: Extract<GitQueryResponse, { ok: true }>['value'] }
  | { readonly ok: false; readonly message: string }

/** Git 视图状态：客户端组件消费的可观察快照。 */
export type GitView =
  | { readonly state: 'no-cwd' }
  | { readonly state: 'cold' }
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly snapshot: import('../host/types.ts').GitSnapshot }
  | { readonly state: 'error'; readonly error: import('../host/types.ts').GitSnapshotFailure }

/** 可观察对象：useSyncExternalStore 形状。 */
export interface GitObservable<V> {
  subscribe(listener: () => void): () => void
  getSnapshot(): V
}

/** Slot 注入接口：组件通过此接口与控制器交互。 */
export interface GitInjected {
  hooks: {
    /** 会话的 Git 视图源。Slot 运行时将其绑定为 useGit 选择器钩子。 */
    git: GitObservable<GitView>
  }
  /** 强制立即刷新（与轮询相同路径）。 */
  refresh: () => Promise<void>
  /** 执行一条管理操作（宿主返回新快照）。 */
  run: (action: GitAction) => Promise<GitActionResult>
  /** 执行一条只读查询（历史/差异/分支等）。 */
  query: (query: GitQueryRequest['query']) => Promise<GitQueryOutcome>
  /** 读取插件数据文件（归因纠错 overrides 等轻量客户端态）。 */
  storageRead: (file: string) => Promise<string | null>
  /** 原子写入插件数据文件。 */
  storageWrite: (file: string, data: string) => Promise<boolean>
}

/** Slot 条目描述符：注册到宿主 slot 系统的一条记录。 */
export interface SlotEntryDescriptor {
  /** Slot 名称（如 'conversation.session.header.utilities'）。 */
  readonly name: string
  /** 条目 ID（同一 slot 内唯一）。 */
  readonly id: string
  /** 渲染顺序（升序）。 */
  readonly order?: number
  /** 国际化命名空间。 */
  readonly locale?: string
  /** 注入工厂：每次渲染调用，返回该条目的业务接口。 */
  readonly inject: (sessionId: string) => GitInjected
}

/**
 * Client 平台能力：业务层需要的全部宿主服务。
 *
 * 设计原则：
 *   - 只声明「做什么」，不暴露「怎么做」
 *   - 方法签名取业务层实际使用的最小集
 *   - 返回类型为业务层需要的接口，非宿主原始类型
 */
export interface ClientPlatform {
  /**
   * 注册国际化字典。
   *
   * 返回 disposer（卸载时撤销本 namespace 的全部 locale），宿主若不提供则返回
   * void。调用方**必须**把返回值交给 `effect`：dsh 的 locale 服务对同一
   * (namespace, locale) 重复注册直接抛错，fiber 重跑（HMR / reload）时若不先
   * 撤销旧字典，第二次 `register` 必炸，插件 apply 失败、Pill 消失。
   */
  registerLocale(namespace: string, dicts: LocaleDicts): (() => void) | void

  /**
   * 挂载 Remote 贡献并返回命名空间服务对象。
   *
   * 挂载完成后，返回的对象可用于创建业务控制器。适配层负责处理
   * 宿主的挂载机制（如 Cordis 的 child fiber + inject 模式）。
   */
  mountRemoteAndGetService(contribution: RemoteContribution, namespace: string): Promise<GitRemoteLike>

  /**
   * 注册一个 slot 条目。
   *
   * 宿主负责在合适的时机渲染该条目。返回释放函数，调用后注销条目。
   */
  registerSlotEntry(options: SlotEntryDescriptor, component: unknown): () => void

  /** 订阅应用事件。返回取消订阅函数（若宿主支持）。 */
  onEvent(event: string, listener: (...args: unknown[]) => void): (() => void) | void

  /**
   * 注册副作用。回调可返回清理函数，在插件卸载时调用。
   * 用于管理定时器等需要生命周期管理的资源。
   */
  effect(callback: () => void | (() => void | Promise<void>), label?: string): void
}

/**
 * Remote 贡献声明：描述一个命名空间下的全部 RPC 方法。
 *
 * 本接口是业务层对 RPC 声明的最小需求。适配层负责将其转换为宿主
 * 的具体格式（如 TypertRemoteContribution）。
 */
export interface RemoteContribution {
  readonly package: string
  readonly descriptors: readonly RemoteMethodDescriptor[]
}

/** 单条 RPC 方法描述（镜像 dsh 0.2.2-rc.5 的 `InvocationDescriptor`）。
 *
 * 必须与真实协议**逐字段可赋值**：`tests/contract-guard.spec.ts` 里有一句
 * `const typed: TypertRemoteContribution = gitInfoRemote`，靠 tsc 保证这张
 * 手写表不会悄悄漂移。加/改字段时同步 dsh 源码
 * `packages/typert/protocol/src/types.ts` 的 `InvocationDescriptor`。
 */
export interface RemoteMethodDescriptor {
  readonly id: string
  readonly service: string
  readonly namespace: string
  readonly method: string
  /** 服务侧被真正调用的成员名（导出名是别名时才有）。 */
  readonly implementation?: string
  /** 仅流式方法声明；单次调用省略。 */
  readonly mode?: 'stream'
  readonly invocation:
    | { readonly kind: 'direct' }
    /** Context 接收者：wire 字段 + 它自己的 codec（0.2.2-rc.5 起 codec 必填）。 */
    | { readonly kind: 'context'; readonly context: string; readonly wire: string; readonly codec: RemoteCodecDescriptor }
  readonly cancellation?: { readonly parameter: 'signal' }
  readonly parameters: readonly RemoteParameterDescriptor[]
  readonly result: RemoteCodecDescriptor
}

/** RPC 参数描述。 */
export interface RemoteParameterDescriptor {
  readonly name: string
  readonly wire: string
  readonly source: 'json'
  readonly codec: RemoteCodecDescriptor
}

/** RPC codec 描述（镜像 dsh 0.2.2-rc.5 的 `TypertCodec` strict 分支）。
 *
 * 关键：strict codec 用**惰性工厂** `create()` 提供 schema，而不是直接持有
 * schema 实例——`typert.remotes.register` 会校验 `typeof create === 'function'`，
 * 缺了它 `ctx.remote.$mount()` 直接 reject（插件整个挂不上）。
 */
export interface RemoteCodecDescriptor {
  readonly mode: 'strict'
  readonly typeSymbol: string
  /** 惰性工厂：返回带 `parse` 的 schema（zod 实例即可）。 */
  readonly create: () => { parse(value: unknown): unknown }
  /** 结果侧解码钩子（缺省时客户端拿原始 JSON，不额外校验）。 */
  readonly decode?: (value: unknown) => unknown
}
