# Sprig 原生壳

`src-tauri/` 是 Sprig 的 Tauri 2 原生壳，桌面端和移动端共用，前端平台适配在 `src/platform/`。移动端的平台适配和出包步骤见 [`docs/mobile.md`](../docs/mobile.md)。

## 模块

| 路径 | 职责 |
| --- | --- |
| `src/lib.rs` | 最先注册桌面端单实例插件 `tauri-plugin-single-instance`（`#[cfg(desktop)]`），再注册 `tauri-plugin-http`、显示图片的 `sprig-image` 协议和各个命令：`kv_get`、`kv_set`、`secret_get`、`secret_set`，以及 `image_` 开头的图片命令 |
| `src/store.rs` | 普通数据：应用数据目录下的 `sprig.db`，表 `kv(name TEXT PRIMARY KEY, value TEXT)` |
| `src/images.rs` | 提问里的图片：应用数据目录下的 `images/`，每张一个文件。拼接并发送带图片的请求，下载 WebDAV 上的图片。用途见 [`docs/app.md`](../docs/app.md#图片) |
| `src/secret.rs`、`src/secret/sealed_files.rs` | 秘密：Windows 凭据管理器（DPAPI 按当前用户加密）、macOS 和 iOS 钥匙串，服务名取 `tauri.conf.json` 的 `identifier`（`com.posvdm.sprig`），由 `secret::init` 在启动时设置；Android 用 Keystore 中的 AES 密钥加密，见 [`docs/mobile.md`](../docs/mobile.md#秘密存储) |
| `Info.ios.plist` | 出包时由 Tauri CLI 合并进 iOS 应用的 `Info.plist`。写明相机的用途，缺少时在选图菜单里点「拍照」，系统会结束应用。声明界面只有中文，缺少时选图菜单、键盘上方的按钮等系统界面显示英文 |
| `android/MainActivity.kt` | 安卓的主 Activity，在旧版 WebView 上让网页避开系统栏和软键盘，处理按返回离开应用和 Activity 重建，并在选图后把图片的副本交给网页。由 `scripts/android-activity.mjs` 装进生成的工程，见 [`docs/mobile.md`](../docs/mobile.md#其他平台差异) |
| `capabilities/android.json` | 只对安卓生效，开放监听系统返回键的两个命令 |
| `capabilities/default.json` | 主窗口权限，只开放 `http:default`，地址限定为 HTTPS 和回环 HTTP |
| `src/platform/index.ts` | `createPlatform()`：Tauri 中用 `tauri.ts`，浏览器中用 `browser.ts` |
| `src/platform/net.ts` | 所有请求共用的检查：只允许 HTTPS 或 `127.0.0.1`、`localhost` 的 HTTP，拒绝内嵌用户名或密码的 URL，`redirect: 'error'`，拒绝 `3xx`；对 `204`、`205` 空响应取消空流并构造 `body` 为 `null` 的 `Response`，保留状态码和响应头；请求和读取响应体出错时，取消抛 `AbortError`，其他错误换成不含地址和请求内容的 `TypeError`。返回的 `Response` 经过包装，`url` 为空 |

命令出错时只返回笼统描述，不带键名、值或路径。

### 图片命令

| 命令 | 作用 |
| --- | --- |
| `image_list`、`image_has` | 列出本机图片的 id 和字节数，检查有没有某一张 |
| `image_put`、`image_remove` | 保存（内容是 Base64）和删除 |
| `image_send`、`image_cancel` | 发送正文里有图片的请求，或取消它。正文由网页给出文字和图片 id，响应的状态、响应头和正文经 `Channel` 逐段返回 |
| `image_receive` | 下载一张图片，核对 SHA-256 后保存 |

- 图片 id 只能是 64 位小写十六进制加 `.jpg`、`.png`、`.webp` 或 `.gif`，规则与 `src/images.ts` 的 `isImageId` 相同，因此文件路径不会超出图片目录。
- 写入时先写临时文件再改名，中途退出不会留下残缺的图片。启动时删除剩下的临时文件。
- `sprig-image` 协议的地址由 `convertFileSrc` 生成，在 Windows 和安卓上是 `http://sprig-image.localhost/<id>`，其他平台是 `sprig-image://localhost/<id>`。CSP 的 `img-src` 要同时放行两种写法。

## 桌面端单实例

- `src-tauri/Cargo.toml` 仅在桌面目标（`windows`、`macos`、`linux`）引入 `tauri-plugin-single-instance = "2"`；Android 和 iOS 不包含该依赖。
- 每个实例都在内存中持有整库并整库写回 `sprig.db`，并发运行会用旧快照覆盖另一实例的新消息，因此按应用标识（`identifier`）互斥。正式版标识为 `com.posvdm.sprig`，测试版使用 `com.posvdm.sprig.e2etest`，两者数据目录和互斥标识彼此隔离。
- `src/lib.rs` 在 `#[cfg(desktop)]` 下最先注册单实例插件。第二个同标识进程在插件 `setup` 阶段通知已有实例后直接退出，不创建窗口也不打开数据库；已有实例的回调调用 `focus_main_window` 对主窗口执行显示、取消最小化并聚焦。

## 平台差异

- Tauri：普通数据存 SQLite，秘密存系统安全存储（凭据管理器、钥匙串或 Android Keystore）。请求走原生 HTTP，不受 CORS 限制；`maxRedirections: 0`，响应体流式读取，`AbortSignal` 可取消请求和读取。正文里有图片的请求由 `image_send` 发出，行为相同。
- 浏览器（`npm run dev` 直接打开）：普通数据存 `localStorage`（键前缀 `sprig:`），图片存 Cache Storage，秘密只存内存，刷新后需重新填写。请求受 CORS 限制。

## 安全设置

- CSP 在 `tauri.conf.json` 的 `app.security.csp` 中设置：脚本只允许本应用，`connect-src` 只允许 IPC，外部请求必须经原生 HTTP。
- 原生 HTTP 的地址范围在 `capabilities/default.json` 中设置。scope 中任何一条规则解析失败都会让全部原生请求失败；`http://[::1]:*` 不是合法的 URL pattern，因此不支持 IPv6 回环地址。
- 回环 HTTP 只允许 `127.0.0.1` 和 `localhost`。这条规则在 `capabilities/default.json`、`src-tauri/src/images.rs`（`request`）、`src/platform/net.ts`、`src/engine/net.ts`（`checkUrl`）、`src/app/library.ts`（`isLoopback`）和 `src/sync/dav.ts`（`isLoopbackHost`）中各写了一次，修改时需同步更新六处。`images.rs` 直接使用 `reqwest`，不受 `capabilities/default.json` 限制。前端四处校验同时拒绝内嵌用户名或密码的 URL。

## 构建

本机 Rust 工具链放在被忽略的 `.tooling/rust/`（可用环境变量 `SPRIG_TOOLING` 指向别处），用 `scripts/native-env.sh` 临时设置 `RUSTUP_HOME`、`CARGO_HOME`、`CARGO_TARGET_DIR`（默认 `.tooling/rust/target`）和 `CARGO_BUILD_JOBS=2`，不修改系统环境。

```bash
source scripts/native-env.sh
cargo test --manifest-path src-tauri/Cargo.toml   # SQLite 存储、图片和 Android 秘密文件读写的测试
npm run tauri dev                                  # 开发窗口
npm run tauri build -- --no-bundle                 # 只构建发布版 EXE
npm run tauri build                                # 发布版 EXE 和 NSIS 安装包
```

两种 `tauri build` 都先执行 `beforeBuildCommand`（`npm run build`），再把 `dist/` 打包进 EXE。发布版 EXE 位于 `$CARGO_TARGET_DIR/release/sprig.exe`，NSIS 安装包位于 `$CARGO_TARGET_DIR/release/bundle/nsis/`。生成安装包时 Tauri 会在 EXE 中写入安装包类型，所以安装包里的 EXE 与 `--no-bundle` 构建的 EXE 字节不同。

安装包按当前用户安装，缺少 WebView2 时下载引导程序安装。第一次生成安装包时，Tauri 从 GitHub 下载 NSIS 和 `nsis_tauri_utils` 到 `%LOCALAPPDATA%\tauri\`，校验哈希后使用，之后复用。

## 原生窗口测试

`tests/native/` 用隔离的测试版驱动真实的 WebView2 窗口，不读写正式版的数据和凭据：

- 测试版只改应用标识：`npm run tauri build -- --no-bundle --config '{"identifier":"com.posvdm.sprig.e2etest"}'`。数据目录、WebView2 数据、凭据的服务名以及单实例互斥标识都随标识变为 `com.posvdm.sprig.e2etest`。构建后把 `sprig.exe` 复制出来再测，之后重新构建正式版，因为两者共用 `$CARGO_TARGET_DIR`。
- `tests/native/fake.mjs` 在 `127.0.0.1:18431` 提供 OpenAI 兼容的假接口（Key 为 `sk-loopback-e2e-0000`）。提问带图片时，回复里写出收到的图片内容 SHA-256 的前 12 位。
- `tests/native/native.mjs` 用环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9339` 启动测试版，通过 `playwright-core` 的 `connectOverCDP` 操作窗口。运行前需先手动启动 `fake.mjs`。它从空数据开始配置服务商和助手，覆盖流式对话、编辑、重试、并排显示和「设为上下文」、出错重试、取消、写作模式（回复只显示正文，不显示工具明细和内部错误）、深色主题、图片的显示和发送、WebDAV 同步和同步密码、图片的上传、清理和重新下载，并三次启动应用，检查重启后的数据、凭据和生成中关闭的恢复。WebDAV 由脚本用 `tests/e2e/mock-dav.mjs` 启动。结果写入 `<日志目录>/native-results.json`，截图写入 `<截图目录>`；`tests/native/shot-window.ps1` 截取含标题栏的原生窗口。
- `tests/native/single-instance.mjs` 验证桌面端单实例行为，自身负责启动和停止 `fake.mjs`（同样占用端口 `9339` 和 `18431`）。覆盖首次配置与对话、再次启动退出并保持窗口可见、最小化后再次启动还原窗口、连续启动 3 个进程全部退出、后续对话与重启持久化，以及两个进程同时冷启动只保留一个实例。结果写入 `<日志目录>/single-instance-results.json`。
- `tests/native/window-state.ps1` 供 `single-instance.mjs` 查询或最小化主窗口状态（`powershell -NoProfile -ExecutionPolicy Bypass -File tests/native/window-state.ps1 -ProcessId <PID> -Action state|minimize`），输出包含 `title`、`visible`、`minimized`、`foreground`、`foregroundOwner` 的单行 JSON。工作站锁屏时 Windows 会保持锁屏界面在前台（`foregroundOwner` 为 `LockApp`），此时 `single-instance.mjs` 只校验窗口可见且已取消最小化，不校验窗口回到前台。
- `tests/native/secrets.mjs` 用无头 Chromium 模拟另一台设备，检查 WebView2 中来源不符的 Key、密钥冲突、旧版密码的提示和清除，以及聊天记录损坏时的启动保护。脚本自行在临时回环端口启动 Vite、WebDAV 和模型服务，结果写入 `<日志目录>/secrets-results.json`。
- `tests/native/clean-test-data.sh` 删除测试版的数据目录和凭据，只匹配 `com.posvdm.sprig.e2etest`。

三组测试共用测试版标识 `com.posvdm.sprig.e2etest` 和调试端口 `9339`，必须串行运行。功能测试和单实例测试还共用 `18431`。每次切换脚本前，先确认上一次的测试进程与 `fake.mjs` 均已退出，再清理测试数据。只传入以测试标识构建的 EXE。

```bash
# 功能与重启测试（需手动启停 fake.mjs）
bash tests/native/clean-test-data.sh
node tests/native/fake.mjs /tmp/sprig-fake.log &
node tests/native/native.mjs <测试版 exe> <截图目录> <日志目录>

# 单实例测试（停止上面的 fake.mjs 并清理后串行运行，脚本自带 fake.mjs 启停）
bash tests/native/clean-test-data.sh
node tests/native/single-instance.mjs <测试版 exe> <日志目录>

# 凭据与启动保护测试
bash tests/native/clean-test-data.sh
node tests/native/secrets.mjs <测试版 exe> <截图目录> <日志目录>
```

测试只在 Windows 上运行，测试结束后再次执行 `bash tests/native/clean-test-data.sh` 清理。

## 图标

应用图标是一枝樱花：米白色（`#FFF6E6`）圆角方形底上，棕色枝杈开一朵粉色五瓣花，垂下一片绿叶。

| 文件 | 来源 | 用途 |
| --- | --- | --- |
| `icons/source.png`（1024）、`icons/icon.png`（512）、`icons/128x128@2x.png`（256）、`icons/128x128.png`、`icons/64x64.png`、`icons/32x32.png`、`icons/icon.ico`、`icons/icon.icns` | 设计稿导出的原图，原样提交 | `tauri.conf.json` 的 `bundle.icon` 列出 32、128、128@2x、`icon.icns` 和 `icon.ico`，Windows 主程序用 `icon.ico`，macOS 用 `icon.icns`。`bundle.windows.nsis` 的 `installerIcon` 和 `uninstallerIcon` 分别指定安装程序和卸载程序使用同一份 `icon.ico`。所有 PNG 也是生成脚本的输入 |
| `icons/sizes/20x20.png`、`40x40.png`、`48x48.png`、`96x96.png` | 设计稿导出的原图 | 只供生成脚本使用 |
| `icons/ios/`、`icons/android/` | `scripts/native-icon.mjs` 生成 | 移动端图标 |

### 生成移动端图标

```bash
node scripts/native-icon.mjs           # 重新生成 icons/ios/ 和 icons/android/
node scripts/native-icon.mjs --check   # 检查已提交的移动端图标与生成结果一致（XML 不计行尾）
```

脚本只用 Node.js 内置模块，只读取原图，不改写 `icons/` 根目录和 `icons/sizes/`。目标尺寸有同尺寸的原图时直接使用，否则从 `source.png` 用盒式滤波缩小。输出的 PNG 不含元数据，重复运行结果逐字节相同。

- iOS：18 个文件，文件名与 tauri-cli 模板 `AppIcon.appiconset/Contents.json` 一致。原图铺在 `#FFF6E6` 底上，四角补满底色，存为不带 Alpha 通道的 RGB PNG。圆角由系统蒙版裁出，图标边缘只有一层底色。
- Android，每个密度（`mdpi` 到 `xxxhdpi`）三个 PNG：
  - `ic_launcher.png`（48dp）：原图缩小，保留透明圆角，供 Android 8.0 以下使用。
  - `ic_launcher_foreground.png`（108dp）：自适应图标的前景层。原图连同底色缩到 66dp 放在正中，四周补 `#FFF6E6`。图案离中心最远约 32dp，落在系统保证可见的直径 66dp 圆内，圆形、方圆、水滴等蒙版都不会裁到图案；超出 33dp 时脚本报错。
  - `ic_launcher_round.png`（48dp）：直径 44dp 的圆，内容与圆形蒙版下的自适应图标相同。
- `mipmap-anydpi-v26/ic_launcher.xml` 和 `ic_launcher_round.xml` 以 `@color/ic_launcher_background`（`values/ic_launcher_background.xml`，`#FFF6E6`）为背景层。前景层不透明，与背景层同色：原图只有合成后的位图，抠成透明前景会在图案边缘留下米白色描边。

更换图标时，用设计稿导出的文件替换 `icons/` 根目录的原图和 `icons/sizes/`，再运行生成脚本。`npx tauri icon` 会用 `source.png` 重新缩放并覆盖根目录的原图和 `icon.ico`、`icon.icns`，因此不使用。

### 移动端工程中的图标

`npx tauri android init` 和 `npx tauri ios init` 按 tauri-cli 模板生成 `gen/android/` 和 `gen/apple/`，其中是 Tauri 的默认图标，不读取 `icons/android/` 和 `icons/ios/`。init 之后、出包之前运行：

```bash
node scripts/native-icon.mjs --install android   # 复制到 gen/android/app/src/main/res/
node scripts/native-icon.mjs --install ios       # 复制到 gen/apple/Assets.xcassets/AppIcon.appiconset/
```

- Android：复制 15 个 PNG、`mipmap-anydpi-v26/` 的两个 XML 和 `values/ic_launcher_background.xml`，不改动工程中的其他资源。模板的 `AndroidManifest.xml` 用 `android:icon="@mipmap/ic_launcher"`，Android 8.0 及以上读取 `mipmap-anydpi-v26/ic_launcher.xml`。
- iOS：先核对 `Contents.json` 列出的 18 个文件名和像素尺寸与 `icons/ios/` 一致，再复制 PNG，不改 `Contents.json`。
- 找不到生成的工程、缺少图标、`Contents.json` 不一致、工程中已有同名颜色 `ic_launcher_background`，或清单不用 `@mipmap/ic_launcher` 时，脚本报错退出。复制后逐字节核对，可重复运行。
- 升级 `@tauri-apps/cli` 后，核对模板中的 AppIcon 文件名和 Android 清单的图标设置是否变化。
