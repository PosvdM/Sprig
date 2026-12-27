# 移动端构建

Sprig 的移动端与桌面端共用 `src-tauri/` 的 Tauri 2 壳和同一套前端，目标是 Android 手机、平板、折叠屏和 iPhone、iPad。本文写移动端的平台适配、已验证的范围和出包步骤；桌面端构建见 [`src-tauri/README.md`](../src-tauri/README.md)。

## 平台适配

### 秘密存储

秘密（API Key、WebDAV 密码和同步密码）由 `src-tauri/src/secret.rs` 存进各平台的系统安全存储，不写入 `sprig.db`，也没有明文降级。前端通过命令 `secret_get`、`secret_set` 读写，各平台的接口和出错时的返回相同。

| 平台 | 存储位置 | 依赖 |
| --- | --- | --- |
| Windows | 凭据管理器，DPAPI 按当前用户加密 | `keyring`（`windows-native`） |
| macOS、iOS | 钥匙串，服务名 `com.posvdm.sprig` | `keyring`（`apple-native`） |
| Android | Android Keystore 中的 AES-256 密钥加密，密文存应用私有目录 | `jni`、`ndk-context` |

Android 上的秘密由 Keystore 中的密钥加密后存为文件：

- Keystore 中保存一把不可导出的 AES-256 密钥，别名 `com.posvdm.sprig.secret`。应用不要求 StrongBox 或其他安全硬件，密钥是否由硬件保管取决于设备。
- 每个秘密用 `AES/GCM/NoPadding` 加密，IV 由 Keystore 随机生成，键名作为附加认证数据，因此密文文件不能互换。
- 密文存在 `Context.getNoBackupFilesDir()` 下的 `sprig-secrets/`，每个键一个文件，文件名是键名 UTF-8 字节的十六进制，键名最长 120 字节。文件格式为版本 `1`、IV 长度、IV 和 GCM 密文。
- 该目录不参与系统备份。Keystore 密钥不随备份或换机迁移，迁移过去的密文无法解密；换机后 API Key 需要重新填写，或输入同步密码从远端恢复。
- Rust 通过 JNI 调用 Keystore 和 `javax.crypto.Cipher`。JavaVM 和 Application Context 来自 `ndk_context`，由 tao 在 Activity 创建时初始化。不需要额外的 Android 权限。

读写的副作用由 `src-tauri/src/secret/sealed_files.rs` 决定，该文件有单元测试：

- `secret_get` 只读。没有对应的密文文件时返回 `null`，不访问密钥；有密文但 Keystore 中没有可用的密钥，或密文解不开时，返回错误，不新建密钥，也不删除文件。
- `secret_set` 只写入或删除自己键名对应的文件，删除时不访问密钥。只有在密钥别名不存在时才新建密钥；别名存在但取不到密钥时返回错误，不替换它。
- 密钥丢失后（如系统清除了 Keystore），已有的密文读取时一直返回错误，重新保存该项后恢复。

iOS 的钥匙串条目只属于签名时的 Team ID。用另一个 Apple ID 或证书重新签名后，原来的条目读不到，需要重新填写 API Key 或从同步恢复。

### 选择图片

「添加图片」按钮打开系统的选图界面，只列出 JPEG、PNG、WebP 和 GIF（`IMAGE_ACCEPT`，`src/images.ts`）。图片的存储和发送见 [`app.md`](app.md#图片)。

- 安卓的选图界面里没有拍照选项。它交出的文件由系统临时生成，每次打开都可能重新生成，修改时间随之改变。WebView 发现修改时间和选中时不同，就不让网页读取，一次选几张时经常这样。因此 `src-tauri/android/MainActivity.kt` 先把选中的图片复制到缓存目录的 `picked/`，再把副本交给网页，只保留最近两次选择的副本。超过 20 MB 的图片网页不收，不复制。
- iOS 弹出系统菜单，可以从照片图库选择、拍照或选取文件。图库里的 JPEG 和 PNG 原样交给网页。HEIC 照片先由系统转成 JPEG，因为按钮只列出了上述格式。标准接口和 Windows 上的 WebView 都不支持 HEIC，所以没有列出它。
- 在 iOS 的菜单里直接拍的照片由 WebKit 按 0.8 的质量存成 JPEG，不带拍摄信息，网页改不了。需要原图时，先用相机应用拍好，再从图库选择。

### 其他平台差异

- 普通数据和桌面端一样存在应用数据目录的 `sprig.db`，`rusqlite` 的 `bundled` 特性随应用编译 SQLite。
- 原生 HTTP（`tauri-plugin-http`）和 `capabilities/default.json` 的地址范围在各平台相同。
- 安卓的系统返回键由 Tauri 的 `back-button` 事件通知页面，监听它的权限在 `capabilities/android.json` 中，只对安卓生效。应用监听期间系统不处理返回键，所以只在有浮层、设置或侧栏打开时监听。没有用 WebView 的后退历史代替：`canGoBack()` 会跳过未经点按就添加的条目，右滑拉出侧栏时没有点按。
- 没有层打开时按返回，应用退到后台，进程不结束。Android 12 起，从桌面打开的应用由系统这样处理，其他情况下系统会结束 Activity。Activity 结束后 Tauri 会退出进程，正在生成的回复随之中断，退出途中重新打开应用还会崩溃，因此 `src-tauri/android/MainActivity.kt` 让这些情况同样退到后台。
- 换壁纸配色、字号或导航方式后，系统会重建 Activity，网页也重新加载。Tauri 处理返回键的插件只登记在启动时的 Activity 上，`MainActivity.kt` 给重建后的 Activity 再装一次。
- 安卓上内容铺满全屏，状态栏、导航栏和软键盘都会盖在网页上。139 起的 WebView 用 `safe-area-inset` 和可视区域[告诉网页](https://developer.android.com/develop/ui/views/layout/webapps/understand-window-insets)要避开多少。更早的不处理键盘，136 以前的还只报告刘海，不报告状态栏和导航栏。在 139 以前的 WebView 上，`src-tauri/android/MainActivity.kt` 因此把网页缩到系统栏和键盘以内。
- iOS 的 WKWebView 收到键盘通知后会把整个页面往上推，网页要等 `visualViewport` 的事件才知道推了多少。iOS 27 上这个事件来得晚，其间输入框停在屏幕上方。因此 `src-tauri/src/keyboard.rs` 不让 WKWebView 收到键盘通知，自己监听后用 `sprig:keyboard` 事件把键盘盖住的高度告诉网页，网页的大小和位置始终不变。iPad 的浮动键盘不算盖住。
- iOS 的安全区由网页用 `env(safe-area-inset-*)` 避开，`keyboard.rs` 关掉了 WKWebView 的自动调整，否则 iOS 18 上页面会比屏幕矮一截，底部露出黑边。
- `tauri android init` 生成的工程用模板里的 `MainActivity.kt`，init 后要运行 `node scripts/android-activity.mjs` 替换。生成的文件与脚本记下的模板不同时，脚本报错，不替换。
- 桌面端单实例插件（`tauri-plugin-single-instance`）只在桌面目标启用，Android 和 iOS 不引入该依赖。
- `tauri.conf.json` 的窗口尺寸只对桌面端生效。`bundle.targets` 只列了 `nsis`，移动端打包不读取它。
- `npm run dev` 固定监听 `127.0.0.1:1420`。在 iPhone、iPad 真机上运行 `tauri ios dev` 时，开发服务器需要监听 Tauri CLI 通过 `TAURI_DEV_HOST` 给出的局域网地址，目前的脚本不支持；出包不受影响。
- 移动端图标在 `src-tauri/icons/android/` 和 `src-tauri/icons/ios/`，由 `scripts/native-icon.mjs` 生成。`tauri android init`、`tauri ios init` 生成的工程带 Tauri 默认图标，init 后要运行 `node scripts/native-icon.mjs --install android` 或 `--install ios` 替换，见 [`src-tauri/README.md` 的“图标”](../src-tauri/README.md#图标)。

## 已验证的范围

本仓库的开发机是 Windows，没有安装 Android SDK、NDK，也没有 macOS 和 Xcode，本机只做了单元测试和 Rust 类型检查。安卓和 iOS 上的行为在 GitHub Actions 的模拟器里检查过，用到的工作流和脚本不在仓库中。用发布密钥签名的 ARM64 APK 和未签名的 IPA 已用 GitHub Actions 出过包并在下载后核对，结果见 [`packaging.md` 的“验证状态”](packaging.md#验证状态)，没有在真机上逐项验证。

| 检查 | 结果 |
| --- | --- |
| Windows 上的 `cargo test --manifest-path src-tauri/Cargo.toml`，包括 `sealed_files` 用假 Keystore 的读写测试 | 通过 |
| `secret.rs` 和 `secret/sealed_files.rs` 单独编译，`#![deny(warnings)]`，目标 `aarch64-linux-android`、`aarch64-apple-ios`、`x86_64-pc-windows-msvc` | 通过 |
| 整个 `src-tauri` 对 `aarch64-linux-android`、`aarch64-apple-ios` 执行 `cargo check --lib`，C 依赖用 zig 临时代替 | 通过，无警告 |
| 在 Windows 上用 Playwright 附带的 WebKit（Safari 18.4 和 27.2）打开网页：选择模型的窗口在手机、平板和电脑的 6 种屏幕尺寸下的位置，手机和平板还检查了键盘弹出时 | 通过 |
| x86_64 调试包在模拟器上运行，API 34、35、36、36.1、37.0 和 37.2，系统自带的 WebView 为 113 到 149：返回键逐层关闭，退到后台后重新打开，系统重建 Activity 后的返回键，右滑拉出话题列表，底部面板往下拖关闭，连点「删除消息」和确认框的「取消」，软键盘弹出时输入框、底部面板和设置窗口的位置，横屏和三键导航，秘密的写入、重启后读取和删除 | 通过 |
| 同上，API 34、36.1 和 37.2：选择模型的窗口在竖屏和横屏弹出键盘时的位置，键盘弹出时点一次模型或「取消」是否生效，往下拖关闭，有没保存的修改时按返回，重命名时直接点另一个话题 | 通过 |
| 同上，屏幕改成平板尺寸（800×1280 dp），API 34、36.1 和 37.2：空话题里搜索模型时浮层的位置，选择模型的窗口弹出键盘时的位置 | 通过 |
| 同上，手势导航下没有层打开时从屏幕左侧起手右滑 | 从 2dp、20dp 处起手是系统返回，从 40dp 及更靠右处起手拉出话题列表 |
| 同上，API 34 和 37.2：在系统的选图界面一次选两张和三张，选完后清掉系统的文件缓存再读取，模型收到的 JPEG 和 PNG 与原文件相同（只清空拍摄地点），发送一张 19.5 MB 的图片，看大图时放大和按返回关闭，重启后图片仍在 | 通过 |
| 同上，API 34 到 37.2：看大图时反复左右滑动 | API 35 及以上基本都能换页，松手前手指几乎停住时偶尔退回原来那张。API 34（WebView 113）上约三分之一会退回，原因见表后 |
| x86_64 发布包（经 R8 压缩，用临时密钥签名）在模拟器上运行，API 34 和 37.2：启动，返回键，系统重建 Activity，软键盘，填写 API Key 后重启仍在 | 通过 |
| arm64 模拟器包在 iPhone 模拟器（iOS 18.6、26.5 和 27.2）和 iPad 模拟器（27.2）上运行：打字、换成表情键盘、转屏、切到后台再回来时输入框的位置，底部面板、浮层、设置窗口、消息编辑框和重命名输入框的位置，iPad 的浮动键盘，右滑拉出和左滑收回话题列表 | iPhone 竖屏和 iPad 通过，没有检查把浮动键盘拖回底部 |
| 同上，iPhone 横屏。27.2 以前的模拟器横屏时键盘仍按竖屏显示，只在 27.2 上检查过 | 正在输入的文字、模型搜索框和设置里的输入框看得见。顶部安全区仍是竖屏的高度，占去了地方，发送按钮只露出一部分。横屏时点字号小于 16px 的输入框，iOS 会放大页面，收起键盘后不恢复 |
| 同上，iPhone（iOS 18.6 和 27.2）：选择模型的窗口在弹出键盘时的位置，键盘弹出时点模型，往下拖关闭，有没保存的修改时返回，重命名时直接点另一个话题，点一次是否切换话题，模型没写正文时显示它的原话 | 通过。选择模型的窗口在横屏时的位置只在 27.2 上检查过 |
| 同上，iPhone（iOS 18.6 和 27.2）：从照片图库选 PNG、JPEG 和 HEIC 各一张。模型收到的 PNG 和 JPEG 与原文件相同（只清空拍摄地点），HEIC 转成同样尺寸的 JPEG。看大图时滑动、放大和转屏，重启后图片仍在 | 通过 |

安卓的 WebView 121 及更早的版本把一批触摸里最早的时间当成最新位置的时间。界面越卡，一批里的触摸越多，算出的滑动方向可能与手指相反，看大图时就退回原来那张。122 起修好。模拟器用软件渲染，一帧约 50 毫秒，所以经常出现。用跟踪记录里的触摸按同样的算法复算，结果与 WebView 一致，再按 60 到 120 Hz 的屏幕推算，不掉帧时匀速滑动不会算反。改样式和减少重绘都没有用，界面没有为此做特别处理。

没有 NDK 和 Xcode 时，整包检查用 zig 代替 C 编译器：把 `CC_<目标>`、`CXX_<目标>`、`AR_<目标>` 指向包装脚本，脚本去掉 `--target` 参数后调用 `zig cc`、`zig c++` 和 `zig ar`，Android 用 `-target aarch64-linux-musl`，iOS 用 `-target aarch64-macos`。iOS 还要设置 `CRATE_CC_NO_DEFAULTS=1`，并把 `SDKROOT` 指向任意空目录，否则 `cc` 会调用 `xcrun` 查找 iOS SDK。zig 只是临时代替 NDK 和 Xcode 的 C 编译器，编译出的 C 目标文件不能链接或出包。这项检查只确认 Rust 代码能针对两个平台通过类型检查，不能代替出包和真机验证。`tauri::generate_context!` 要求 `dist/` 存在，检查前先执行 `npm run build`。

以下事项仍需在真机上确认：

- Android：硬件 Keystore 的密钥生成和加解密，模拟器的 Keystore 由软件实现。可在真机上填写 API Key、退出应用后重新打开，确认 Key 仍在；再清除应用数据，确认 Key 消失且应用不报错。
- iOS：钥匙串读写，以及重新签名后读不到旧条目时的表现。
- iPhone：点「添加图片」后选择拍照。模拟器没有相机，菜单里没有这一项。
- 触屏：右滑拉出话题列表时是否跟手，以及 iOS 上从屏幕左缘起手时与系统手势的配合、慢速右滑时正文会不会跟着上下滚动。浏览器模拟的触摸不会触发系统手势，也测不出 iOS 的滚动时机。
- iOS：软键盘弹出和收起时界面是否及时跟上，以及使用中文输入法和实体键盘时输入框的位置。模拟器里只试过英文键盘和表情键盘。
- iPhone：横屏时顶部安全区的高度。模拟器转到横屏后仍是竖屏的值，真机是否一样还不清楚。
- iPad：分屏和台前调度时输入框的位置。只在收到键盘通知时计算键盘盖住的高度，键盘弹出后移动窗口或改变窗口大小，如果系统不再通知，位置可能不对。

## 生成 APK

需要在 Windows 上安装以下工具。它们都要接受 Android SDK 的许可协议，由开发者本人安装和同意：

- Android Studio，或 Android SDK Command-line Tools。用 SDK Manager 安装 Platform（版本与 `tauri android init` 生成工程的 `compileSdk` 一致；`compileSdk = 37` 对应 `Android SDK Platform 37.0`，包名 `platforms;android-37.0`）、Platform-Tools、Build-Tools、NDK（Side by side，28 或更高，满足 16 KB 页大小要求）。
- JDK 17 或更高。Android Studio 自带的 `jbr` 可直接使用。
- Rust 的 Android 目标：`rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`。只给真机出包时 `aarch64-linux-android` 就够了。

在 Git Bash 中设置环境变量（路径按实际安装位置修改；`@tauri-apps/cli` 2.9 起会自动查找 SDK 和 NDK，找不到时再设置）：

```bash
source scripts/native-env.sh
export JAVA_HOME="C:/Program Files/Android/Android Studio/jbr"
export ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"
export NDK_HOME="$ANDROID_HOME/ndk/<版本号>"
```

生成 Android 工程并出包：

```bash
npm ci
npx tauri android init                              # 生成 src-tauri/gen/android/
node scripts/native-icon.mjs --install android      # 换上应用图标
node scripts/android-activity.mjs                   # 换上 src-tauri/android/MainActivity.kt
npx tauri android build --apk --target aarch64      # 发布版，未签名
```

未签名的发布版 APK 位于 `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`，不能直接安装。自用时有两种签名方式：

- 用 Build-Tools 中的 `apksigner` 手动签名：先用 JDK 的 `keytool -genkey -v -keystore sprig.jks -keyalg RSA -keysize 2048 -validity 10000 -alias sprig` 生成自己的签名密钥，再依次执行 `zipalign -P 16 -f 4 app-universal-release-unsigned.apk aligned.apk`（`-P 16` 把未压缩的 `.so` 按 16 KB 对齐，需要 Build-Tools 35 或更高） 和 `apksigner sign --ks sprig.jks --out sprig.apk aligned.apk`。
- 按 [Tauri 的 Android 签名说明](https://v2.tauri.app/distribute/sign/android/) 在 `src-tauri/gen/android/keystore.properties` 写入密钥位置，并在 `app/build.gradle.kts` 的 release 构建类型中引用，之后 `tauri android build` 直接输出已签名的 `app-universal-release.apk`。

签名密钥和 `keystore.properties` 不提交到仓库。之后的版本必须用同一把密钥签名，否则无法覆盖安装，只能卸载重装，本机数据（包括 Keystore 中的密钥）随之删除。发布的 APK 由 GitHub Actions 用项目的发布密钥签名，自行签名的 APK 不能覆盖安装发布版。

`npx tauri android build --apk --debug` 输出用调试密钥签名的 `.../apk/universal/debug/app-universal-debug.apk`，可直接安装，但 Rust 部分未优化，只适合调试。

本机没有 NDK 时，可以用手动触发的 GitHub Actions 流程出 ARM64 APK。流程在单独的 job 中用 `android-signing` 环境里的发布密钥签名，见 [`packaging.md` 的“Android APK”](packaging.md#android-apk)。Fork 的仓库要建同名环境并配置自己的密钥，再修改流程中的别名和证书指纹。

## 生成可自签名的 IPA

iOS 出包只能在 macOS 上用 Xcode 完成，Windows 上无法生成 IPA。需要：

- 一台 macOS 设备，安装 Xcode 和 CocoaPods（`brew install cocoapods`）。
- Rust 目标：`rustup target add aarch64-apple-ios aarch64-apple-ios-sim`。
- Apple ID。免费的 Personal Team 可以给自己的设备签名，描述文件 7 天后过期，需要重新签名安装；付费的 Apple Developer Program 描述文件有效期一年。

步骤：

```bash
npm ci
npx tauri ios init                                    # 生成 src-tauri/gen/apple/
node scripts/native-icon.mjs --install ios            # 换上应用图标
APPLE_DEVELOPMENT_TEAM=<Team ID> npx tauri ios build --export-method debugging
```

IPA 位于 `src-tauri/gen/apple/build/arm64/`。`debugging` 导出的 IPA 只能安装到描述文件中登记过的设备。

没有 Mac 时，可以用手动触发的 GitHub Actions 流程在 macOS runner 上出未签名的 IPA，再在 Windows 上用 Sideloadly、AltStore 等工具以自己的 Apple ID 签名安装，见 [`packaging.md`](packaging.md)。
