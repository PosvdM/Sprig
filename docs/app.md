# 应用外壳

`src/main.tsx` 挂载 `src/app/App.tsx`。外壳创建平台和引擎，载入选中的界面，提供设置窗口和同步调度。两个界面只通过 `ViewProps` 与外壳交互。

## 启动流程

1. `createPlatform()` 创建平台，`createEngine(platform)` 创建引擎。
2. 创建 `SyncController`（`src/app/sync.ts`），读取本机同步设置；开启自动同步时立即同步一次。
3. 按界面偏好载入 `src/opus/index.tsx` 或 `src/neon/index.tsx`。两者由 `import.meta.glob` 拆成独立的 chunk，只下载选中的一个。

引擎快照、界面偏好、系统深色模式和同步状态都通过 `useSyncExternalStore` 订阅。

## 界面偏好

偏好保存在 `localStorage` 的 `sprig:prefs` 键，只属于当前设备，不进入同步数据。

| 字段 | 取值 | 默认 |
| --- | --- | --- |
| `ui` | `opus`（设置中显示为「素笺」）、`neon`（显示为「霓光」） | `opus` |
| `theme` | `light`、`dark`、`system` | `system` |

URL 参数 `?ui=opus` 或 `?ui=neon` 只覆盖当前页面的界面，不写入偏好。外壳在 `<html>` 上设置 `data-theme`、`data-ui` 和 `color-scheme`。

## 设置窗口

`ViewProps.settings(tab)` 打开 `src/app/Settings.tsx`，标签页与 `Tab` 类型一一对应：

- `models`：服务商的增删改、拉取或手填模型、填写 API Key。Key 只通过 `engine.setKey` / `engine.hasKey` 读写。接口地址只接受 HTTPS 或本机回环地址的 HTTP。
- `assistants`：助手的增删改和复制，可切换普通对话和 Gemini 模式，选择服务商、模型、预设，设置温度和最大输出 tokens。
- `presets`：Gemini 预设的增删改、复制和恢复默认。「恢复默认」用 `defaultPreset()` 的内容替换各字段，保留 id 和名称。
- `sync`：WebDAV 设置、自动同步开关和同步状态。
- `appearance`：界面风格和主题。

列表只显示 `deleted` 不为真的行。删除操作保存一条 `deleted: true` 的墓碑，`updated` 由引擎刷新。

## 同步调度

同步设置分开存储，都不进入 `Library`：

| 名称 | 存储 | 内容 |
| --- | --- | --- |
| `sync:settings` | `platform.set` | `{ url, username, auto }` |
| `sync:password` | `platform.setSecret` | WebDAV 密码 |
| `sync:passphrase` | `platform.setSecret` | 可选的同步密码 |

`SyncController` 把 `pickLibrary(snapshot)` 的五个字段交给 `syncDav`，再把结果交给 `engine.applyLibrary`。调度规则：

- 自动同步开启时，启动、页面回到前台、回复生成完毕（`busy` 由真变假）和服务商、助手、预设变化后触发。配置变化防抖 3 秒，生成完毕后延迟 1.5 秒。
- 同一时间只运行一次同步，期间的请求合并为一次后续同步。
- 引擎忙碌时不同步，等生成完毕后再运行。上传期间引擎开始生成导致 `applyLibrary` 被拒时，同样等生成完毕后重试。
- `applyLibrary` 引起的快照变化不算配置修改，避免同步触发同步。
- 同步出错后自动触发暂停 1 分钟，手动同步不受影响。

## 演示入口

开发服务器上打开 `?demo=1` 时，`src/app/demo.ts` 用内存平台创建引擎，并载入 `src/example.ts` 的样例。演示不读写真实数据和密钥，不联网，同步不可用。该入口受 `import.meta.env.DEV` 限制，不会进入生产构建。

## 测试

`src/app/sync.test.ts` 用内存平台和引擎替身测试同步调度和地址校验：

```sh
npx vitest run src/app
```
