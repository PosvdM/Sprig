# Sprig

Sprig 是一个轻量的中文 LLM 聊天客户端，连接 OpenAI 兼容的接口，供个人在 Windows、Android 和 iPhone/iPad 上使用。数据保存在本机，可以通过自己的 WebDAV 在设备之间同步。

## 主要功能

- 多个助手和话题，每个助手有自己的服务商、模型、系统提示词和参数。
- 对话分支：编辑提问或重试回复时生成同级版本，可以在版本之间切换，也可以在分支树中查看整个话题。请求只带当前分支的历史。
- 两种对话模式：
  - 普通对话：流式多轮对话。
  - Gemini 模式：每轮由模型先调用 `read_document` 读取本轮要求，再用 `write_document` 写入正文，最后回复 `OK`。聊天气泡显示写入的正文，工具调用的明细可以展开查看。模型没有实际写入正文或顺序不对时，这一轮显示为出错。「Gemini 模式」是工具模式的名称，实际使用的模型由用户填写的模型 ID 决定。
- 两套界面：Opus 和 Neon，在设置的「外观」中切换，只影响当前设备。
- WebDAV 同步：服务商、助手、预设、话题和消息双向合并。API Key 只在填写同步密码后加密同步。

## 安装

目前只有 Windows 版。构建产物有两种：

- `Sprig_<版本>_x64-setup.exe`：NSIS 安装包，安装到当前用户，不需要管理员权限。系统没有 WebView2 运行时的话，安装程序会下载安装。
- `sprig.exe`：免安装的单文件程序，需要系统已有 WebView2 运行时（Windows 10/11 通常已自带）。

Android 和 iOS 版本还不能打包，见[当前限制](#当前限制)。

## 配置

首次启动时，应用里有一个默认的服务商「OpenAI 兼容服务」（地址为 `https://api.openai.com/v1`，没有 API Key）和一个没有选择模型的「通用助手」。在「设置」中依次完成：

1. 「模型服务」：添加服务商，填写接口地址和 API Key，然后点「拉取模型」或手动填写模型 ID。
2. 「助手」：为助手选择服务商、模型和模式。选 Gemini 模式时还要选择「Gemini 预设」。
3. 「同步」（可选）：填写 WebDAV 地址、用户名和密码。如需在设备间同步 API Key，在各设备上填写相同的「同步密码」。

接口地址和 WebDAV 地址只接受 HTTPS，或 `127.0.0.1`、`localhost` 的 HTTP。

## 安全

- API Key、WebDAV 密码和同步密码存在系统的安全存储中：Windows 凭据管理器、Apple 钥匙串，或 Android Keystore 加密的文件。它们不写入普通数据，也不随普通数据同步。
- API Key 与填写时的服务地址绑定。服务商的域名或端口变更后，需要重新填写 Key。
- 同步密码只用于加密上传的 API Key。未填写或与其他设备不一致时，其他数据照常同步，API Key 不同步，云端已有的加密 Key 和本机的 Key 都不改动。同步的其他数据在 WebDAV 上是明文。
- 网络请求不跟随重定向。错误提示只包含 HTTP 状态，不显示服务器返回的内容。

## 当前限制

- Windows 版已在实际的 WebView2 窗口中测试。安装包已能构建，安装和卸载步骤还没有在干净的系统上测试。
- Android 和 iOS 的秘密存储已经实现，并只通过 Rust 类型检查，还没有用目标 SDK 链接、打包或在真机上运行。macOS 未测试。
- 不支持 IPv6 回环地址（`http://[::1]`）。
- 没有自动更新和代码签名。

## 开发

需要 Node 24、npm，构建桌面版还需要 Rust 和 Visual Studio 2022 Build Tools（MSVC）。

```sh
npm ci                      # 安装锁定的依赖
npm run dev                 # 浏览器开发服务器 http://127.0.0.1:1420，?demo=1 打开内存中的演示数据
npm run build               # 类型检查并构建前端
npm test                    # Vitest 单元测试（src/**/*.test.ts）
node --test --test-concurrency=1 tests/e2e/sprig.e2e.test.mjs   # 浏览器端到端测试，不属于 npm test
```

桌面版在 Git Bash 中构建：

```sh
source scripts/native-env.sh                     # 使用项目内的 Rust 工具链
cargo test --manifest-path src-tauri/Cargo.toml  # 原生端测试
npm run tauri dev                                # 开发窗口
npm run tauri build -- --no-bundle               # 只构建 sprig.exe
npm run tauri build                              # sprig.exe 和 NSIS 安装包
```

技术文档：

- [`docs/app.md`](docs/app.md)：应用外壳、设置、同步调度和演示入口。
- [`src-tauri/README.md`](src-tauri/README.md)：原生壳、存储、网络权限、构建，以及 `tests/native/` 的原生窗口测试。
- [`docs/mobile.md`](docs/mobile.md)：移动端适配和出包。
- [`tests/e2e/README.md`](tests/e2e/README.md)：端到端测试。
- 公共接口定义在 `src/contracts.ts`。
