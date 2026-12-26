// 用 src-tauri/android/MainActivity.kt 替换 `tauri android init` 生成的同名文件，让旧版 WebView 避开系统栏和软键盘。
//
//   node scripts/android-activity.mjs
//
// 生成的文件和下面的 TEMPLATE 不同时报错，不替换：升级 @tauri-apps/cli 后模板可能有新内容，要先并入
// src-tauri/android/MainActivity.kt，再更新 TEMPLATE。可重复运行，只用 Node.js 内置模块。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TAURI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri')
const PACKAGE = 'com.posvdm.sprig'
const TEMPLATE = `package ${PACKAGE}

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}`

const fail = (message) => {
  console.error(message)
  process.exit(1)
}
const read = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim()

const ours = read(join(TAURI, 'android', 'MainActivity.kt'))
const target = join(TAURI, 'gen', 'android', 'app', 'src', 'main', 'java', ...PACKAGE.split('.'), 'MainActivity.kt')
if (!existsSync(target)) fail(`找不到 ${target}，先运行 npx tauri android init`)
const generated = read(target)
if (generated !== ours) {
  if (generated !== TEMPLATE) fail(`${target} 和记下的模板不同，先核对模板的新内容，再更新 src-tauri/android/MainActivity.kt 和本脚本的 TEMPLATE。\n\n${generated}`)
  writeFileSync(target, `${ours}\n`)
}
console.log('MainActivity.kt 已就位')
