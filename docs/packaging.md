# 手动出包

`.github/workflows/package.yml` 是只能手动触发的 GitHub Actions 出包流程，供开发者自用，用于本机缺少 Android SDK 或 Xcode 时出包。每次运行只构建选中的一个平台，产物和 SHA-256 校验文件存为保留一天的 artifact，不发布 Release。本机出包步骤见 [`mobile.md`](mobile.md) 和 [`src-tauri/README.md`](../src-tauri/README.md)。

## 验证状态

iOS 和 macOS 已在公开仓库的标准 runner 上用本流程出过包，Android 还没有成功出过包。

| 平台 | 结果 |
| --- | --- |
| `ios-ipa` | 2026-12-18 从提交 `6d3d476` 出包，用时约 6 分钟，全部步骤通过。环境为 `macos-15-arm64` 镜像 20261215.0602、Xcode 16.4、iPhoneOS 18.5 SDK、rustc 1.100.1；XcodeGen 和 `libimobiledevice` 未预装，由流程用 Homebrew 安装。下载的 IPA 与校验文件一致，`Info.plist` 中 `DTPlatformName` 为 `iphoneos`，`UIDeviceFamily` 为 `[1,2]`，可执行文件只含 `arm64` 且没有代码签名加载命令，`.app` 中没有 `_CodeSignature` 和 `embedded.mobileprovision` |
| `macos-dmg` | 2026-12-18 从提交 `6d3d476` 出包，用时约 6 分钟，全部步骤通过，环境同上。构建日志显示 Tauri 以身份 `-` 签名 `.app` 并跳过公证。下载的 DMG 与校验文件一致，其中 HFS+ 卷内的可执行文件只含 `arm64`，CodeDirectory 带 adhoc 和 hardened runtime 标志，不含证书；DMG 本身没有签名 |
| `android-apk` | 2026-12-18 从提交 `6d3d476` 的运行在“Install compile SDK platform”步骤失败，原因是 SDK 仓库中没有 `platforms;android-37`。安装步骤按下文 [Android APK](#android-apk) 的规则选择包名，这一步之后的 Gradle 构建和核对步骤还没有在 GitHub 上运行过 |

上表中下载后的检查在 Windows 上完成：用 `sha256sum -c` 核对校验文件，解析 `Info.plist`、Mach-O 头部和代码签名数据，没有运行或安装产物，也没有在真机上验证。DMG 的检查没有挂载镜像，按卷内容找到可执行文件，再从 runner 日志确认 `codesign --verify --strict` 通过。

流程本身的脚本另做过本地检查：actionlint 1.7.12 配合 shellcheck 检查无报错；用桩命令代替 Tauri CLI、Xcode、Android SDK、`codesign`、`hdiutil` 等工具按步骤执行三个平台的脚本时，缺少产物、文件名不符、多出文件、多出 ABI 或架构、已签名、设备族不含 iPad、签名不是 ad-hoc、NDK 低于 28 时，流程在对应步骤失败。

## 费用

在私有仓库运行会消耗账户的 Actions 分钟额度，artifact 占用存储额度。macOS runner 的分钟单价高于 Linux runner，iOS 和 macOS 每次从头编译 Rust，耗时较长。超出免费额度后是扣费还是停止运行，取决于账户的预算和支出上限设置，运行前在仓库所有者的 Billing 页面确认，计费规则以 [GitHub 的说明](https://docs.github.com/en/billing/concepts/product-billing/github-actions) 为准。公开仓库使用标准 runner 不计费。

## 运行和下载

GitHub 只为默认分支上存在的工作流文件提供手动触发入口，因此 `package.yml` 要先合入默认分支；运行时可以选择其他分支。

1. 在仓库的 Actions 页面选择 `Package`，点击 `Run workflow`，选择分支和 `platform`，或执行 `gh workflow run package.yml --ref <分支> -f platform=android-apk`。
2. 运行结束后，在运行页面下载 artifact，或执行 `gh run download <运行 ID>`。artifact 一天后删除。
3. 解压后先核对校验和：Linux 和 Git Bash 用 `sha256sum -c <文件>.sha256`，macOS 用 `shasum -a 256 -c <文件>.sha256`，PowerShell 用 `Get-FileHash <文件>` 与校验文件中的值比较。

同一分支对同一平台再次触发时，正在运行的上一次会被取消；不同平台可以同时运行。

## 平台和产物

`platform` 的取值、使用的 runner 和产物如下。文件名中的产品名和版本号取自 `src-tauri/tauri.conf.json` 的 `productName` 和 `version`。

| `platform` | runner | 超时 | 产物 | 签名 |
| --- | --- | --- | --- | --- |
| `android-apk` | `ubuntu-24.04` | 60 分钟 | `Sprig_<版本>_android_arm64_unsigned.apk` | 未签名 |
| `ios-ipa` | `macos-15`（Apple Silicon） | 90 分钟 | `Sprig_<版本>_ios_arm64_unsigned.ipa` | 未签名 |
| `macos-dmg` | `macos-15`（Apple Silicon） | 60 分钟 | `Sprig_<版本>_macos_aarch64_adhoc.dmg` | `.app` 为 ad-hoc 签名，DMG 本身未签名，未公证 |

每个产物附带同名的 `.sha256` 文件，格式与 `sha256sum` 的输出相同。artifact 名为 `sprig-<platform>-<运行序号>`。核对步骤找不到预期的产物，或产物不符合下文的条件时，流程失败，不上传任何文件。

### Android APK

- JDK 用 runner 预装的 JDK 17（`JAVA_HOME_17_X64`），Android SDK 用预装的 `ANDROID_HOME`，NDK 用 `ANDROID_NDK_LATEST_HOME`，版本低于 28 时失败。
- Rust 只安装 `aarch64-linux-android` 目标，`tauri android init` 带 `--skip-targets-install`，不安装其他三个 Android 目标。
- `src-tauri/gen/android/` 不在仓库中，每次运行由 `npx tauri android init --ci` 生成。之后读取生成的 `app/build.gradle.kts` 中的 `compileSdk`（`@tauri-apps/cli` 2.13.1 的模板为 37，使用 AGP 9.5.2），对应的 SDK Platform 未预装时用 `sdkmanager` 安装。
- API 37 起 SDK Platform 的包名带次版本号，没有 `platforms;android-37`，AGP 把整数 `compileSdk = 37` 对应到 `platforms;android-37.0`。因此 `compileSdk` 为 37 或更高时安装 `platforms;android-<N>.0`，36 及以下安装 `platforms;android-<N>`。`compileSdk` 不是整数赋值（如 `release(37) { minorApiLevel = 1 }`）时，该步骤失败，需要同步修改。`ubuntu-24.04` 镜像 20261129.29 已预装 `android-37.0`。
- 出包命令为 `npx tauri android build --ci --apk --target aarch64`。release 构建类型没有签名配置，产物是 `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`。
- 核对条件：该目录下只有这一个 APK；APK 内只有 `arm64-v8a` 一种 ABI，且包含 `lib/arm64-v8a/libsprig_lib.so`；`META-INF/` 下没有 v1 签名文件，`apksigner verify` 不通过。

APK 下载后在本地用自己保留的固定密钥签名，步骤见 [`mobile.md` 的“生成 APK”](mobile.md#生成-apk)。签名需要 Build-Tools 中的 `zipalign` 和 `apksigner`，不需要 NDK。

### iPhone 和 iPad IPA

- 使用 runner 默认选中的 Xcode，先确认机器是 Apple Silicon 且能找到 iPhoneOS SDK。
- `xcodegen` 未安装时用 Homebrew 安装。`npx tauri ios init --ci` 还会用 Homebrew 或 gem 安装缺少的 `libimobiledevice` 和 CocoaPods；流程设置了 `HOMEBREW_NO_AUTO_UPDATE`，安装时不更新 Homebrew 本身。
- Rust 只安装 `aarch64-apple-ios` 目标，出包命令为 `npx tauri ios build --ci --no-sign --target aarch64`。`--no-sign` 时 Tauri CLI 跳过 Xcode 的签名和导出，把 xcarchive 中的 `.app` 打包为 `src-tauri/gen/apple/build/arm64/Sprig.ipa`，不需要 Team ID 或证书。
- Tauri CLI 用 XcodeGen 生成 Xcode 工程，XcodeGen 的 iOS 预设把 `TARGETED_DEVICE_FAMILY` 设为 `1,2`，应用同时支持 iPhone 和 iPad。
- 核对条件：该目录下只有这一个 IPA；`Payload/Sprig.app/Info.plist` 的 `DTPlatformName` 为 `iphoneos`，`UIDeviceFamily` 为 `[1,2]`；可执行文件只含 `arm64`；`.app` 中没有 `_CodeSignature` 和 `embedded.mobileprovision`。

IPA 下载后在 Windows 上用 Sideloadly、AltStore 等工具以自己的 Apple ID 签名安装。钥匙串条目随签名的 Team ID 变化，见 [`mobile.md` 的“秘密存储”](mobile.md#秘密存储)。

### Apple Silicon DMG

- 出包命令为 `npx tauri build --ci --target aarch64-apple-darwin --bundles dmg`。`--bundles dmg` 覆盖 `tauri.conf.json` 中只列了 `nsis` 的 `bundle.targets`。
- 构建步骤设置 `APPLE_SIGNING_IDENTITY=-`，Tauri 用 ad-hoc 签名 `.app`（启用 hardened runtime），不签 DMG。没有公证凭据，Tauri 跳过公证。
- GitHub Actions 设置了 `CI=true`，Tauri 调用 `bundle_dmg.sh` 时加 `--skip-jenkins`，不通过 Finder 设置 DMG 窗口布局，因此不需要图形界面的自动化权限。
- 产物为 `src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/Sprig_<版本>_aarch64.dmg`。核对条件：该目录下只有这一个 DMG；挂载后 `Sprig.app` 通过 `codesign --verify --strict`，签名类型为 `adhoc`，可执行文件只含 `arm64`。

DMG 未公证，从浏览器下载后 Gatekeeper 会阻止打开。把 `Sprig.app` 拖进“应用程序”后，在“系统设置 > 隐私与安全性”中选择仍要打开，或执行 `xattr -dr com.apple.quarantine /Applications/Sprig.app`。ad-hoc 签名每次构建都不同，更新后第一次读取秘密时，系统可能询问是否允许访问钥匙串条目。

## 安全约束

- 只响应 `workflow_dispatch`，不随推送或 PR 触发。
- `GITHUB_TOKEN` 的权限只有 `contents: read`；`actions/checkout` 设置 `persist-credentials: false`，后续步骤拿不到仓库凭据。
- 不读取 Secrets，不使用签名证书、密钥库或公证凭据。
- 不使用缓存：`actions/setup-node` 设置 `package-manager-cache: false`，Rust 也不缓存，每次从头构建。
- `uses:` 只用 GitHub 官方的 `actions/checkout`、`actions/setup-node` 和 `actions/upload-artifact`，固定到发行版的 commit，行尾注释写版本号。升级时同时修改 commit 和注释。
- `run` 脚本中不直接展开 `${{ }}` 表达式，上一步的输出通过环境变量传入。
- 只上传暂存目录中的产物和校验文件，artifact 保留一天。

## 修改约定

- 修改 `productName`、`version`、`Cargo.toml` 中的库名 `sprig_lib`，或升级 `@tauri-apps/cli` 后，检查核对步骤中的产物路径和文件名。目前的路径按 `@tauri-apps/cli` 2.13.1 的源码核对过。
- runner 标签固定为 `ubuntu-24.04` 和 `macos-15`。GitHub 停用这些镜像时改用新的标签，并重新确认 JDK、NDK、Xcode 的环境变量和版本。
