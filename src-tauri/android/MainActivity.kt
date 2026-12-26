package com.posvdm.sprig

import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

// 由 scripts/android-activity.mjs 装进 `tauri android init` 生成的工程，代替模板里的同名文件。
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    stayAboveKeyboard()
  }

  /**
   * 内容铺满全屏后，系统不再给软键盘让位，139 以前的 WebView 也不处理，键盘会盖住输入框。这里把网页抬到键盘上方。
   * 网页收到的键盘高度和底部导航栏高度改为 0，免得新版 WebView 再让一次。
   */
  private fun stayAboveKeyboard() {
    // Android 10 及更早的版本只在这个模式下报告键盘高度。
    @Suppress("DEPRECATION")
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    ViewCompat.setOnApplyWindowInsetsListener(findViewById<View>(android.R.id.content)) { content, insets ->
      val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      content.setPadding(0, 0, 0, keyboard)
      if (keyboard == 0) return@setOnApplyWindowInsetsListener insets
      val bars = insets.getInsets(WindowInsetsCompat.Type.navigationBars())
      WindowInsetsCompat.Builder(insets)
        .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
        .setInsets(WindowInsetsCompat.Type.navigationBars(), Insets.of(bars.left, bars.top, bars.right, 0))
        .build()
    }
  }
}
