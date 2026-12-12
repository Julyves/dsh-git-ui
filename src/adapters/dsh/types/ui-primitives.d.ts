/**
 * `@deepseek-ai/dsh-client-ui-primitives` 的类型 shim。
 *
 * 形状来源：dsh 0.2.2-rc.5 的 `packages/client/ui-primitives/src/{Modal,Button,Toast}.tsx`；
 * dsh 升级时同步本文件。本文件只是**编译期声明**——运行时组件由宿主
 * module table 提供（`packages/client/web/src/platform.ts` 的 seed 词
 * `@deepseek-ai/dsh-client-ui-primitives`），bundle 里对应 `require(...)`，
 * 没有任何 npm 包会被打进产物。
 *
 * 只声明我们可能用到的字段，不整包镜像（宿主组件还有大量本插件不用的
 * props / 导出，声明多了只会增加与 rc.5 漂移的面积）。
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ButtonHTMLAttributes, KeyboardEventHandler, ReactNode } from 'react'

  /** 三个组件共用的基础 props（rc.5 Modal.tsx:12-26）。 */
  interface ModalBaseProps {
    open: boolean
    onClose: () => void
    title: string
    /** 'warning' 在标题左侧加琥珀色图标（headless 模式下忽略）。 */
    tone?: 'warning'
    description?: string
    children?: ReactNode
    footer?: ReactNode
    className?: string
    contentClassName?: string
    /** 允许 shortcut 归属方在此弹窗内响应的命令作用域。 */
    shortcutModal?: string
    /**
     * 在本弹窗内先于 document 级 Escape 监听处理的按键回调
     * （嵌套弹窗用；外层的 Escape 不应抢在内层关闭前触发）。
     */
    onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>
    /** 关掉遮罩 blur（调用方自己已经模糊页面时用）；默认 true。 */
    backdropBlur?: boolean
  }

  /**
   * 受控全屏对话框：body-portal + 模糊遮罩（Escape/点遮罩关闭）。
   *
   * rc.5 是判别联合（Modal.tsx:28-31）：headless 模式不渲染默认标题栏，
   * 因此**不接收** closeLabel；非 headless 模式关闭按钮的无障碍标签必填。
   */
  export type ModalProps = ModalBaseProps & (
    | { headless: true; closeLabel?: never }
    | { headless?: false; closeLabel: string }
  )

  /** Token 化按钮原子；原生 button 属性透传。 */
  export function Button(props: {
    variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'
    size?: 'md' | 'sm'
    icon?: ReactNode
    className?: string | undefined
    children?: ReactNode
  } & ButtonHTMLAttributes<HTMLButtonElement>): ReactNode

  /** 瞬时顶部居中提示条：滑入 → 保持约 3s → 淡出 → 调 `onDone` 让父级卸载。 */
  export function Toast(props: {
    text: string
    /** 前置图标；tone='success' 时忽略（自带绿色对勾）。 */
    icon?: ReactNode
    tone?: 'success'
    /** 完整不透明保持时长（毫秒），默认 3000。 */
    holdMs?: number
    /** 内联动作：prefix + label 接在正文后，点击回调由调用方处理。 */
    actions?: readonly { label: string; prefix?: string; onClick: () => void }[]
    /** 水平居中所跟随的元素；缺省跟随视口。 */
    anchor?: HTMLElement | null
    onDone: () => void
  }): ReactNode

  export function Modal(props: ModalProps): ReactNode
}
