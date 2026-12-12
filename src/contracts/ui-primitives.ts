/**
 * UI 基础组件契约：业务层只依赖此接口，不直接 import 任何宿主 UI 库。
 *
 * 属性集取「实际使用的最小并集」——GitPill / GitCenter 用到的全部 props
 * 均已覆盖；宿主适配层可提供更丰富的实现，但业务代码保证只消费此处的
 * 声明。未来 dsh 升级导致 Modal/Button/Toast 变更时，只需更新适配层，
 * 业务组件零改动。
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react'

/** 受控全屏对话框的公共字段。 */
interface ModalBaseProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly description?: string
  readonly children?: ReactNode
  readonly footer?: ReactNode
  readonly className?: string
  readonly contentClassName?: string
}

/**
 * 受控全屏对话框：遮罩 + Escape 关闭。
 *
 * **判别联合**镜像 dsh 0.2.2-rc.5 的真实形状（`ui-primitives/src/Modal.tsx:28-31`）：
 *   - `headless: true` → 不渲染默认标题栏，**不接收** `closeLabel`；
 *   - 非 headless → 关闭按钮的无障碍标签 **`closeLabel` 必填**。
 *
 * 之所以精确建模而不是写成「都可选」：宽化会让适配层不得不 `as` 桥接，而 `as`
 * 会把「宿主改成必填」这类真实破坏变成静默通过。精确建模后，dsh 再改这个联合，
 * `src/adapters/dsh/ui-primitives.ts` 会在编译期立刻报错。
 */
export type ModalProps = ModalBaseProps & (
  | { readonly headless: true; readonly closeLabel?: never }
  | { readonly headless?: false; readonly closeLabel: string }
)

/** 令牌化按钮原子。原生 button 属性透传。 */
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'
  readonly size?: 'md' | 'sm'
  readonly icon?: ReactNode
  readonly className?: string | undefined
  readonly children?: ReactNode
}

/** 瞬时顶部提示条：自动消失后调用 onDone 通知父级卸载。 */
export interface ToastProps {
  readonly text: string
  readonly icon?: ReactNode
  readonly anchor?: HTMLElement | null
  readonly onDone: () => void
}

/** 三个基础组件的聚合：适配层一次性提供整套实现。 */
export interface UIPrimitives {
  readonly Modal: (props: ModalProps) => ReactNode
  readonly Button: (props: ButtonProps) => ReactNode
  readonly Toast: (props: ToastProps) => ReactNode
}
