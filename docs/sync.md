# WebDAV 地址与同步文件夹

本文说明「同步」设置页的 WebDAV 地址怎样换算成实际的同步目录，以及同步目录不存在时怎样创建。同步文件、凭据和并发控制见 [app.md](app.md#webdav-凭据api-key-同步与调度)。

## 地址与实际目录

用户在「WebDAV 地址」中填写存放同步文件的父目录，Sprig 在其中使用名为 `sprig` 的文件夹。`sync:settings` 的 `url` 保存实际目录的绝对地址，同步只使用这个地址。换算由 `src/sync/folder.ts` 和 `src/app/sync.ts` 完成：

| 填写 | 保存的 `url` |
| --- | --- |
| `https://dav.example.com/dav/` 或 `https://dav.example.com/dav` | `https://dav.example.com/dav/sprig/` |
| `https://dav.example.com/dav/sprig/` 或 `https://dav.example.com/dav/sprig` | `https://dav.example.com/dav/sprig/` |
| 留空 | 空，关闭同步 |

- 最后一级已是 `sprig` 的地址原样使用并补上尾斜杠，不会追加第二层。比较区分大小写，`Sprig/` 和 `sprig-data/` 视为父目录。
- 地址只接受 HTTPS 或本机回环地址的 HTTP，不能包含用户名、密码、查询参数或 `#` 片段（`checkSyncAddress`）。
- 地址框显示保存的 `url` 去掉最后的 `sprig/`（`syncInputFromSaved`），所以重新打开设置页时看到的仍是父目录。去掉一级后无法换算回原目录时（如 `.../sprig/sprig/`）显示完整地址。

### 旧版本保存的目录

旧版本把用户填写的地址直接作为同步目录。最后一级是 `sprig` 的旧地址按上表显示父目录，保存后目录不变。最后一级是其他名称的旧地址（如 `https://dav.example.com/my-notes/`）原样显示，设置页提示它是旧版本设置的同步目录：

- 地址指向同一目录时（`syncDirectory` 规范化后相同，如只增减尾斜杠或改变域名大小写），保存后仍是原来保存的 `url`，数据和密码都不变。
- 改填其他地址时，按上表换算到新地址中的 `sprig/`。

密码按 `syncTarget`（地址的 `origin` 与用户名）绑定，不含路径，所以在同一服务器和账号下换算目录不会清除密码。

## 创建同步文件夹

`syncDav`（`src/sync/index.ts`）在第一次写入 `library.v1.json` 时处理缺失的目录：

1. `GET` 返回 404，随后带 `If-None-Match: *` 的 `PUT` 返回 404 或 409，说明目录不存在。
2. 实际目录最后一级是 `sprig` 时，向这个目录发送一次 `MKCOL`（`davMkcol`），然后重新 `GET` 并合并，再用条件 `PUT` 写入。最后一级是其他名称时不创建，报告目录不存在。
3. 每次同步最多创建一次。重试仍失败时报告错误，不再发送 `MKCOL`。

`MKCOL` 的约束：

- 只创建 `sprig` 这一级。父目录不存在时服务器返回 409，同步报告「所填目录在服务器上不存在」，不会创建父目录或更上层的目录。
- 不覆盖已有内容：目标已存在时服务器返回 405，视为已存在后继续。两台设备同时创建时，一台得到 201，另一台得到 405，各自重新读取后用条件写入合并。
- 只发往实际目录的地址，携带与 `GET`、`PUT` 相同的 `Authorization`，和其他请求一样拒绝重定向，不会把密码发往其他地址。
- 返回 403 等错误时，仍再尝试一次条件写入，以兼容拒绝对已有目录执行 `MKCOL` 的服务器；写入仍失败时报告 `MKCOL` 的错误。返回 401、409、重定向或网络错误时直接报告。

`secrets.v1.json` 在 `library.v1.json` 写入成功后才同步，此时目录已存在。

## 错误提示

`mapHttpError`（`src/sync/dav.ts`）把响应换成设置页显示的原因：

| 情况 | `DavError.code` | 提示要点 |
| --- | --- | --- |
| 401 | `AUTH_FAILED` | 检查用户名和密码 |
| 403 | `AUTH_FAILED` | 读写时提示检查账号权限和目录；`MKCOL` 时提示没有权限创建 `sprig` 文件夹，可在服务器上手动创建 |
| `MKCOL` 409 | `MISSING_FOLDER` | 所填目录不存在，检查地址或先在服务器上创建 |
| `PUT` 404 或 409 | `MISSING_FOLDER` | 同步目录不存在或无法写入；不是 `sprig` 文件夹时说明不会自动创建 |
| 3xx | `REDIRECT_BLOCKED` | 已拒绝重定向，请改填服务器实际使用的地址 |
| 412 | `CONFLICT` | 并发冲突，自动重试 |

## 平台限制

- **桌面原生版**：请求经 `@tauri-apps/plugin-http`（`src/platform/tauri.ts`）发出，`maxRedirections: 0`，3xx 响应交给 `guardedFetch` 拒绝。插件把方法名交给 `http::Method::from_bytes`，`MKCOL` 作为扩展方法可以使用；`src-tauri/capabilities/default.json` 只按 URL 限制（HTTPS 或回环 HTTP），不限方法。
- **浏览器开发版**：`MKCOL` 不是简单请求，浏览器会先发 CORS 预检。服务器的 `Access-Control-Allow-Methods` 需要包含 `MKCOL`，否则请求在浏览器中失败，提示网络错误；这时可在服务器上手动创建 `sprig` 文件夹。浏览器的 `fetch` 自行拒绝重定向，提示为网络错误。
