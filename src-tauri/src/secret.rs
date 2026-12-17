//! 秘密存储。秘密不写入 `sprig.db`，按平台使用系统提供的安全存储：
//!
//! - Windows：凭据管理器（内部由 DPAPI 按当前用户加密）。
//! - macOS、iOS：钥匙串（Keychain）。
//! - Linux：Secret Service。
//! - Android：见 `android` 模块，Android Keystore 中的 AES 密钥加密，密文存应用私有目录。

//!
//! 系统凭据的服务名取应用标识（`tauri.conf.json` 的 `identifier`），由 [`init`] 在启动时设置。
//! 换用其他标识构建的程序（如隔离的测试版）互不读写对方的凭据。

#[cfg(not(target_os = "android"))]
pub use keychain::{get, init, set};

#[cfg(target_os = "android")]
pub use android::{get, set};

/// Android 的密文存在本应用的私有目录，不需要按应用标识区分。
#[cfg(target_os = "android")]
pub fn init(_identifier: &str) {}

#[cfg(not(target_os = "android"))]
mod keychain {
    static SERVICE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

    /// 设置凭据的服务名。只有第一次调用生效。
    pub fn init(identifier: &str) {
        let _ = SERVICE.set(identifier.to_string());
    }

    fn service() -> &'static str {
        SERVICE.get().map(String::as_str).unwrap_or("com.posvdm.sprig")
    }

    pub fn get(name: &str) -> Result<Option<String>, keyring::Error> {
        match keyring::Entry::new(service(), name)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e),
        }
    }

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
}

/// Android 没有可直接存放字符串的系统凭据库，做法与 Jetpack Security 相同：
///
/// - Android Keystore 中保存一把不可导出的 AES-256 密钥（别名 [`KEY_ALIAS`]），
///   有 TEE 的设备由硬件保管。
/// - 每个秘密用 AES/GCM 加密，键名作为附加认证数据，密文文件不能互换。
/// - 密文存在 `Context.getNoBackupFilesDir()` 下的 [`DIR`] 目录，每个键一个文件，
///   文件名是键名 UTF-8 字节的十六进制。该目录只有本应用可读，且不参与系统备份：
///   Keystore 密钥本身不随备份迁移，备份出去的密文在新设备上无法解密。
///
/// 文件格式：版本 `1`、IV 长度、IV、GCM 密文（含 16 字节认证标签）。
/// Keystore 中找不到密钥时新建一把，并删除旧密文，因为它们已无法解密。
#[cfg(target_os = "android")]
mod android {
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    use jni::objects::{JByteArray, JObject, JString, JValue};
    use jni::{JNIEnv, JavaVM};

    const KEY_ALIAS: &str = "com.posvdm.sprig.secret";
    const DIR: &str = "sprig-secrets";
    const FORMAT_VERSION: u8 = 1;
    const GCM_TAG_BITS: i32 = 128;
    // ext4 文件名上限 255 字节，十六进制文件名占键名的两倍。
    const MAX_NAME_BYTES: usize = 120;

    // KeyProperties.PURPOSE_ENCRYPT | PURPOSE_DECRYPT
    const PURPOSE_ENCRYPT_DECRYPT: i32 = 1 | 2;
    // Cipher.ENCRYPT_MODE、Cipher.DECRYPT_MODE
    const ENCRYPT_MODE: i32 = 1;
    const DECRYPT_MODE: i32 = 2;

    /// 读写互斥：新建密钥和替换密文文件不能交错。
    static LOCK: Mutex<()> = Mutex::new(());
    static STORE_DIR: OnceLock<PathBuf> = OnceLock::new();

    #[derive(Debug)]
    pub enum Error {
        Jni,
        Io,
        InvalidName,
        Corrupt,
    }

    impl From<jni::errors::Error> for Error {
        fn from(_: jni::errors::Error) -> Self {
            Error::Jni
        }
    }

    impl From<std::io::Error> for Error {
        fn from(_: std::io::Error) -> Self {
            Error::Io
        }
    }

    pub fn get(name: &str) -> Result<Option<String>, Error> {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        with_env(|env, context| {
            let dir = store_dir(env, context)?;
            let path = entry_path(&dir, name)?;
            let key = secret_key(env, &dir)?;
            let data = match std::fs::read(&path) {
                Ok(data) => data,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e.into()),
            };
            let plain = decrypt(env, &key, name, &data)?;
            String::from_utf8(plain).map(Some).map_err(|_| Error::Corrupt)
        })
    }

    pub fn set(name: &str, value: Option<&str>) -> Result<(), Error> {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        with_env(|env, context| {
            let dir = store_dir(env, context)?;
            let path = entry_path(&dir, name)?;
            let Some(value) = value else {
                return match std::fs::remove_file(&path) {
                    Ok(()) => Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(e) => Err(e.into()),
                };
            };
            let key = secret_key(env, &dir)?;
            let data = encrypt(env, &key, name, value.as_bytes())?;
            write_atomic(&path, &data)
        })
    }

    /// 在附加到 JVM 的当前线程上执行 `f`，局部引用在返回时释放，未处理的 Java 异常被清除。
    fn with_env<T>(
        f: impl for<'l> FnOnce(&mut JNIEnv<'l>, &JObject<'l>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let ctx = ndk_context::android_context();
        // tao 在 Activity 创建时用 Application Context 初始化 ndk_context，两者在进程内一直有效。
        let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }?;
        let mut env = vm.attach_current_thread()?;
        let result = env.with_local_frame(32, |env| {
            let context = unsafe { JObject::from_raw(ctx.context().cast()) };
            f(env, &context)
        });
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        result
    }

    fn store_dir(env: &mut JNIEnv, context: &JObject) -> Result<PathBuf, Error> {
        if let Some(dir) = STORE_DIR.get() {
            return Ok(dir.clone());
        }
        let file = env
            .call_method(context, "getNoBackupFilesDir", "()Ljava/io/File;", &[])?
            .l()?;
        let path = env
            .call_method(&file, "getAbsolutePath", "()Ljava/lang/String;", &[])?
            .l()?;
        let path: String = env.get_string(&JString::from(path))?.into();
        let dir = PathBuf::from(path).join(DIR);
        std::fs::create_dir_all(&dir)?;
        Ok(STORE_DIR.get_or_init(|| dir).clone())
    }

    fn entry_path(dir: &Path, name: &str) -> Result<PathBuf, Error> {
        if name.is_empty() || name.len() > MAX_NAME_BYTES {
            return Err(Error::InvalidName);
        }
        let file: String = name.bytes().map(|b| format!("{b:02x}")).collect();
        Ok(dir.join(file))
    }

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

    /// 取出 Keystore 中的密钥；没有时新建，并清空已无法解密的旧密文。
    fn secret_key<'l>(env: &mut JNIEnv<'l>, dir: &Path) -> Result<JObject<'l>, Error> {
        let provider = env.new_string("AndroidKeyStore")?;
        let alias = env.new_string(KEY_ALIAS)?;
        let store = env
            .call_static_method(
                "java/security/KeyStore",
                "getInstance",
                "(Ljava/lang/String;)Ljava/security/KeyStore;",
                &[JValue::from(&provider)],
            )?
            .l()?;
        env.call_method(
            &store,
            "load",
            "(Ljava/security/KeyStore$LoadStoreParameter;)V",
            &[JValue::Object(&JObject::null())],
        )?;
        let key = env
            .call_method(
                &store,
                "getKey",
                "(Ljava/lang/String;[C)Ljava/security/Key;",
                &[JValue::from(&alias), JValue::Object(&JObject::null())],
            )?
            .l()?;
        if !key.is_null() {
            return Ok(key);
        }

        for entry in std::fs::read_dir(dir)? {
            std::fs::remove_file(entry?.path())?;
        }

        let builder = env.new_object(
            "android/security/keystore/KeyGenParameterSpec$Builder",
            "(Ljava/lang/String;I)V",
            &[JValue::from(&alias), JValue::Int(PURPOSE_ENCRYPT_DECRYPT)],
        )?;
        let builder_sig = "([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;";
        let gcm = string_array(env, "GCM")?;
        env.call_method(&builder, "setBlockModes", builder_sig, &[JValue::from(&gcm)])?;
        let no_padding = string_array(env, "NoPadding")?;
        env.call_method(&builder, "setEncryptionPaddings", builder_sig, &[JValue::from(&no_padding)])?;
        env.call_method(
            &builder,
            "setKeySize",
            "(I)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
            &[JValue::Int(256)],
        )?;
        let spec = env
            .call_method(&builder, "build", "()Landroid/security/keystore/KeyGenParameterSpec;", &[])?
            .l()?;

        let algorithm = env.new_string("AES")?;
        let generator = env
            .call_static_method(
                "javax/crypto/KeyGenerator",
                "getInstance",
                "(Ljava/lang/String;Ljava/lang/String;)Ljavax/crypto/KeyGenerator;",
                &[JValue::from(&algorithm), JValue::from(&provider)],
            )?
            .l()?;
        env.call_method(
            &generator,
            "init",
            "(Ljava/security/spec/AlgorithmParameterSpec;)V",
            &[JValue::from(&spec)],
        )?;
        Ok(env
            .call_method(&generator, "generateKey", "()Ljavax/crypto/SecretKey;", &[])?
            .l()?)
    }

    fn string_array<'l>(env: &mut JNIEnv<'l>, value: &str) -> Result<JObject<'l>, Error> {
        let value = env.new_string(value)?;
        Ok(env.new_object_array(1, "java/lang/String", &value)?.into())
    }

    fn new_cipher<'l>(env: &mut JNIEnv<'l>) -> Result<JObject<'l>, Error> {
        let transformation = env.new_string("AES/GCM/NoPadding")?;
        Ok(env
            .call_static_method(
                "javax/crypto/Cipher",
                "getInstance",
                "(Ljava/lang/String;)Ljavax/crypto/Cipher;",
                &[JValue::from(&transformation)],
            )?
            .l()?)
    }

    fn encrypt(env: &mut JNIEnv, key: &JObject, name: &str, plain: &[u8]) -> Result<Vec<u8>, Error> {
        let cipher = new_cipher(env)?;
        // Keystore 密钥要求由 Cipher 生成随机 IV，加密时不能自带 IV。
        env.call_method(
            &cipher,
            "init",
            "(ILjava/security/Key;)V",
            &[JValue::Int(ENCRYPT_MODE), JValue::Object(key)],
        )?;
        let aad = env.byte_array_from_slice(name.as_bytes())?;
        env.call_method(&cipher, "updateAAD", "([B)V", &[JValue::from(&aad)])?;
        let input = env.byte_array_from_slice(plain)?;
        let sealed = env
            .call_method(&cipher, "doFinal", "([B)[B", &[JValue::from(&input)])?
            .l()?;
        let sealed = env.convert_byte_array(JByteArray::from(sealed))?;
        let iv = env.call_method(&cipher, "getIV", "()[B", &[])?.l()?;
        let iv = env.convert_byte_array(JByteArray::from(iv))?;
        let iv_len = u8::try_from(iv.len()).map_err(|_| Error::Corrupt)?;

        let mut data = Vec::with_capacity(2 + iv.len() + sealed.len());
        data.push(FORMAT_VERSION);
        data.push(iv_len);
        data.extend_from_slice(&iv);
        data.extend_from_slice(&sealed);
        Ok(data)
    }

    fn decrypt(env: &mut JNIEnv, key: &JObject, name: &str, data: &[u8]) -> Result<Vec<u8>, Error> {
        let (iv, sealed) = match data {
            [FORMAT_VERSION, iv_len, rest @ ..] if rest.len() > *iv_len as usize => {
                rest.split_at(*iv_len as usize)
            }
            _ => return Err(Error::Corrupt),
        };
        let iv = env.byte_array_from_slice(iv)?;
        let spec = env.new_object(
            "javax/crypto/spec/GCMParameterSpec",
            "(I[B)V",
            &[JValue::Int(GCM_TAG_BITS), JValue::from(&iv)],
        )?;
        let cipher = new_cipher(env)?;
        env.call_method(
            &cipher,
            "init",
            "(ILjava/security/Key;Ljava/security/spec/AlgorithmParameterSpec;)V",
            &[JValue::Int(DECRYPT_MODE), JValue::Object(key), JValue::from(&spec)],
        )?;
        let aad = env.byte_array_from_slice(name.as_bytes())?;
        env.call_method(&cipher, "updateAAD", "([B)V", &[JValue::from(&aad)])?;
        let input = env.byte_array_from_slice(sealed)?;
        let plain = env
            .call_method(&cipher, "doFinal", "([B)[B", &[JValue::from(&input)])?
            .l()?;
        Ok(env.convert_byte_array(JByteArray::from(plain))?)
    }
}
