# Sprig

Sprig 是一个轻量的中文 LLM 聊天客户端，连接 OpenAI 兼容的接口，可构建 Windows、macOS、Android 和 iOS/iPadOS 版本。数据保存在本机，可以通过自己的 WebDAV 在设备之间同步。

## 主要功能

- 多个助手和话题，每个助手有自己的服务商、模型、系统提示词和参数。
- 对话分支：编辑提问或重试回复时生成同级版本，可以在版本之间切换，也可以在分支树中查看整个话题。请求只带当前分支的历史。
- 两种对话模式：
  - 普通对话：流式多轮对话。
  - 涩涩模式：每轮由模型先调用 `read_document` 读取本轮要求，再用 `write_document` 写入正文，最后回复 `OK`。聊天气泡显示写入的正文，工具调用的明细可以展开查看。模型没有实际写入正文或顺序不对时，这一轮显示为出错。「涩涩模式」是工具模式的名称，实际使用的模型由用户填写的模型 ID 决定。
- 两套界面：Opus 和 Neon，在设置的「外观」中切换，只影响当前设备。
- WebDAV 同步：服务商、助手、涩涩预设、话题和消息双向合并，以明文保存在 WebDAV 目录中。API Key 只在填写同步密码后单独加密同步。

## 安装

### Windows x64

Windows 版有两种构建产物，均未签名。

- `Sprig_<版本>_x64-setup.exe`：NSIS 安装包，安装到当前用户，不需要管理员权限。若系统未安装 WebView2 运行时，安装程序会自动下载安装。
- `sprig.exe`：免安装的单文件程序，需要系统已有 WebView2 运行时（Windows 10/11 通常已自带）。

### Android、iPhone、iPad 和 Mac

这些平台可通过 [GitHub Actions 手动构建](docs/packaging.md#运行和下载)。下载后先核对随包提供的 SHA-256 校验文件。

- Android ARM64 的 APK 未签名。安装前需[在本地签名](docs/mobile.md#生成-apk)，更新时请使用同一把密钥。
- iPhone 和 iPad 共用一个未签名 IPA。可用自己的 Apple ID 通过 Sideloadly 或 AltStore 签名安装。
- Apple Silicon Mac 使用 DMG。把 `Sprig.app` 拖入“应用程序”。应用采用 ad-hoc 签名，未经公证。从浏览器下载后，macOS 默认会阻止首次打开。核实来源后，可[在系统设置中允许打开](docs/packaging.md#apple-silicon-dmg)。

桌面版再次启动时会唤起已有窗口。

## 配置

首次启动时，应用里有一个默认的服务商「OpenAI 兼容服务」（地址为 `https://api.openai.com/v1`，没有 API Key）和一个没有选择模型的「通用助手」。在「设置」中依次完成：

1. 「模型服务」：添加服务商，填写接口地址和 API Key，然后点「拉取模型」或手动填写模型 ID。
2. 「助手」：为助手选择服务商、模型和模式。选涩涩模式时还要选择「涩涩预设」。
3. 「同步」（可选）：填写已创建的 WebDAV 目录地址、用户名和密码。如需在设备间同步 API Key，在各设备上填写相同的「同步密码」。首次将设备连到已有同步文件的目录时，两端数据会按条目合并；若两端本机已分别保存不同的 API Key，首次同步会保留双方并提示冲突，不会互相覆盖。

接口地址和 WebDAV 地址只接受 HTTPS，或 `127.0.0.1`、`localhost` 的 HTTP，不能在地址中内嵌用户名或密码。

## 安全

- API Key、WebDAV 密码和同步密码存在系统的安全存储中：Windows 凭据管理器、Apple 钥匙串，或 Android Keystore 加密的文件。它们不写入普通数据，也不随普通数据同步。
- 同步的普通数据（服务商、助手、涩涩预设、话题和消息，包含涩涩模式的工具记录）在 WebDAV 上为明文。同步密码只用于加密单独的 API Key 文件。
- API Key 与填写时的服务地址（协议、域名和端口）绑定。服务商的域名或端口变更后，旧 Key 不会发往新地址；需重新填写 Key，或在「模型服务」中点「清除 Key」后再同步取回云端为新地址保存的 Key。WebDAV 密码和同步密码与 WebDAV 的来源和用户名绑定。
- 未填写同步密码或同步密码与云端不一致时，普通数据照常同步，API Key 不同步，云端和本机已有的 Key 都不改动。两端存在不同 Key 且无法判断先后时，双方都会保留并提示冲突。
- 网络请求不跟随重定向。错误提示只包含 HTTP 状态，不显示服务器返回的内容。

## 当前限制

- Windows 版在隔离的 WebView2 测试环境中通过了聊天、重启、凭据和单实例检查。[单实例测试](src-tauri/README.md#原生窗口测试)在工作站锁屏时不检查窗口能否回到前台。正式安装包尚未在干净系统上测试安装和卸载。
- Android、iOS 和 macOS 均已完成[构建与产物检查](docs/packaging.md#验证状态)，尚未在真机上验证安装和运行。
- 本机聊天记录读取失败或无法识别时，应用会停止启动并保留原文件，避免空库覆盖已有数据。
- 同步的普通数据在 WebDAV 上为明文，且需先在服务端创建目标目录。两台设备离线同时修改同一条服务商、助手、预设或话题元数据时，按较新的修改时间保留一份；冲突恢复规则和细节见 [`docs/app.md`](docs/app.md#数据合并与冲突恢复)。
- 不支持 IPv6 回环地址（`http://[::1]`）。
- 应用不支持自动更新。

## 开发

前端开发需要 Node 24 和 npm。构建 Windows 版还需要 Rust 和 Visual Studio 2022 Build Tools（MSVC）。

```sh
npm ci                      # 安装锁定的依赖
npm run dev                 # 浏览器开发服务器 http://127.0.0.1:1420，?demo=1 打开内存中的演示数据
npm run build               # 类型检查并构建前端
npm test                    # Vitest 单元测试（src/**/*.test.ts）
node --test --test-concurrency=1 tests/e2e/sprig.e2e.test.mjs tests/e2e/provider-keys.test.mjs tests/e2e/sync-settings.test.mjs  # 浏览器端到端测试，不属于 npm test
```

在 Windows 上使用 Git Bash 构建桌面版。

```sh
source scripts/native-env.sh                     # 使用项目内的 Rust 工具链
cargo test --manifest-path src-tauri/Cargo.toml  # 原生端测试
npm run tauri dev                                # 开发窗口
npm run tauri build -- --no-bundle               # 只构建 sprig.exe
npm run tauri build                              # sprig.exe 和 NSIS 安装包
```

技术文档：

- [`docs/app.md`](docs/app.md)：应用外壳、引擎约束、设置、数据合并、密钥同步与调度。
- [`src-tauri/README.md`](src-tauri/README.md)：原生壳、存储、单实例、网络权限、构建，以及 `tests/native/` 的原生窗口测试。
- [`docs/mobile.md`](docs/mobile.md)：移动端适配和本机出包。
- [`docs/packaging.md`](docs/packaging.md)：GitHub Actions 手动出包流程。
- [`tests/e2e/README.md`](tests/e2e/README.md)：浏览器端到端测试。
- 公共接口定义在 [`src/contracts.ts`](src/contracts.ts)。
