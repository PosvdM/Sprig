//! Android 秘密存储的文件部分：密文文件的路径、格式和读写，以及何时可以新建密钥。
//! 加解密由 [`Keystore`] 的实现完成（Android 上是 Keystore + JNI），本模块不依赖 JNI，
//! 因此可以在桌面端用假实现做单元测试。
//!
//! - 每个键一个文件，文件名是键名 UTF-8 字节的十六进制，键名最长 [`MAX_NAME_BYTES`] 字节。
//! - 文件格式：版本 [`FORMAT_VERSION`]、IV 长度（1 字节）、IV、GCM 密文（含认证标签）。
//!   键名作为附加认证数据，密文文件不能互换。
//!
//! 副作用约定：
//!
//! - [`get`] 只读。没有对应的密文文件时返回 `None`，不访问密钥；有密文但取不到密钥时返回
//!   [`Error::KeyUnavailable`]，不新建密钥，也不删除任何文件。
//! - [`set`] 只写入或删除自己键名对应的文件。只有在密钥别名不存在时才新建密钥；
//!   新建密钥不影响其他密文文件，它们若已无法解密，读取时返回错误，重新保存后恢复。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub const FORMAT_VERSION: u8 = 1;
// ext4 文件名上限 255 字节，十六进制文件名占键名的两倍。
pub const MAX_NAME_BYTES: usize = 120;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// JNI 调用失败或抛出 Java 异常，包括解密时认证失败。
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Jni,
    Io,
    InvalidName,
    /// 密文文件格式不对，或解密结果不是 UTF-8。
    Corrupt,
    /// 有密文，但 Keystore 中没有可用的密钥。
    KeyUnavailable,
}

impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Error::Io
    }
}

/// 加解密后端。Android 上由 Keystore 中的 AES/GCM 密钥实现。
pub trait Keystore {
    type Key;

    /// 读取已有密钥；别名不存在时返回 `None`。别名存在却不可用时必须返回错误，
    /// 不能返回 `None`，否则 [`set`] 会用同一别名新建密钥、替换掉它。
    fn load_key(&mut self) -> Result<Option<Self::Key>, Error>;
    /// 新建密钥。只在 `load_key` 返回 `None` 后调用。
    fn create_key(&mut self) -> Result<Self::Key, Error>;
    /// 返回 `(IV, 密文)`，IV 由后端生成。
    fn encrypt(&mut self, key: &Self::Key, aad: &[u8], plain: &[u8]) -> Result<(Vec<u8>, Vec<u8>), Error>;
    fn decrypt(&mut self, key: &Self::Key, aad: &[u8], iv: &[u8], sealed: &[u8]) -> Result<Vec<u8>, Error>;
}

pub fn get<K: Keystore>(keystore: &mut K, dir: &Path, name: &str) -> Result<Option<String>, Error> {
    let path = entry_path(dir, name)?;
    let data = match std::fs::read(&path) {
        Ok(data) => data,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let (iv, sealed) = decode(&data)?;
    let key = keystore.load_key()?.ok_or(Error::KeyUnavailable)?;
    let plain = keystore.decrypt(&key, name.as_bytes(), iv, sealed)?;
    String::from_utf8(plain).map(Some).map_err(|_| Error::Corrupt)
}

pub fn set<K: Keystore>(keystore: &mut K, dir: &Path, name: &str, value: Option<&str>) -> Result<(), Error> {
    let path = entry_path(dir, name)?;
    let Some(value) = value else {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        };
    };
    let key = match keystore.load_key()? {
        Some(key) => key,
        None => keystore.create_key()?,
    };
    let (iv, sealed) = keystore.encrypt(&key, name.as_bytes(), value.as_bytes())?;
    let data = encode(&iv, &sealed)?;
    std::fs::create_dir_all(dir)?;
    write_atomic(&path, &data)
}

fn entry_path(dir: &Path, name: &str) -> Result<PathBuf, Error> {
    if name.is_empty() || name.len() > MAX_NAME_BYTES {
        return Err(Error::InvalidName);
    }
    let file: String = name.bytes().map(|b| format!("{b:02x}")).collect();
    Ok(dir.join(file))
}

fn encode(iv: &[u8], sealed: &[u8]) -> Result<Vec<u8>, Error> {
    let iv_len = u8::try_from(iv.len()).map_err(|_| Error::Corrupt)?;
    let mut data = Vec::with_capacity(2 + iv.len() + sealed.len());
    data.push(FORMAT_VERSION);
    data.push(iv_len);
    data.extend_from_slice(iv);
    data.extend_from_slice(sealed);
    Ok(data)
}

fn decode(data: &[u8]) -> Result<(&[u8], &[u8]), Error> {
    match data {
        [FORMAT_VERSION, iv_len, rest @ ..] if rest.len() > *iv_len as usize => Ok(rest.split_at(*iv_len as usize)),
        _ => Err(Error::Corrupt),
    }
}

/// 先写同目录的临时文件再改名，写到一半中断时原文件保持完整。
/// 十六进制文件名不含 `.`，临时文件名 `<键>.tmp` 不会与其他键冲突。
fn write_atomic(path: &Path, data: &[u8]) -> Result<(), Error> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    /// 假后端：密钥是一个编号，"密文"是明文逐字节异或密钥编号，末尾附上密钥编号和 AAD 作为标签。
    #[derive(Default)]
    struct FakeKeystore {
        key: Option<u8>,
        /// 模拟别名存在但不可用。
        unusable: bool,
        next_key: u8,
        loads: u32,
        creates: u32,
    }

    impl FakeKeystore {
        fn lose_key(&mut self) {
            self.key = None;
        }
    }

    impl Keystore for FakeKeystore {
        type Key = u8;

        fn load_key(&mut self) -> Result<Option<u8>, Error> {
            self.loads += 1;
            if self.unusable {
                return Err(Error::KeyUnavailable);
            }
            Ok(self.key)
        }

        fn create_key(&mut self) -> Result<u8, Error> {
            assert!(self.key.is_none() && !self.unusable, "不能替换仍存在的密钥");
            self.creates += 1;
            self.next_key += 1;
            self.key = Some(self.next_key);
            Ok(self.next_key)
        }

        fn encrypt(&mut self, key: &u8, aad: &[u8], plain: &[u8]) -> Result<(Vec<u8>, Vec<u8>), Error> {
            let mut sealed: Vec<u8> = plain.iter().map(|b| b ^ key).collect();
            sealed.push(*key);
            sealed.extend_from_slice(aad);
            Ok((vec![0xA5; 12], sealed))
        }

        fn decrypt(&mut self, key: &u8, aad: &[u8], iv: &[u8], sealed: &[u8]) -> Result<Vec<u8>, Error> {
            let tag_len = 1 + aad.len();
            if iv != [0xA5; 12] || sealed.len() < tag_len {
                return Err(Error::Jni);
            }
            let (body, tag) = sealed.split_at(sealed.len() - tag_len);
            if tag[0] != *key || &tag[1..] != aad {
                return Err(Error::Jni);
            }
            Ok(body.iter().map(|b| b ^ key).collect())
        }
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static N: AtomicU32 = AtomicU32::new(0);
            let n = N.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!("sprig-sealed-test-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }

        fn file(&self, name: &str) -> PathBuf {
            entry_path(&self.0, name).unwrap()
        }

        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(&self.0)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn get_without_file_returns_none_and_touches_nothing() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        assert_eq!(get(&mut ks, &dir.0, "sync:password"), Ok(None));
        assert_eq!((ks.loads, ks.creates), (0, 0));
        assert!(!dir.0.exists());
    }

    #[test]
    fn round_trip_creates_key_once() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        set(&mut ks, &dir.0, "a", Some("中文 key")).unwrap();
        set(&mut ks, &dir.0, "b", Some("2")).unwrap();
        set(&mut ks, &dir.0, "a", Some("1")).unwrap();
        assert_eq!(ks.creates, 1);
        assert_eq!(get(&mut ks, &dir.0, "a"), Ok(Some("1".into())));
        assert_eq!(get(&mut ks, &dir.0, "b"), Ok(Some("2".into())));
        assert_eq!(dir.names().len(), 2, "不留临时文件");
    }

    #[test]
    fn get_with_file_but_no_key_is_unavailable_and_keeps_files() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        set(&mut ks, &dir.0, "a", Some("1")).unwrap();
        set(&mut ks, &dir.0, "b", Some("2")).unwrap();
        let a = std::fs::read(dir.file("a")).unwrap();
        let b = std::fs::read(dir.file("b")).unwrap();

        ks.lose_key();
        assert_eq!(get(&mut ks, &dir.0, "a"), Err(Error::KeyUnavailable));
        assert_eq!(get(&mut ks, &dir.0, "missing"), Ok(None));
        assert_eq!(ks.creates, 1, "读取不新建密钥");
        assert_eq!(std::fs::read(dir.file("a")).unwrap(), a);
        assert_eq!(std::fs::read(dir.file("b")).unwrap(), b);
    }

    #[test]
    fn unusable_alias_is_never_replaced() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        set(&mut ks, &dir.0, "a", Some("1")).unwrap();
        ks.unusable = true;
        assert_eq!(get(&mut ks, &dir.0, "a"), Err(Error::KeyUnavailable));
        assert_eq!(set(&mut ks, &dir.0, "b", Some("2")), Err(Error::KeyUnavailable));
        assert_eq!(ks.creates, 1);
        assert_eq!(dir.names(), vec!["61".to_string()]);
    }

    #[test]
    fn saving_after_key_loss_rewrites_only_own_file() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        set(&mut ks, &dir.0, "a", Some("1")).unwrap();
        set(&mut ks, &dir.0, "b", Some("2")).unwrap();
        let b = std::fs::read(dir.file("b")).unwrap();

        ks.lose_key();
        set(&mut ks, &dir.0, "a", Some("new")).unwrap();
        assert_eq!(ks.creates, 2);
        assert_eq!(get(&mut ks, &dir.0, "a"), Ok(Some("new".into())));
        assert_eq!(std::fs::read(dir.file("b")).unwrap(), b, "其他密文不动");
        assert_eq!(get(&mut ks, &dir.0, "b"), Err(Error::Jni), "旧密文解不开时报错，不当作没有");
    }

    #[test]
    fn delete_removes_only_own_file_without_key() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        set(&mut ks, &dir.0, "a", Some("1")).unwrap();
        set(&mut ks, &dir.0, "b", Some("2")).unwrap();
        let loads = ks.loads;
        set(&mut ks, &dir.0, "a", None).unwrap();
        set(&mut ks, &dir.0, "a", None).unwrap();
        assert_eq!(ks.loads, loads, "删除不访问密钥");
        assert_eq!(get(&mut ks, &dir.0, "a"), Ok(None));
        assert_eq!(get(&mut ks, &dir.0, "b"), Ok(Some("2".into())));
    }

    #[test]
    fn ciphertext_is_bound_to_its_name() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        set(&mut ks, &dir.0, "a", Some("1")).unwrap();
        std::fs::copy(dir.file("a"), dir.file("b")).unwrap();
        assert_eq!(get(&mut ks, &dir.0, "b"), Err(Error::Jni));
    }

    #[test]
    fn rejects_bad_names_and_malformed_files() {
        let dir = TempDir::new();
        let mut ks = FakeKeystore::default();
        assert_eq!(get(&mut ks, &dir.0, ""), Err(Error::InvalidName));
        let long = "x".repeat(MAX_NAME_BYTES + 1);
        assert_eq!(set(&mut ks, &dir.0, &long, Some("1")), Err(Error::InvalidName));
        assert_eq!(entry_path(&dir.0, "s:é").unwrap(), dir.0.join("733ac3a9"));

        std::fs::create_dir_all(&dir.0).unwrap();
        for bad in [&[][..], &[2, 0, 1][..], &[FORMAT_VERSION, 12, 1, 2][..]] {
            std::fs::write(dir.file("a"), bad).unwrap();
            assert_eq!(get(&mut ks, &dir.0, "a"), Err(Error::Corrupt));
        }
        assert_eq!(ks.creates, 0);
    }
}
