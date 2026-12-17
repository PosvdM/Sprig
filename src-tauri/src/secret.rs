//! 秘密存储。桌面端用系统凭据管理（Windows 凭据管理器，内部由 DPAPI 按当前用户加密），
//! 秘密不写入 `sprig.db`。移动端尚未接入系统钥匙串，读写返回错误。

#[cfg(desktop)]
const SERVICE: &str = "com.posvdm.sprig";

#[cfg(desktop)]
pub fn get(name: &str) -> Result<Option<String>, keyring::Error> {
    match keyring::Entry::new(SERVICE, name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(desktop)]
pub fn set(name: &str, value: Option<&str>) -> Result<(), keyring::Error> {
    let entry = keyring::Entry::new(SERVICE, name)?;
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
