package com.posvdm.sprig

import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat.Type
import app.tauri.AppPlugin
import app.tauri.plugin.PluginManager
import java.io.File
import kotlin.concurrent.thread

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
   * 系统的选图界面交出的文件由系统临时生成，每次打开都可能重新生成，修改时间随之改变。WebView 发现时间和选中时不同，就
   * 不让网页读取，一次选几张时经常这样，所以把副本交给网页。
   */
  @Suppress("OVERRIDE_DEPRECATION", "DEPRECATION")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    val clip = data?.clipData ?: return super.onActivityResult(requestCode, resultCode, data)
    // 复制要时间，照片在云端时还要等系统下载，不能占住主线程。
    thread {
      val folder = File(cacheDir, "picked")
      // 网页可能还在读上一次选的，只删更早的。
      folder.listFiles()?.sortedByDescending { it.name }?.drop(1)?.forEach { it.deleteRecursively() }
      val target = File(folder, System.currentTimeMillis().toString())
      val items = (0 until clip.itemCount).map { i ->
        // 网页最多收 10 张，见 src/images.ts 的 MAX_IMAGES。
        ClipData.Item(clip.getItemAt(i).uri?.let { if (i < 10) copy(it, File(target, "$i")) else it })
      }
      runOnUiThread {
        data.clipData = ClipData(clip.description, items[0]).apply { items.drop(1).forEach { addItem(it) } }
        super.onActivityResult(requestCode, resultCode, data)
      }
    }
  }

  /** 把 `uri` 的内容按原来的文件名复制到 `folder`，返回副本的地址。复制不了时返回 `uri`，由网页读取和报错。 */
  private fun copy(uri: Uri, folder: File): Uri {
    try {
      var name: String? = null
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
        if (!it.moveToFirst()) return@use
        name = it.getString(0)
        // 网页不收更大的，见 src/images.ts 的 MAX_IMAGE_BYTES。
        if (it.getLong(1) > 20 * 1024 * 1024) return uri
      }
      folder.mkdirs()
      val file = File(folder, File(name ?: "image").name)
      contentResolver.openInputStream(uri)!!.use { from -> file.outputStream().use { from.copyTo(it) } }
      return FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
    } catch (e: Exception) {
      folder.deleteRecursively()
      return uri
    }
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
