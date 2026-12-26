declare global {
  interface WindowEventMap {
    /** iOS 的原生部分报告键盘盖住的高度，收起时是 0，见 `src-tauri/src/keyboard.rs`。 */
    'sprig:keyboard': CustomEvent<number>
  }
}

/** 键盘盖住的高度，由 `useKeyboardFit`（`src/chat/index.tsx`）写进 `--keyboard`。 */
export const keyboardHeight = () => parseFloat(document.documentElement.style.getPropertyValue('--keyboard')) || 0
