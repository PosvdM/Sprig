declare global {
  interface WindowEventMap {
    /** iOS 的原生部分报告键盘盖住的高度，收起时是 0，见 `src-tauri/src/keyboard.rs`。 */
    'sprig:keyboard': CustomEvent<number>
  }
}

const px = (name: string) => parseFloat(document.documentElement.style.getPropertyValue(name)) || 0

/** 没有被推出屏幕、也没有被键盘盖住的部分，由 `useKeyboardFit`（`src/chat/index.tsx`）写进 `--view-top` 和 `--keyboard`。 */
export const visibleSpan = () => ({ top: px('--view-top'), bottom: window.innerHeight - px('--keyboard') })
