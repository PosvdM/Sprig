# Sprig 端到端集成测试

`tests/e2e/` 目录包含自包含的端到端测试脚本、本地回环测试服务与浏览器启动辅助模块。测试通过真实 Vite 应用首页（不启用 `?demo=1`）、无头 Chromium 与本地回环 OpenAI 兼容服务验证核心交互路径，不依赖本机个人数据或外部网络。

## 文件结构

| 文件 | 职责 |
| --- | --- |
| `tests/e2e/sprig.e2e.test.mjs` | 端到端测试用例（使用 Node 内置 `node:test` 运行器） |
| `tests/e2e/mock-openai.mjs` | 本地回环 OpenAI 兼容服务（`GET /v1/models`、流式 SSE `POST /v1/chat/completions`、请求记录与中止检测） |
| `tests/e2e/vite-server.mjs` | 在 `127.0.0.1:1532` 启动与关闭项目 Vite 开发服务器 |
| `tests/e2e/browser.mjs` | 解析 Chromium 可执行文件，创建临时隔离上下文并拦截所有非回环外部请求 |

## 运行前提

- Node.js 24 及以上版本（仓库根目录已安装依赖，包含 `vite` 与 `playwright-core`）。
- 本机存在可用的 Chromium、Chrome 或 Edge 可执行文件。
- 默认占用回环地址 `127.0.0.1:1532`（Vite）与一个操作系统分配的空闲回环端口（模拟服务），测试结束后自动关闭进程。

## 运行命令

在仓库根目录单工执行测试套件：

```sh
node --test --test-concurrency=1 tests/e2e/sprig.e2e.test.mjs
```

如需单独运行某一条用例，可附加 `--test-name-pattern`：

```sh
node --test --test-concurrency=1 --test-name-pattern="Gemini" tests/e2e/sprig.e2e.test.mjs
```

## 环境变量

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `SPRIG_E2E_BROWSER` | 指定 Chromium/Chrome 可执行文件路径（优先级最高） | 未设置时依次检查 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`、`CHROME_PATH`、`playwright-core` 默认路径、Playwright 本地缓存目录与系统浏览器 |
| `SPRIG_E2E_PORT` | Vite 开发服务器监听的回环端口 | `1532` |

## 覆盖范围

1. **配置、流式对话、编辑分叉与重试**：在真实首页通过「设置」弹窗新建本地回环服务商与助手，点击发送完成流式多轮对话，编辑历史用户消息生成分叉、重试助手回复并切换版本，断言每次请求体仅包含当前活动路径，且携带 `Authorization: Bearer` 请求头。
2. **中途取消生成**：在流式回复尚未结束时点击停止按钮，断言页面保留已接收片段并标记「已停止」、底层 HTTP 流被中止，且下一轮请求上下文跳过已取消轮次。
3. **Gemini 模式三段工具往返与假成功拦截**：切换到「Gemini 模式」，验证 `read_document` → `write_document` → `OK` 完整三段请求体与工具返回值、气泡呈现写入正文而非 `OK`、工具明细展开可读、下一轮上下文携带工具轨迹；验证「读后直接回 OK」「跳过读取直接回 OK」「写入空白正文」三类假成功均报错且不将 `OK` 渲染为正文。
4. **页面重载与双外观（桌面与窄屏）**：验证页面重载后本地数据与分支版本恢复、内存密钥清空后的 `API Key` 报错提示、重填 Key 后「保存 Key」与「拉取模型」走通 `GET /v1/models`；在「素笺」（Opus）与「霓光」（Neon）两种外观的桌面端与 `390×844` 窄屏视口下验证分支切换、话题抽屉、分支树抽屉、模式切换、流式对话、重载持久化及无横向溢出。
5. **设置表单脏状态回归**：验证新建模型服务商点击「保存」并提示「已保存」后，「拉取模型」按钮应立即变为可用并可拉取 `/v1/models`。

## 网络与数据隔离

- 浏览器启动时使用无头模式与独立临时上下文，不读取用户浏览器配置目录。
- 上下文路由层拦截并中止所有非回环主机（`127.0.0.1`、`localhost`、`[::1]`）的网络请求，并在每条用例结束时断言被拦截外部请求列表与页面未捕获异常均为空。
