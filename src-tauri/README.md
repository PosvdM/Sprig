# Sprig 原生壳

`src-tauri/` 是 Sprig 的 Tauri 2 原生壳，桌面端和移动端共用，前端平台适配在 `src/platform/`。移动端的平台适配和出包步骤见 [`docs/mobile.md`](../docs/mobile.md)。

## 模块

| 路径 | 职责 |
| --- | --- |
| `src/lib.rs` | 注册 `tauri-plugin-http` 和命令 `kv_get`、`kv_set`、`secret_get`、`secret_set` |
| `src/store.rs` | 普通数据：应用数据目录下的 `sprig.db`，表 `kv(name TEXT PRIMARY KEY, value TEXT)` |
| `src/secret.rs`、`src/secret/sealed_files.rs` | 秘密：Windows 凭据管理器（DPAPI 按当前用户加密）、macOS 和 iOS 钥匙串，服务名取 `tauri.conf.json` 的 `identifier`（`com.posvdm.sprig`），由 `secret::init` 在启动时设置；Android 用 Keystore 中的 AES 密钥加密，见 [`docs/mobile.md`](../docs/mobile.md#秘密存储) |
| `capabilities/default.json` | 主窗口权限，只开放 `http:default`，地址限定为 HTTPS 和回环 HTTP |
| `src/platform/index.ts` | `createPlatform()`：Tauri 中用 `tauri.ts`，浏览器中用 `browser.ts` |
| `src/platform/net.ts` | 所有请求共用的检查：只允许 HTTPS 或 `127.0.0.1`、`localhost` 的 HTTP，`redirect: 'error'`，拒绝 3xx；请求和读取响应体出错时，取消抛 `AbortError`，其他错误换成不含地址和请求内容的 `TypeError`。返回的 `Response` 经过包装，`url` 为空 |

命令出错时只返回笼统描述，不带键名、值或路径。

## 平台差异

- Tauri：普通数据存 SQLite，秘密存系统安全存储（凭据管理器、钥匙串或 Android Keystore）。请求走原生 HTTP，不受 CORS 限制；`maxRedirections: 0`，响应体流式读取，`AbortSignal` 可取消请求和读取。
- 浏览器（`npm run dev` 直接打开）：普通数据存 `localStorage`（键前缀 `sprig:`），秘密只存内存，刷新后需重新填写。请求受 CORS 限制。

## 安全设置

- CSP 在 `tauri.conf.json` 的 `app.security.csp` 中设置：脚本只允许本应用，`connect-src` 只允许 IPC，外部请求必须经原生 HTTP。
- 原生 HTTP 的地址范围在 `capabilities/default.json` 中设置。scope 中任何一条规则解析失败都会让全部原生请求失败；`http://[::1]:*` 不是合法的 URL pattern，因此不支持 IPv6 回环地址。
- 回环 HTTP 只允许 `127.0.0.1` 和 `localhost`。这条规则在 `capabilities/default.json`、`src/platform/net.ts`、`src/engine/net.ts`（`checkUrl`）和 `src/app/library.ts`（`isLoopback`，设置表单的校验）中各写了一次，修改时同步修改四处。`src/sync/dav.ts` 的校验更宽，多出的地址由 `src/platform/net.ts` 拒绝。

## 构建

本机 Rust 工具链放在被忽略的 `.tooling/rust/`（可用环境变量 `SPRIG_TOOLING` 指向别处），用 `scripts/native-env.sh` 临时设置 `RUSTUP_HOME`、`CARGO_HOME`、`CARGO_TARGET_DIR`（默认 `.tooling/rust/target`）和 `CARGO_BUILD_JOBS=2`，不修改系统环境。

```bash
source scripts/native-env.sh
cargo test --manifest-path src-tauri/Cargo.toml   # SQLite 存储和 Android 秘密文件读写的测试
npm run tauri dev                                  # 开发窗口
npm run tauri build -- --no-bundle                 # 只构建发布版 EXE
npm run tauri build                                # 发布版 EXE 和 NSIS 安装包
```

两种 `tauri build` 都先执行 `beforeBuildCommand`（`npm run build`），再把 `dist/` 打包进 EXE。发布版 EXE 位于 `$CARGO_TARGET_DIR/release/sprig.exe`，NSIS 安装包位于 `$CARGO_TARGET_DIR/release/bundle/nsis/`。生成安装包时 Tauri 会在 EXE 中写入安装包类型，所以安装包里的 EXE 与 `--no-bundle` 构建的 EXE 字节不同。

安装包按当前用户安装，缺少 WebView2 时下载引导程序安装。第一次生成安装包时，Tauri 从 GitHub 下载 NSIS 和 `nsis_tauri_utils` 到 `%LOCALAPPDATA%\tauri\`，校验哈希后使用，之后复用。

## 原生窗口测试

`tests/native/` 用隔离的测试版驱动真实的 WebView2 窗口，不读写正式版的数据和凭据：

- 测试版只改应用标识：`npm run tauri build -- --no-bundle --config '{"identifier":"com.posvdm.sprig.e2etest"}'`。数据目录、WebView2 数据和凭据的服务名都随标识变为 `com.posvdm.sprig.e2etest`。构建后把 `sprig.exe` 复制出来再测，之后重新构建正式版，因为两者共用 `$CARGO_TARGET_DIR`。
- `tests/native/fake.mjs` 在 `127.0.0.1:18431` 提供 OpenAI 兼容的假接口（Key 为 `sk-loopback-e2e-0000`），在 `127.0.0.1:18432` 提供只支持 GET 和 PUT 的 WebDAV（用户 `e2e`、密码 `dav-pass`）。
- `tests/native/native.mjs` 用环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9339` 启动测试版，通过 `playwright-core` 的 `connectOverCDP` 操作窗口。它从空数据开始配置服务商和助手，覆盖流式对话、编辑和重试、出错重试、取消、Gemini 模式、两种界面、WebDAV 同步和同步密码，并三次启动应用，检查重启后的数据、凭据和生成中关闭的恢复。结果写入 `<logDir>/native-results.json`，截图写入 `<shotDir>`；`tests/native/shot-window.ps1` 截取含标题栏的原生窗口。
- `tests/native/clean-test-data.sh` 删除测试版的数据目录和凭据，只匹配 `com.posvdm.sprig.e2etest`。

```bash
bash tests/native/clean-test-data.sh
node tests/native/fake.mjs /tmp/sprig-fake.log &
node tests/native/native.mjs <测试版 exe> <截图目录> <日志目录>
```

测试只在 Windows 上运行，测试结束后停止 `fake.mjs` 并再次执行清理脚本。

## 图标

`icons/source.png` 由 `scripts/native-icon.mjs` 生成，其他尺寸由 `npx tauri icon src-tauri/icons/source.png` 生成。
