# 手动出包

`.github/workflows/package.yml` 是只能手动触发的 GitHub Actions 出包流程，用于本机缺少 Android SDK 或 Xcode 时出包，发布版的三个平台也用它出包。每次运行只构建选中的一个平台，产物和 SHA-256 校验文件存为保留一天的 artifact，不发布 Release。本机出包步骤见 [`mobile.md`](mobile.md) 和 [`src-tauri/README.md`](../src-tauri/README.md)。

## 发布到 GitHub Releases

在 Release 草稿中指定新的版本号（如 `v0.2.0`）、构建时使用的完整提交 SHA 和发布说明，只上传核验过的四平台 ZIP。压缩包根目录与 ZIP 同名（去掉扩展名），包含五个程序文件和记录相对路径的 `SHA256SUMS`。

在 main 分支手动运行 [Publish release](../.github/workflows/release.yml)，填写版本标签、完整提交 SHA 和本地 ZIP 的 SHA-256。流程使用标准 Ubuntu 运行器，核对草稿、提交和校验值，上传独立下载项，验证 GitHub 返回的全部七个文件摘要后发布。发布需要仓库内容写权限。已有标签会阻止发布。若上传中断，请先核对草稿中已有的文件，流程不会覆盖同名文件。

## 验证状态

2026-12-18 在公开仓库的标准 runner 上为三个平台成功出包，下载的产物与校验文件一致。Android [首次构建](https://github.com/PosvdM/Sprig/actions/runs/50328766057)因找不到 `platforms;android-37` 失败，改用 `platforms;android-37.0` 后[重跑通过](https://github.com/PosvdM/Sprig/actions/runs/50331005718)。Android 的签名流程于 2026-12-21 在 main 上[运行通过](https://github.com/PosvdM/Sprig/actions/runs/50663707177)。下表列出成功的构建。

| 平台 | 提交 | 用时 | 运行环境 | 下载后核对 |
| --- | --- | --- | --- | --- |
| `android-apk` | `c303d56` | 构建约 5 分钟，签名约 15 秒 | `ubuntu-24.04`、JDK 17、NDK 30.0.16248370、预装的 `android-37.0`、rustc 1.100.1；签名用 build-tools 37.0.0 | 只含 `arm64-v8a` 的 `libsprig_lib.so`，存储偏移按 16 KB 对齐；包名 `com.posvdm.sprig`；没有 v1 签名文件；v2 和 v3 签名各有一个签名者，证书 SHA-256 与上文一致，RSA 4096；682 个条目的内容与 `1ba6402` 构建的未签名 APK 相同。`ed740bf` 的未签名包另核对过 ELF 的 LOAD 段按 16 KB 对齐，`minSdkVersion` 24，`targetSdkVersion` 37 |
| `ios-ipa` | `6d3d476` | 约 6 分钟 | `macos-15-arm64` 镜像 20261215.0602.1、Xcode 16.4、iPhoneOS 18.5 SDK、rustc 1.100.1；XcodeGen 和 `libimobiledevice` 未预装，由流程用 Homebrew 安装 | `DTPlatformName` 为 `iphoneos`，`UIDeviceFamily` 为 `[1,2]`，`MinimumOSVersion` 为 15.0；可执行文件只含 `arm64`，没有代码签名加载命令，`.app` 中没有 `_CodeSignature` 和 `embedded.mobileprovision` |
| `macos-dmg` | `6d3d476` | 约 6 分钟 | 同 `ios-ipa` | HFS+ 卷内 `Sprig.app` 的可执行文件只含 `arm64`，CodeDirectory 带 adhoc 和 hardened runtime 标志，不含证书；DMG 本身没有签名。构建日志显示 Tauri 以身份 `-` 签名 `.app` 并跳过公证，核对步骤中 `codesign --verify --strict` 通过 |

下载后的核对在 Windows 上完成：用 `sha256sum -c` 核对校验文件，离线解析 `AndroidManifest.xml`、`Info.plist`、ELF 和 Mach-O 头部以及代码签名数据。DMG 没有挂载，按卷内容找到可执行文件。APK 的签名块用脚本离线解析，按各签名方案分别计算证书 SHA-256。产物没有在设备上安装或运行过；IPA 的签名和 DMG 的 Gatekeeper 处理见下文各平台小节。

调整 SDK Platform 包名后，重新运行 actionlint 1.7.12 和 shellcheck 未发现错误。另用模拟的 SDK 目录和 `sdkmanager` 检查了安装步骤的六种情况。

调整前还用桩命令代替 Tauri CLI、Xcode、Android SDK、`codesign`、`hdiutil` 等工具按步骤执行了三个平台的脚本。缺少产物、文件名不符、多出文件、多出 ABI 或架构、已签名、设备族不含 iPad、签名不是 ad-hoc、NDK 低于 28 时，流程在对应步骤失败。

## 费用

在私有仓库运行会消耗账户的 Actions 分钟额度，artifact 占用存储额度。macOS runner 的分钟单价高于 Linux runner。三个平台都不使用缓存，每次从头编译 Rust，2026-12-18 的运行各用约 6 分钟。超出免费额度后是扣费还是停止运行，取决于账户的预算和支出上限设置，运行前在仓库所有者的 Billing 页面确认，计费规则以 [GitHub 的说明](https://docs.github.com/en/billing/concepts/product-billing/github-actions) 为准。公开仓库使用标准 runner 不计费。

## 运行和下载

GitHub 只为默认分支上存在的工作流文件提供手动触发入口，因此 `package.yml` 要先合入默认分支；运行时可以选择其他分支。Android 的签名 job 只能在签名环境允许的分支上运行，见下文“Android APK”。

1. 在仓库的 Actions 页面选择 `Package`，点击 `Run workflow`，选择分支和 `platform`，或执行 `gh workflow run package.yml --ref <分支> -f platform=android-apk`。
2. 运行结束后，在运行页面下载 artifact，或执行 `gh run download <运行 ID>`。artifact 一天后删除。
3. 解压后先核对校验和：Linux 和 Git Bash 用 `sha256sum -c <文件>.sha256`，macOS 用 `shasum -a 256 -c <文件>.sha256`，PowerShell 用 `Get-FileHash <文件>` 与校验文件中的值比较。

同一分支对同一平台再次触发时，正在运行的上一次会被取消；不同平台可以同时运行。

## 平台和产物

`platform` 的取值、使用的 runner 和产物如下。文件名中的产品名和版本号取自 `src-tauri/tauri.conf.json` 的 `productName` 和 `version`。

| `platform` | runner | 超时 | 产物 | 签名 |
| --- | --- | --- | --- | --- |
| `android-apk` | `ubuntu-24.04`，构建和签名各用一台 | 构建 60 分钟，签名 15 分钟 | `Sprig_<版本>_android_arm64.apk` | 用发布密钥签名（v2 和 v3） |
| `ios-ipa` | `macos-15`（Apple Silicon） | 90 分钟 | `Sprig_<版本>_ios_arm64_unsigned.ipa` | 未签名 |
| `macos-dmg` | `macos-15`（Apple Silicon） | 60 分钟 | `Sprig_<版本>_macos_aarch64_adhoc.dmg` | `.app` 为 ad-hoc 签名，DMG 本身未签名，未公证 |

每个产物附带同名的 `.sha256` 文件，格式与 `sha256sum` 的输出相同。artifact 名为 `sprig-<platform>-<运行序号>`。Android 另有构建 job 传给签名 job 的中间 artifact `sprig-android-apk-unsigned-<运行序号>`，内容是未签名的 APK，不用于安装。核对步骤找不到预期的产物，或产物不符合下文的条件时，流程失败，不上传产物和校验文件。Android 的签名 job 失败时，构建 job 已上传的中间 artifact 仍保留一天。

### Android APK

- JDK 用 runner 预装的 JDK 17（`JAVA_HOME_17_X64`），Android SDK 用预装的 `ANDROID_HOME`，NDK 用 `ANDROID_NDK_LATEST_HOME`，版本低于 28 时失败。
- Rust 只安装 `aarch64-linux-android` 目标，`tauri android init` 带 `--skip-targets-install`，不安装其他三个 Android 目标。
- `src-tauri/gen/android/` 不在仓库中，每次运行由 `npx tauri android init --ci` 生成。之后读取生成的 `app/build.gradle.kts` 中的 `compileSdk`（`@tauri-apps/cli` 2.13.1 的模板为 37，使用 AGP 9.5.2），对应的 SDK Platform 未预装时用 `sdkmanager` 安装。
- API 37 起 SDK Platform 的包名带次版本号，没有 `platforms;android-37`，AGP 把整数 `compileSdk = 37` 对应到 `platforms;android-37.0`。因此 `compileSdk` 为 37 或更高时安装 `platforms;android-<N>.0`，36 及以下安装 `platforms;android-<N>`。`compileSdk` 不是整数赋值（如 `release(37) { minorApiLevel = 1 }`）时，该步骤失败，需要同步修改。本次仅实测了 API 37，`ubuntu-24.04` 镜像 20261129.29.1 已预装 `android-37.0`。升级 `compileSdk` 时需核对 SDK 仓库的实际包名。
- 生成工程后运行 `node scripts/native-icon.mjs --install android`，把模板自带的 Tauri 默认图标换成 `src-tauri/icons/android/` 中的图标，见 [`src-tauri/README.md` 的“图标”](../src-tauri/README.md#图标)。再运行 `node scripts/android-activity.mjs`，把模板的 `MainActivity.kt` 换成 `src-tauri/android/` 中的版本，见 [`mobile.md` 的“其他平台差异”](mobile.md#其他平台差异)。
- 出包命令为 `npx tauri android build --ci --apk --target aarch64`。release 构建类型没有签名配置，产物是 `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`。
- 构建 job 的核对条件：该目录下只有这一个 APK；APK 内只有 `arm64-v8a` 一种 ABI，且包含 `lib/arm64-v8a/libsprig_lib.so`；`META-INF/` 下没有 v1 签名文件，`apksigner verify` 不通过。核对后上传为中间 artifact。
- 签名在单独的 `android-sign` job 中进行。该 job 在新的 runner 上运行，不检出代码、不安装依赖，只下载中间 artifact，用 runner 上版本最高的 Build-Tools 签名。构建时运行的 npm 安装脚本、Cargo 构建脚本和 Gradle 插件因此接触不到密钥。
- 签名步骤先用 `zipalign -P 16 4` 把未压缩的 `.so` 按 16 KB 对齐，再用 `apksigner sign --alignment-preserved` 签名。`minSdkVersion` 为 24，系统从 API 24 起不读 v1 签名，因此流程显式只生成 v2 和 v3。build-tools 37.0.0 的 apksigner 在默认设置下仍会写入 v1 签名文件，并生成 v4 的 `.idsig`。v2 和 v3 的签名块插在条目区和中央目录之间，不改变条目的位置。
- 签名后的核对条件：`zipalign -c -P 16 4` 通过；`META-INF/` 下没有 v1 签名文件；`apksigner verify` 确认使用 v2 方案且只有一个签名者；输出中各签名方案列出的证书 SHA-256 都等于流程中 `SPRIG_ANDROID_CERT_SHA256` 的值。

发布密钥是 PKCS12 格式的 RSA 4096 密钥，别名 `sprig`，证书主体 `CN=Sprig, O=PosvdM`，有效期至 2056 年 12 月。证书 SHA-256 为：

```text
144af06026db0f8e1bcdcd0897a5055c71cd426111f06117a47f91b800f3b85c
```

密钥存在仓库的 `android-signing` 环境（Settings → Environments）的 Secrets 中，缺少任一项时流程失败，不上传已签名的 APK。别名不保密，写在流程的 `SPRIG_ANDROID_KEY_ALIAS` 中：GitHub 会把 Secret 的值从整个 job 的日志中替换为 `***`，把 `sprig` 设为 Secret 会让日志中所有的 `sprig` 都被遮挡。

| Secret | 内容 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | PKCS12 密钥库文件的 Base64 |
| `ANDROID_KEYSTORE_PASSWORD` | 密钥库密码。PKCS12 的密钥密码与库密码相同，也用作密钥密码 |

`android-signing` 环境的部署分支只允许 `main`。在其他分支上运行时，构建 job 照常进行，签名 job 被 GitHub 拒绝；需要在分支上实测签名时，在环境设置中临时加入该分支，测完删除。每次签名会在仓库的 Deployments 中留下一条记录。

密钥库由维护者另行备份，GitHub 不能读回 Secrets 的值。密钥丢失后只能换新密钥，已安装的用户要先卸载旧版本，本机数据随之删除。换密钥时更新两项 Secrets、流程中的 `SPRIG_ANDROID_KEY_ALIAS` 和 `SPRIG_ANDROID_CERT_SHA256`，以及上面的指纹。

安装前可用 `apksigner verify --print-certs <APK>` 核对证书 SHA-256。本地自行出包和签名的步骤见 [`mobile.md` 的“生成 APK”](mobile.md#生成-apk)。

### iPhone 和 iPad IPA

- 使用 runner 默认选中的 Xcode，先确认机器是 Apple Silicon 且能找到 iPhoneOS SDK。
- `xcodegen` 未安装时用 Homebrew 安装。`npx tauri ios init --ci` 还会用 Homebrew 或 gem 安装缺少的 `libimobiledevice` 和 CocoaPods；流程设置了 `HOMEBREW_NO_AUTO_UPDATE`，安装时不更新 Homebrew 本身。
- `npx tauri ios init --ci` 之后运行 `node scripts/native-icon.mjs --install ios`，把模板自带的 Tauri 默认图标换成 `src-tauri/icons/ios/` 中的图标。
- Rust 只安装 `aarch64-apple-ios` 目标，出包命令为 `npx tauri ios build --ci --no-sign --target aarch64`。`--no-sign` 时 Tauri CLI 跳过 Xcode 的签名和导出，把 xcarchive 中的 `.app` 打包为 `src-tauri/gen/apple/build/arm64/Sprig.ipa`，不需要 Team ID 或证书。
- Tauri CLI 用 XcodeGen 生成 Xcode 工程，XcodeGen 的 iOS 预设把 `TARGETED_DEVICE_FAMILY` 设为 `1,2`，应用同时支持 iPhone 和 iPad。
- 核对条件：该目录下只有这一个 IPA；`Payload/Sprig.app/Info.plist` 的 `DTPlatformName` 为 `iphoneos`，`UIDeviceFamily` 为 `[1,2]`；有 `NSCameraUsageDescription`，它来自 `src-tauri/Info.ios.plist`；可执行文件只含 `arm64`；`.app` 中没有 `_CodeSignature` 和 `embedded.mobileprovision`。

IPA 下载后在 Windows 上用 Sideloadly、AltStore 等工具以自己的 Apple ID 签名安装。钥匙串条目随签名的 Team ID 变化，见 [`mobile.md` 的“秘密存储”](mobile.md#秘密存储)。

### Apple Silicon DMG

- 出包命令为 `npx tauri build --ci --target aarch64-apple-darwin --bundles dmg`。`--bundles dmg` 覆盖 `tauri.conf.json` 中只列了 `nsis` 的 `bundle.targets`。
- 构建步骤设置 `APPLE_SIGNING_IDENTITY=-`，Tauri 用 ad-hoc 签名 `.app`（启用 hardened runtime），不签 DMG。没有公证凭据，Tauri 跳过公证。
- GitHub Actions 设置了 `CI=true`，Tauri 调用 `bundle_dmg.sh` 时加 `--skip-jenkins`，不通过 Finder 设置 DMG 窗口布局，因此不需要图形界面的自动化权限。
- 产物为 `src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/Sprig_<版本>_aarch64.dmg`。核对条件：该目录下只有这一个 DMG；挂载后 `Sprig.app` 通过 `codesign --verify --strict`，签名类型为 `adhoc`，可执行文件只含 `arm64`。

应用未公证，从浏览器下载后 Gatekeeper 默认会阻止首次打开。先核实下载来源和校验值，把 `Sprig.app` 拖进“应用程序”并尝试打开。如果系统拦截了应用，可在“系统设置 > 隐私与安全性”中选择“仍要打开”。ad-hoc 签名每次构建都不同，更新后第一次读取秘密时，系统可能询问是否允许访问钥匙串条目。

## 安全约束

- 只响应 `workflow_dispatch`，不随推送或 PR 触发。
- `GITHUB_TOKEN` 的权限只有 `contents: read`；`actions/checkout` 设置 `persist-credentials: false`，后续步骤拿不到仓库凭据。
- 只有 `android-sign` job 的 `Sign APK` 步骤读取 Secrets，该 job 不运行仓库代码和第三方依赖。密钥库解码到 `RUNNER_TEMP` 下权限为 700 的临时目录，步骤结束时删除；密码通过环境变量传给 `apksigner`，不出现在命令行中。iOS 和 macOS 任务不使用签名证书、密钥库或公证凭据。
- 签名 Secrets 存在只允许 `main` 的 `android-signing` 环境中。其他分支上的流程文件，包括推送触发的新流程，都拿不到这些 Secrets。对 main 上流程文件的改动要经过审查。
- 不使用缓存：`actions/setup-node` 设置 `package-manager-cache: false`，Rust 也不缓存，每次从头构建。
- `uses:` 只用 GitHub 官方的 `actions/checkout`、`actions/setup-node`、`actions/upload-artifact` 和 `actions/download-artifact`，固定到发行版的 commit，行尾注释写版本号。升级时同时修改 commit 和注释。
- `run` 脚本中不直接展开 `${{ }}` 表达式，上一步的输出通过环境变量传入。
- 只上传暂存目录中的产物和校验文件，artifact 保留一天。

## 修改约定

- 修改 `productName`、`version`、`Cargo.toml` 中的库名 `sprig_lib`，或升级 `@tauri-apps/cli` 后，检查核对步骤中的产物路径和文件名，以及 `scripts/native-icon.mjs --install` 依赖的模板图标文件名。目前的路径与 `@tauri-apps/cli` 2.13.1 的源码和实际运行时生成的路径一致。
- 升级 `@tauri-apps/cli` 后，安卓的 `MainActivity.kt` 模板如有变化，`scripts/android-activity.mjs` 会报错并输出新模板。把新内容并入 `src-tauri/android/MainActivity.kt`，再更新脚本中的 `TEMPLATE`。修改 `tauri.conf.json` 的 `identifier` 时，两处的包名也要改。
- runner 标签固定为 `ubuntu-24.04` 和 `macos-15`。GitHub 停用这些镜像时改用新的标签，并重新确认 JDK、NDK、Xcode 的环境变量和版本。
