package com.posvdm.sprig

import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat.Type

// 由 scripts/android-activity.mjs 装进 `tauri android init` 生成的工程，代替模板里的同名文件。
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    if ((version.substringBefore('.').toIntOrNull() ?: 0) < 139) makeRoom()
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
}
