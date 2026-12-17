//! 秘密存储。桌面端用系统凭据管理（Windows 凭据管理器，内部由 DPAPI 按当前用户加密），
//! 秘密不写入 `sprig.db`。移动端尚未接入系统钥匙串，读写返回错误。

//! 凭据的服务名取应用标识（`tauri.conf.json` 的 `identifier`），由 [`init`] 在启动时设置。
//! 换用其他标识构建的程序（如隔离的测试版）互不读写对方的凭据。

#[cfg(desktop)]
static SERVICE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// 设置凭据的服务名。只有第一次调用生效。
#[cfg(desktop)]
pub fn init(identifier: &str) {
    let _ = SERVICE.set(identifier.to_string());
}

#[cfg(mobile)]
pub fn init(_identifier: &str) {}

#[cfg(desktop)]
fn service() -> &'static str {
    SERVICE.get().map(String::as_str).unwrap_or("com.posvdm.sprig")
}

#[cfg(desktop)]
pub fn get(name: &str) -> Result<Option<String>, keyring::Error> {
    match keyring::Entry::new(service(), name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(desktop)]
pub fn set(name: &str, value: Option<&str>) -> Result<(), keyring::Error> {
    let entry = keyring::Entry::new(service(), name)?;
    match value {
        Some(v) => entry.set_password(v),
        None => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e),
        },
    }
}

#[cfg(mobile)]
pub fn get(_name: &str) -> Result<Option<String>, ()> {
    Err(())
}

#[cfg(mobile)]
pub fn set(_name: &str, _value: Option<&str>) -> Result<(), ()> {
    Err(())
}
