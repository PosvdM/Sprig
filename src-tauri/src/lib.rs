//! Sprig 原生壳：本地字符串存储（SQLite）、系统凭据存储和原生 HTTP（tauri-plugin-http）。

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
fn secret_get(app: tauri::AppHandle, name: String) -> CmdResult<Option<String>> {
    secret::get(&app.config().identifier, &name).map_err(|_| "系统凭据读取失败".to_string())
}

#[tauri::command]
fn secret_set(app: tauri::AppHandle, name: String, value: Option<String>) -> CmdResult<()> {
    secret::set(&app.config().identifier, &name, value.as_deref()).map_err(|_| "系统凭据写入失败".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = store::Store::open(&dir.join("sprig.db"))?;
            app.manage(store);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![kv_get, kv_set, secret_get, secret_set])
        .run(tauri::generate_context!())
        .expect("Sprig 启动失败");
}
