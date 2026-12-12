/**
 * 由 dsh-client-modules（host 半边）提供的浏览器模块 loader 契约。
 * 客户端 bundle 通过 `window.__ModuleLoader__.load({ id, factory })` 注册；
 * `factory(require)` 从 loader 模块表解析平台模块。
 */
interface ModuleLoaderPayload {
  readonly id: string
  readonly factory: (require: (specifier: string) => unknown) => void
}

interface Window {
  __ModuleLoader__: { load(payload: ModuleLoaderPayload): void }
}
