//! Sprig 原生壳：本地字符串存储（SQLite）、系统凭据存储、原生 HTTP（tauri-plugin-http）和桌面端单实例（tauri-plugin-single-instance）。

#[cfg(target_os = "ios")]
mod keyboard;
mod secret;
mod store;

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
        .setup(|app| {
            secret::init(&app.config().identifier);
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = store::Store::open(&dir.join("sprig.db"))?;
            app.manage(store);
            #[cfg(target_os = "ios")]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(|webview| keyboard::watch(webview.inner()))?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![kv_get, kv_set, secret_get, secret_set])
        .run(tauri::generate_context!())
        .expect("Sprig 启动失败");
}
