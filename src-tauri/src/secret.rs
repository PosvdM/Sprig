//! 秘密存储。桌面端用系统凭据管理（Windows 凭据管理器，内部由 DPAPI 按当前用户加密），
//! 秘密不写入 `sprig.db`。移动端尚未接入系统钥匙串，读写返回错误。
//! 凭据的服务名取应用标识（`tauri.conf.json` 的 `identifier`），换用其他标识构建的程序互不读写对方的凭据。

#[cfg(desktop)]
pub fn get(service: &str, name: &str) -> Result<Option<String>, keyring::Error> {
    match keyring::Entry::new(service, name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(desktop)]
pub fn set(service: &str, name: &str, value: Option<&str>) -> Result<(), keyring::Error> {
    let entry = keyring::Entry::new(service, name)?;
    match value {
        Some(v) => entry.set_password(v),
        None => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e),
        },
    }
}

#[cfg(mobile)]
pub fn get(_service: &str, _name: &str) -> Result<Option<String>, ()> {
    Err(())
}

#[cfg(mobile)]
pub fn set(_service: &str, _name: &str, _value: Option<&str>) -> Result<(), ()> {
    Err(())
}
