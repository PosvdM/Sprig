# Sprig 端到端集成测试

`tests/e2e/` 包含浏览器端到端测试脚本、本地回环模拟服务与浏览器启动辅助模块。测试通过真实 Vite 应用首页（不启用 `?demo=1`）、无头 Chromium 与本地回环服务验证核心交互路径，不依赖本机个人数据或外部网络。

## 文件结构

| 文件 | 职责 |
| --- | --- |
| `tests/e2e/sprig.e2e.test.mjs` | 核心端到端测试用例（配置、对话、分支、取消、涩涩模式、双外观重载与表单回归，使用 Node 内置 `node:test`） |
| `tests/e2e/provider-keys.test.mjs` | 双会话 API Key 来源变更端到端测试（两个隔离浏览器上下文经本地内存 WebDAV 同步，验证来源不符提示、清除旧 Key、重同步取回与 HTTP `204` 覆盖写入） |
| `tests/e2e/sync-settings.test.mjs` | 同步设置、密钥冲突提示、切换目录、旧版密码处理，以及 WebDAV 地址换算和创建 `sprig` 文件夹 |
| `tests/e2e/chat-width.test.mjs` | 通过外观滑块调整横屏宽度，检查两套界面的实际宽度与本机偏好。 |
| `tests/e2e/chat-ux.test.mjs` | 在两套界面中检查话题选模、键盘选模、拉取期间的草稿、思考等级的继承与覆盖、能力变化后的选择、请求参数、重载恢复、单次重答、分支操作、助手编辑、等待状态与横竖屏布局。 |
| `tests/e2e/chat-views.test.mjs` | 在两套界面中检查悬停显示发送时间、编辑回复、并排对比与「设为上下文」、删除确认，以及涩涩模式的正文流式显示。 |
| `tests/e2e/cache-views.test.mjs` | 在两套界面中检查回复时间旁的缓存命中率（数值、边界、「缓存 —」）、与时间一起悬停显现、并排卡片各自显示和 390px 窄屏不溢出；经本地模拟服务检查 SSE 尾帧、非流式 JSON 与 `prompt_cache_hit_tokens`、`stream_options` 被拒后的兼容重发、涩涩模式三次请求按 token 总数加权、缺一次 `usage` 时显示「缓存 —」、重答独立记录与重载后保留。 |
| `tests/e2e/compare-toolbar.test.mjs` | 在两套界面中检查对比区顶部的「上下文 ‹ 1/3 ›」：位于顶部右端并在横滑时可见、编号只定位不改上下文、箭头和版本列表切换上下文、方向键浏览卡片、出错版本可查看、生成中禁用切换；以及卡片内和单条回复不显示切换器、提问切换器仍在操作栏末尾、390px 窄屏的顶栏、超长模型名、操作栏和回到底部按钮。还检查 Opus 对比区按钮和删除确认框按钮的计算样式、从长话题切到空话题后回底按钮不残留，以及 Neon 向上滚动约 150px 时显示回底按钮、不遮正文、点击后恢复跟随。Neon 在桌面和 390px 窄屏下滚到顶部后删除早期消息或切到短分支，检查回底按钮隐藏并恢复跟随，长对话中仍不强制跳到底部。 |
| `tests/e2e/unanswered-question.test.mjs` | 在两套界面中检查末尾未回答的提问：删除唯一回答后不请求、草稿和提问保留、没有助手卡片、显示「重新回答」和提示且 390px 窄屏不溢出；「重新回答」不复制提问、选中新回答、生成期间不重复请求且请求不含已删回答；直接发送新提问成为同级版本、原提问可切回重答；编辑后切回原提问重答并续写时请求带完整的上下文。 |
| `tests/e2e/document-prefix.test.mjs` | 检查前置提示词的保存、重载、复制和恢复默认，以及涩涩模式三轮 9 次请求中前置提示词的位置和消息前缀。 |
| `tests/e2e/mock-openai.mjs` | 本地回环 OpenAI 兼容服务（`GET /v1/models`、流式 SSE 与非流式 JSON `POST /v1/chat/completions`、可选的 `usage` 尾帧和拒绝 `stream_options` 的 400 响应、请求记录与中止检测） |
| `tests/e2e/vite-server.mjs` | 在回环地址 `127.0.0.1` 启动与关闭项目 Vite 开发服务器（默认端口 `1532`，支持传入临时端口或 `SPRIG_E2E_PORT`） |
| `tests/e2e/browser.mjs` | 解析 Chromium 可执行文件，创建临时隔离上下文并拦截所有非回环外部请求 |

## 运行前提

- Node.js 24 及以上版本（仓库根目录已安装依赖，包含 `vite` 与 `playwright-core`）。
- 本机存在可用的 Chromium、Chrome 或 Edge 可执行文件。
- 端口占用：
  - `sprig.e2e.test.mjs` 默认占用 `127.0.0.1:1532`（Vite，可通过 `SPRIG_E2E_PORT` 修改）与一个系统分配的空闲回环端口（模拟模型服务）。
  - `provider-keys.test.mjs` 为 Vite、内存 WebDAV 服务和两个模拟模型服务全部申请操作系统分配的临时空闲回环端口，不占用 `1532`。
- Vite 双 UI 预热：`sprig.e2e.test.mjs` 在 `before` 钩子中使用一次性的隔离上下文依次打开 `Opus` 与 `Neon` 首页，将预热等待超时放宽至 120 秒以完成冷启动依赖预构建和模块转换，同时校验无外部请求和页面异常；各正式用例中的 `networkidle` 等待与断言保持不变。

## 运行命令

在仓库根目录分别运行各组测试。

```sh
node --test --test-concurrency=1 tests/e2e/sprig.e2e.test.mjs
node --test --test-concurrency=1 tests/e2e/provider-keys.test.mjs
node --test --test-concurrency=1 tests/e2e/sync-settings.test.mjs
```

也可以用一条命令串行运行全部测试。

```sh
node --test --test-concurrency=1 tests/e2e/*.test.mjs
```

如需单独运行某一条用例，可附加 `--test-name-pattern`：

```sh
node --test --test-concurrency=1 --test-name-pattern="涩涩" tests/e2e/sprig.e2e.test.mjs
```

## 环境变量

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `SPRIG_E2E_BROWSER` | 指定 Chromium/Chrome 可执行文件路径（优先级最高） | 未设置时依次检查 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`、`CHROME_PATH`、`playwright-core` 默认路径、Playwright 本地缓存目录与系统浏览器 |
| `SPRIG_SHOT_DIR` | `chat-ux.test.mjs`、`chat-views.test.mjs`、`cache-views.test.mjs` 和 `compare-toolbar.test.mjs` 保存验收截图的目录，建议使用被忽略的 `artifacts/` 下的目录 | 未设置时不截图 |
| `SPRIG_E2E_PORT` | 使用 `startViteServer()` 默认参数时的 Vite 监听端口（`provider-keys.test.mjs` 和 `sync-settings.test.mjs` 始终使用临时空闲端口） | `1532` |

## 覆盖范围

### `sprig.e2e.test.mjs`

1. **配置、流式对话、编辑分叉与重试**：在真实首页通过「设置」弹窗新建本地回环服务商与助手，完成流式多轮对话，编辑历史用户消息生成分叉、重试助手回复并切换版本，断言每次请求体仅包含当前活动路径，且携带 `Authorization: Bearer` 请求头。
2. **中途取消生成**：在流式回复尚未结束时点击停止按钮，断言页面保留已接收片段并标记「已停止」、底层 HTTP 流被中止，且下一轮请求上下文跳过已取消轮次。
3. **涩涩模式三段工具往返与假成功拦截**：切换到「涩涩」，验证 `read_document` → `write_document` → `OK` 完整三段请求体与工具返回值，气泡只呈现写入正文，不显示工具明细、模式标签和 `OK`。第 2 轮回放的首轮读取结果与第 1 轮发送的相同，请求以上一轮最后一次请求的消息为前缀，第 2 轮自己的读取结果只含 `request`。验证「读后直接回 OK」「跳过读取直接回 OK」「写入空白正文」三类假成功均报错且不将 `OK` 渲染为正文。
4. **页面重载与双外观（桌面与窄屏）**：验证页面重载后本地数据与分支版本恢复、内存密钥清空后的 `API Key` 报错提示、重填 Key 后「保存 Key」与「拉取模型」走通 `GET /v1/models`；在「Opus」与「Neon」两种外观的桌面端与 `390×844` 窄屏视口下验证分支切换、话题抽屉、分支树抽屉、模式切换、流式对话、重载持久化及无横向溢出。
5. **设置表单脏状态回归**：验证新建模型服务商点击「保存」并提示「已保存」后，「拉取模型」按钮立即变为可用并可拉取 `/v1/models`。

### `provider-keys.test.mjs`

- **来源不符的旧 API Key 提示、清除与重新同步**：用两个隔离浏览器上下文分别模拟设备 A 和设备 B，通过本地内存 WebDAV 服务（新建 PUT 返回 `201`，覆盖已有文件的 PUT 返回 `204 No Content`，支持 `If-None-Match` 与 `If-Match`）与两个回环模型列表服务同步。
- 验证设备 A 迁移服务商地址并上传新 Key 后，设备 B 填入同步密码同步时，同步页给出仅列出迁移服务商名称的来源不符警告（不显示未迁移服务商、不泄露 Key 或 UUID，且不显示全部同步成功）。
- 点击“打开「模型服务」”后，验证页面提示旧 Key 属于原地址，点击「清除 Key」不会影响其他服务商的 Key。再次同步后，验证客户端取回了新地址的云端 Key，同步页显示成功，且「拉取模型」只向新地址发送新 Key。
- 断言覆盖已有文件的 PUT 至少两次收到 HTTP `204` 并正常完成、除 `secrets.v1.json` 外的 WebDAV 文件不含 API Key 明文。
- 保持「模型服务」页打开时，验证同源后台路径更新保留未保存的 API Key 与模型输入；异源后台地址变更即时更新 Key 不匹配提示、清空面向旧来源输入的 Key 并禁用提交；清除旧 Key 后由后台同步取回云端 Key 时提示即时恢复为已保存。
- 验证已有服务商地址为空或无效时禁用 API Key 输入并提示先填写有效地址，恢复地址并遇后台异源同步后不跨来源绑定；验证已有服务商先填 Key 再主动改为异源地址时清空旧 Key（先改合法地址再填 Key 可正常保存）；验证修改名称等脏草稿遇后台异源更新后点击「保存」，只将 Key 绑定到草稿原地址而不发往远端新地址。

### `sync-settings.test.mjs`

- 两个隔离会话在回环 WebDAV 上制造 API Key 冲突，检查冲突和错误同步密码的提示。重载后只编辑目录时，原提示保持可见。保存新目录后，原提示立即消失，无需发起同步。
- 浏览器版只在内存中保存密码。测试通过开发服务器注入缺少目标标记的旧版密码，检查客户端不会自动发送旧密码，并验证重填提示和清除操作。系统凭据存储由[原生窗口测试](../../src-tauri/README.md#原生窗口测试)覆盖。
- 注入可控的 `sync:settings` 读取失败与损坏内容，验证读失败时同步页隐藏表单和保存按钮并提供「重试读取」、存储恢复后（含后台先重读成功）回填真实设置且不误删密码、主动留空关闭正常清除密码，以及损坏设置仍允许重新配置。
- 让内存 WebDAV 按目录检查写入（写入不存在的目录回复 `409`，`MKCOL` 只建一级），验证[地址换算与同步文件夹](../../docs/sync.md)：填父目录时输入框不显示 `sprig/`、粘贴带 `sprig/` 的地址不重复追加，同步时只用 `MKCOL` 创建 `sprig` 这一级；旧版本保存的其他名称目录原样显示和使用，不创建也不访问其中的 `sprig/`；父目录不存在时提示检查地址，不创建父目录。

## 网络与数据隔离

- 浏览器启动时使用无头模式与独立临时上下文，不读取用户浏览器配置目录。
- 上下文路由层拦截并中止所有非回环主机（`127.0.0.1`、`localhost`、`[::1]`）的网络请求，并在每条用例及预热结束时断言被拦截外部请求列表与页面未捕获异常均为空。
