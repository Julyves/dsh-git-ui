/**
 * dsh UI 基础组件适配：将 `@deepseek-ai/dsh-client-ui-primitives` 的
 * Modal / Button / Toast 包装为我们的 `UIPrimitives` 接口。
 *
 * 本文件是 client 端**唯一** import `@deepseek-ai/dsh-client-ui-primitives`
 * 的地方。dsh 升级导致组件 API 变更时，只需修改此文件
 * （以及 `types/ui-primitives.d.ts` 的编译期声明）。
 *
 * 已知约定（rc.5，`packages/client/ui-primitives/src/Modal.tsx:39` + `useModalLayer.ts:67`）：
 * Modal 打开时的**初始焦点控件**要用 `data-modal-autofocus` 属性标记，
 * 不要用 React 的 `autoFocus`。宿主 useModalLayer 靠这个属性选择初始焦点，
 * 关闭后再把焦点还给打开前的元素；用 autoFocus 会绕过该机制，关闭后返回
 * 焦点丢失（无障碍回退问题）。后续给 GitCenter 加可聚焦控件时照此办理。
 */
import { Modal as DshModal, Button as DshButton, Toast as DshToast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UIPrimitives } from '../../contracts/ui-primitives.ts'

/** dsh 宿主提供的 UI 基础组件实现。 */
export const dshUIPrimitives: UIPrimitives = {
  // 契约的 ModalProps 已按 rc.5 的判别联合精确建模（见 contracts/ui-primitives.ts），
  // 因此这里是**普通赋值**：dsh 若把 headless/closeLabel 的关系再改一次，tsc 会
  // 直接报错，而不是像 `as` 桥接那样静默通过。Button / Toast 的 props 是子集。
  Modal: DshModal,
  Button: DshButton,
  Toast: DshToast,
}
