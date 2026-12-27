# WebDAV 同步目录

本文说明「同步」设置页的 WebDAV 地址怎样换算成实际的同步目录，同步目录不存在时怎样创建，以及图片怎样同步。对话和 API Key 的同步文件、凭据、并发控制和调度见 [app.md](app.md#webdav-凭据api-key-同步与调度)。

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

- 只创建 `sprig` 这一级，以及[图片](#图片)用的 `images/`，`davMkcol` 拒绝其他名称。父目录不存在时服务器返回 409，同步报告「所填目录在服务器上不存在」，不会创建父目录或更上层的目录。
- 不覆盖已有内容：目标已存在时服务器返回 405，视为已存在后继续。两台设备同时创建时，一台得到 201，另一台得到 405，各自重新读取后用条件写入合并。
- 只发往实际目录的地址，携带与 `GET`、`PUT` 相同的 `Authorization`，和其他请求一样拒绝重定向，不会把密码发往其他地址。
- 返回 403 等错误时，仍再尝试一次条件写入，以兼容拒绝对已有目录执行 `MKCOL` 的服务器；写入仍失败时报告 `MKCOL` 的错误。返回 401、409、重定向或网络错误时直接报告。

`secrets.v1.json` 在 `library.v1.json` 写入成功后才同步，此时目录已存在。

## 图片

提问里的图片存在同步目录的 `images/`，每张一个文件，内容与本机相同，不加密。文件名是图片 id，由内容的 SHA-256 决定（见 [app.md](app.md#存储)），同名文件的内容总是相同，因此不需要合并，上传时也不带条件。

`syncImages`（`src/sync/images.ts`）在对话同步完并在本机生效后运行。没有带图片的消息时不发请求，否则依次执行：

1. 用 `PROPFIND`（`Depth: 1`）列出云端的图片和大小（`davListImages`）。目录不存在时视为没有图片。
2. 用 `DELETE` 删除云端不再使用的图片。
3. 上传云端没有的图片，新消息的先传。缺少 `images/` 时先用 `MKCOL` 创建。
4. 下载本机没有的图片。内容的 SHA-256 与 id 不符时不保存。

各步的规则：

- **清理**：消息的墓碑保留 `images`。只删除已删除的消息用过、且没有其他消息在用的图片。没有任何记录的图片可能属于另一台设备刚发出的消息，保留。删除失败时不报错，下次同步再试。
- **残缺的文件**：上传中断时，有的服务器会留下不完整的文件，因此云端的大小与本机不同时重传。重传后大小仍不变，说明服务器报告的大小不准，不再重传。下载后内容不符的文件，在大小变化之前也不再下载。这两项记录只在内存中。
- **失败**：图片没有传成不影响已同步的对话。上传遇到 413 时跳过这张，遇到其他错误时停止上传。下载遇到断网、401、429 或 503 时停止，遇到其他错误时跳过这张。全部处理完后报告第一个错误，提示和重试时机见 [app.md](app.md#同步调度退避与并发失效)。
- **分页**：坚果云每次最多列出 750 项，下一页的地址在响应头 `Link` 中。只取这个地址里的查询参数，请求仍发往原来的目录，密码不会发到其他主机。有一页失败时停止这次图片同步，否则没有列出的图片会重传。

## 错误提示

`mapHttpError`（`src/sync/dav.ts`）把响应换成设置页显示的原因：

| 情况 | `DavError.code` | 提示要点 |
| --- | --- | --- |
| 401 | `AUTH_FAILED` | 检查用户名和密码 |
| 403 | `AUTH_FAILED` | 读写时提示检查账号权限和目录；`MKCOL` 时提示没有权限创建 `sprig` 或 `images` 文件夹，可在服务器上手动创建 |
| `MKCOL` 409 | `MISSING_FOLDER` | 所填目录不存在，检查地址或先在服务器上创建 |
| `PUT` 404 或 409 | `MISSING_FOLDER` | 同步目录不存在或无法写入；不是 `sprig` 文件夹时说明不会自动创建 |
| 3xx | `REDIRECT_BLOCKED` | 已拒绝重定向，请改填服务器实际使用的地址 |
| 412 | `CONFLICT` | 并发冲突，自动重试 |
| 413 | `HTTP_ERROR` | 文件超过服务器允许的大小，请调大 WebDAV 服务器或反向代理的上传上限 |
| 405、501 | `HTTP_ERROR` | 服务器不支持所需的 WebDAV 方法（`MKCOL` 的 405 除外） |
| 507 | `HTTP_ERROR` | 服务器的存储空间不足 |

## 平台限制

- **桌面原生版**：请求经 `@tauri-apps/plugin-http`（`src/platform/tauri.ts`）发出，`maxRedirections: 0`，3xx 响应交给 `guardedFetch` 拒绝。插件把方法名交给 `http::Method::from_bytes`，`MKCOL` 和 `PROPFIND` 作为扩展方法可以使用；`src-tauri/capabilities/default.json` 只按 URL 限制（HTTPS 或回环 HTTP），不限方法。图片的上传和下载由 `src-tauri/src/images.rs` 完成，内容不经过网页，地址限制和拒绝重定向的规则相同。
- **浏览器开发版**：`MKCOL`、`PROPFIND` 和 `DELETE` 不是简单请求，浏览器会先发 CORS 预检。服务器的 `Access-Control-Allow-Methods` 需要包含它们，否则请求在浏览器中失败，提示网络错误；`MKCOL` 失败时可在服务器上手动创建 `sprig` 文件夹。分页时还要在 `Access-Control-Expose-Headers` 中列出 `Link`。浏览器的 `fetch` 自行拒绝重定向，提示为网络错误。
