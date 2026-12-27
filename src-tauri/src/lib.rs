//! Sprig 原生壳：本地字符串存储（SQLite）、图片文件、系统凭据存储、原生 HTTP（tauri-plugin-http）和桌面端单实例（tauri-plugin-single-instance）。

mod images;
#[cfg(target_os = "ios")]
mod keyboard;
mod secret;
mod store;

use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::Manager;

/// 前端可见的错误只包含笼统描述，不带路径、键名或值。
type CmdResult<T> = Result<T, String>;

#[tauri::command]
fn kv_get(store: tauri::State<'_, store::Store>, name: String) -> CmdResult<Option<String>> {
    store.get(&name).map_err(|_| "本地存储读取失败".to_string())
}

#[tauri::command]
fn kv_set(store: tauri::State<'_, store::Store>, name: String, value: String) -> CmdResult<()> {
    store.set(&name, &value).map_err(|_| "本地存储写入失败".to_string())
}

#[tauri::command]
fn secret_get(name: String) -> CmdResult<Option<String>> {
    secret::get(&name).map_err(|_| "系统凭据读取失败".to_string())
}

#[tauri::command]
fn secret_set(name: String, value: Option<String>) -> CmdResult<()> {
    secret::set(&name, value.as_deref()).map_err(|_| "系统凭据写入失败".to_string())
}

/// 每张图片的 id 和字节数。
#[tauri::command(async)]
fn image_list(images: tauri::State<'_, images::Images>) -> CmdResult<Vec<(String, u64)>> {
    images.list().map_err(|_| "图片读取失败".to_string())
}

#[tauri::command(async)]
fn image_has(images: tauri::State<'_, images::Images>, id: String) -> bool {
    images.has(&id)
}

/// `data` 是 Base64。
#[tauri::command(async)]
fn image_put(images: tauri::State<'_, images::Images>, id: String, data: String) -> CmdResult<()> {
    let bytes = STANDARD.decode(data).map_err(|_| "图片保存失败".to_string())?;
    images.put(&id, &bytes).map_err(|_| "图片保存失败".to_string())
}

#[tauri::command(async)]
fn image_remove(images: tauri::State<'_, images::Images>, id: String) -> CmdResult<()> {
    images.remove(&id).map_err(|_| "图片删除失败".to_string())
}

/// 发送正文里有本机图片的请求，经 `events` 返回响应。`id` 用于取消。
#[tauri::command(async)]
fn image_send(
    app: tauri::AppHandle,
    requests: tauri::State<'_, images::Requests>,
    id: u32,
    request: images::Request,
    events: Channel<InvokeResponseBody>,
) {
    requests.start(app, id, request, events);
}

/// 下载图片存到本机。内容与 `id` 不符时不保存。
#[tauri::command]
async fn image_receive(app: tauri::AppHandle, id: String, url: String, headers: HashMap<String, String>) -> CmdResult<images::Received> {
    images::receive(app, id, url, headers).await.map_err(|_| "图片下载失败".to_string())
}

#[tauri::command(async)]
fn image_cancel(requests: tauri::State<'_, images::Requests>, id: u32) {
    requests.cancel(id);
}

/// 把已有实例的主窗口显示、还原并聚焦。主窗口尚未创建时不做任何事，窗口创建后会自行显示。
#[cfg(desktop)]
fn focus_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // 桌面端每个应用标识只运行一个实例：每个实例都在内存中持有整库，并把整库写回
    // `sprig.db`，两个实例同时运行会用旧快照覆盖另一个实例的新消息。互斥按应用标识区分，
    // 不同标识（如测试版）的数据目录也不同，可以同时运行。第二个实例在单实例插件的
    // setup 中通知已有实例后退出，不创建窗口、不打开数据库。单实例插件必须最先注册，
    // 在其他插件和下面的 setup 之前运行。
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        focus_main_window(app)
    }));
    builder
        .plugin(tauri_plugin_http::init())
        .register_asynchronous_uri_scheme_protocol("sprig-image", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let id = request.uri().path().trim_start_matches('/').to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(app.state::<images::Images>().serve(&id))
            });
        })
        .setup(|app| {
            secret::init(&app.config().identifier);
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = store::Store::open(&dir.join("sprig.db"))?;
            app.manage(store);
            app.manage(images::Images::open(dir.join("images"))?);
            app.manage(images::Requests::default());
            #[cfg(target_os = "ios")]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(|webview| keyboard::watch(webview.inner()))?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            kv_get,
            kv_set,
            secret_get,
            secret_set,
            image_list,
            image_has,
            image_put,
            image_remove,
            image_send,
            image_cancel,
            image_receive
        ])
        .run(tauri::generate_context!())
        .expect("Sprig 启动失败");
}
