/**
 * `react-dom`（平台模块）的最小类型 shim。
 *
 * 浏览器 loader 的模块表在运行时提供真正的 `react-dom`
 * （dsh-client-web / platform externals）；本包只为弹窗需要
 * `createPortal`，因此不新增依赖，而是手写声明该形状
 * （ReactPortal 类型镜像自 @types/react）。
 */
declare module 'react-dom' {
  import type { ReactNode } from 'react'
  import type { ReactPortal } from 'react'
  export function createPortal(node: ReactNode, container: Element | DocumentFragment, key?: string | null): ReactPortal
  export function flushSync<R>(fn: () => R): R
  export const version: string
}
