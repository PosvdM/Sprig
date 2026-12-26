//! iOS 软键盘弹出时，把键盘盖住的高度告诉网页，由 `useKeyboardFit`（`src/chat/index.tsx`）让出位置。
//!
//! WKWebView 收到键盘通知后会把页面往上推，网页要等 `visualViewport` 的事件才能移回来。iOS 27 上这个事件来得晚，
//! 其间输入框停在屏幕上方。所以不让它收到键盘通知，网页的大小和位置始终不变。

use std::cell::Cell;
use std::ffi::c_void;
use std::ptr::NonNull;

use block2::{Block, RcBlock};
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_core_foundation::CGRect;
use objc2_foundation::{NSError, NSNotification, NSNotificationCenter, NSString, NSValue};
use objc2_ui_kit::{
    UIKeyboardDidChangeFrameNotification, UIKeyboardDidHideNotification,
    UIKeyboardDidShowNotification, UIKeyboardFrameEndUserInfoKey,
    UIKeyboardWillChangeFrameNotification, UIKeyboardWillHideNotification,
    UIKeyboardWillShowNotification, UIScrollView, UIScrollViewContentInsetAdjustmentBehavior,
    UIView,
};

/// 换算坐标有误差，相差不到这么多（pt）的当作没有差别。
const SLACK: f64 = 4.0;

/// 在主线程调用，`webview` 是 WKWebView 的指针。
pub fn watch(webview: *mut c_void) {
    let Some(webview) = (unsafe { Retained::retain(webview.cast::<UIView>()) }) else { return };
    // 安全区由网页用 `env(safe-area-inset-*)` 避开。让系统调整的话，iOS 18 上页面会比屏幕矮一截。
    let scroll: Retained<UIScrollView> = unsafe { msg_send![&webview, scrollView] };
    scroll.setContentInsetAdjustmentBehavior(UIScrollViewContentInsetAdjustmentBehavior::Never);

    let center = NSNotificationCenter::defaultCenter();
    unsafe {
        for name in [
            UIKeyboardWillShowNotification,
            UIKeyboardDidShowNotification,
            UIKeyboardWillHideNotification,
            UIKeyboardDidHideNotification,
            UIKeyboardWillChangeFrameNotification,
            UIKeyboardDidChangeFrameNotification,
        ] {
            center.removeObserver_name_object(&webview, Some(name), None);
        }
    }

    let reported = Cell::new(0.0);
    let report = RcBlock::new(move |note: NonNull<NSNotification>| {
        let Some(covered) = covered_by(&webview, unsafe { note.as_ref() }) else { return };
        if (covered - reported.get()).abs() >= SLACK {
            reported.set(covered);
            tell(&webview, covered);
        }
    });
    // 不听 `DidChangeFrame`：iOS 27 上换到另一种输入框时，它会先报一个不是最终位置的高度，界面会来回跳动。
    let name = unsafe { UIKeyboardWillChangeFrameNotification };
    unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &report) };
}

/// 键盘盖住网页底部多高。
fn covered_by(webview: &UIView, note: &NSNotification) -> Option<f64> {
    let info = note.userInfo()?;
    let end = info.objectForKey(unsafe { UIKeyboardFrameEndUserInfoKey })?.downcast::<NSValue>().ok()?;
    let mut end: CGRect = unsafe { msg_send![&*end, CGRectValue] };
    let screen = webview.window()?.screen();
    let width = screen.bounds().size.width;
    // 应用被系统放大显示时（如 iPhone Air），iOS 27 给出的是放大后的坐标。
    let zoom = (end.size.width / width).max(1.0);
    end.origin.y /= zoom;
    end.size.height /= zoom;
    let space = screen.coordinateSpace();
    let keyboard: CGRect = unsafe { msg_send![webview, convertRect: end, fromCoordinateSpace: &*space] };
    let height = webview.bounds().size.height;
    // iPad 的浮动键盘不用让位。转屏时先收到的是原来方向上的位置，宽度对不上，随后还会再通知一次。
    let docked = end.size.width >= width - SLACK
        && keyboard.origin.y + keyboard.size.height >= height - SLACK;
    let covered = (height - keyboard.origin.y).clamp(0.0, height);
    Some(if docked && covered >= SLACK { covered } else { 0.0 })
}

fn tell(webview: &UIView, covered: f64) {
    let script = NSString::from_str(&format!(
        "dispatchEvent(new CustomEvent('sprig:keyboard', {{ detail: {covered} }}))"
    ));
    let done: Option<&Block<dyn Fn(*mut AnyObject, *mut NSError)>> = None;
    let _: () = unsafe { msg_send![webview, evaluateJavaScript: &*script, completionHandler: done] };
}
