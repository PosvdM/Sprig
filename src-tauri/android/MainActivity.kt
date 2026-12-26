package com.posvdm.sprig

import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat.Type
import app.tauri.AppPlugin
import app.tauri.plugin.PluginManager

// 由 scripts/android-activity.mjs 装进 `tauri android init` 生成的工程，代替模板里的同名文件。
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    if ((version.substringBefore('.').toIntOrNull() ?: 0) < 139) makeRoom()
  }

  /**
   * 换壁纸配色、字号或导航方式后，系统会重建 Activity 和网页。Tauri 处理返回键的插件只登记在启动时的 Activity 上，
   * 给新的 Activity 再装一次，否则按返回会直接离开应用，不先关闭打开的浮层。
   */
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (started) PluginManager.load(webView, "app", AppPlugin(this), "{}")
    started = true
  }

  /**
   * 没有层打开时按返回，系统调用这个方法结束 Activity，只有 Android 12 起从桌面打开的应用由系统退到后台。Activity 结束后
   * Tauri 会退出进程，正在生成的回复随之中断，退出途中重新打开还会闪退，所以一律退到后台。
   */
  override fun finishAfterTransition() {
    if (!moveTaskToBack(true)) super.finishAfterTransition()
  }

  /**
   * 内容铺满全屏后，状态栏、导航栏和软键盘都会盖在网页上。139 起的 WebView 会告诉网页要避开多少。更早的不处理键盘，
   * 136 以前的还只报告刘海，不报告状态栏和导航栏，因此在这里让出位置。让出的部分不再传给网页，取不到版本号时也按
   * 旧版处理，不会让两次。
   */
  private fun makeRoom() {
    // Android 10 及更早的版本只在这个模式下报告键盘高度。
    @Suppress("DEPRECATION")
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    ViewCompat.setOnApplyWindowInsetsListener(findViewById<View>(android.R.id.content)) { content, insets ->
      val taken = insets.getInsets(Type.systemBars() or Type.displayCutout() or Type.ime())
      content.setPadding(taken.left, taken.top, taken.right, taken.bottom)
      insets.inset(taken)
    }
  }

  private companion object {
    /** 这个进程已经创建过网页。 */
    var started = false
  }
}
