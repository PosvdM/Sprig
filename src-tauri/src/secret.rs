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

#[cfg(any(target_os = "android", test))]
mod sealed_files;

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

/// Android 没有可直接存放字符串的系统凭据库，秘密由 Android Keystore 中的 AES 密钥加密，
/// 密文文件的读写、格式和何时可以新建密钥由 [`super::sealed_files`] 决定，本模块只负责
/// 通过 JNI 调用 Keystore 和 `javax.crypto.Cipher`。
///
/// - 密钥别名 [`KEY_ALIAS`]，AES-256，不可导出，用途为 GCM 加解密。
/// - 密文目录是 `Context.getNoBackupFilesDir()` 下的 [`DIR`]，只有本应用可读，且不参与系统备份。
/// - JavaVM 和 Application Context 来自 `ndk_context`，由 tao 在 Activity 创建时初始化，
///   在进程内一直有效。
#[cfg(target_os = "android")]
mod android {
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};

    use jni::objects::{JByteArray, JObject, JString, JValue};
    use jni::{JNIEnv, JavaVM};

    use super::sealed_files::{self, Error, Keystore};

    const KEY_ALIAS: &str = "com.posvdm.sprig.secret";
    const DIR: &str = "sprig-secrets";
    const GCM_TAG_BITS: i32 = 128;

    // KeyProperties.PURPOSE_ENCRYPT | PURPOSE_DECRYPT
    const PURPOSE_ENCRYPT_DECRYPT: i32 = 1 | 2;
    // Cipher.ENCRYPT_MODE、Cipher.DECRYPT_MODE
    const ENCRYPT_MODE: i32 = 1;
    const DECRYPT_MODE: i32 = 2;

    /// 读写互斥：新建密钥和替换密文文件不能交错。
    static LOCK: Mutex<()> = Mutex::new(());
    static STORE_DIR: OnceLock<PathBuf> = OnceLock::new();

    impl From<jni::errors::Error> for Error {
        fn from(_: jni::errors::Error) -> Self {
            Error::Jni
        }
    }

    pub fn get(name: &str) -> Result<Option<String>, Error> {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        with_env(|env, context| {
            let dir = store_dir(env, context)?;
            sealed_files::get(&mut JniKeystore { env }, &dir, name)
        })
    }

    pub fn set(name: &str, value: Option<&str>) -> Result<(), Error> {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        with_env(|env, context| {
            let dir = store_dir(env, context)?;
            sealed_files::set(&mut JniKeystore { env }, &dir, name, value)
        })
    }

    /// 在附加到 JVM 的当前线程上执行 `f`，局部引用在返回时释放，未处理的 Java 异常被清除。
    fn with_env<T>(
        f: impl for<'l> FnOnce(&mut JNIEnv<'l>, &JObject<'l>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let ctx = ndk_context::android_context();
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

    /// 密文目录的路径。只解析路径，不创建目录；目录由 `sealed_files::set` 在保存时创建。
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
        Ok(STORE_DIR.get_or_init(|| PathBuf::from(path).join(DIR)).clone())
    }

    struct JniKeystore<'a, 'l> {
        env: &'a mut JNIEnv<'l>,
    }

    impl<'l> JniKeystore<'_, 'l> {
        fn android_keystore(&mut self) -> Result<JObject<'l>, Error> {
            let provider = self.env.new_string("AndroidKeyStore")?;
            let store = self
                .env
                .call_static_method(
                    "java/security/KeyStore",
                    "getInstance",
                    "(Ljava/lang/String;)Ljava/security/KeyStore;",
                    &[JValue::from(&provider)],
                )?
                .l()?;
            self.env.call_method(
                &store,
                "load",
                "(Ljava/security/KeyStore$LoadStoreParameter;)V",
                &[JValue::Object(&JObject::null())],
            )?;
            Ok(store)
        }

        fn string_array(&mut self, value: &str) -> Result<JObject<'l>, Error> {
            let value = self.env.new_string(value)?;
            Ok(self.env.new_object_array(1, "java/lang/String", &value)?.into())
        }

        fn new_cipher(&mut self) -> Result<JObject<'l>, Error> {
            let transformation = self.env.new_string("AES/GCM/NoPadding")?;
            Ok(self
                .env
                .call_static_method(
                    "javax/crypto/Cipher",
                    "getInstance",
                    "(Ljava/lang/String;)Ljavax/crypto/Cipher;",
                    &[JValue::from(&transformation)],
                )?
                .l()?)
        }
    }

    impl<'l> Keystore for JniKeystore<'_, 'l> {
        type Key = JObject<'l>;

        /// 别名不存在时返回 `None`；别名存在却取不到密钥（条目类型不符等）时返回
        /// [`Error::KeyUnavailable`]，调用方因此不会用同一别名新建密钥、替换掉它。
        fn load_key(&mut self) -> Result<Option<Self::Key>, Error> {
            let store = self.android_keystore()?;
            let alias = self.env.new_string(KEY_ALIAS)?;
            let key = self
                .env
                .call_method(
                    &store,
                    "getKey",
                    "(Ljava/lang/String;[C)Ljava/security/Key;",
                    &[JValue::from(&alias), JValue::Object(&JObject::null())],
                )?
                .l()?;
            if !key.is_null() {
                return Ok(Some(key));
            }
            let exists = self
                .env
                .call_method(&store, "containsAlias", "(Ljava/lang/String;)Z", &[JValue::from(&alias)])?
                .z()?;
            if exists {
                Err(Error::KeyUnavailable)
            } else {
                Ok(None)
            }
        }

        fn create_key(&mut self) -> Result<Self::Key, Error> {
            let alias = self.env.new_string(KEY_ALIAS)?;
            let builder = self.env.new_object(
                "android/security/keystore/KeyGenParameterSpec$Builder",
                "(Ljava/lang/String;I)V",
                &[JValue::from(&alias), JValue::Int(PURPOSE_ENCRYPT_DECRYPT)],
            )?;
            let builder_sig =
                "([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;";
            let gcm = self.string_array("GCM")?;
            self.env
                .call_method(&builder, "setBlockModes", builder_sig, &[JValue::from(&gcm)])?;
            let no_padding = self.string_array("NoPadding")?;
            self.env.call_method(
                &builder,
                "setEncryptionPaddings",
                builder_sig,
                &[JValue::from(&no_padding)],
            )?;
            self.env.call_method(
                &builder,
                "setKeySize",
                "(I)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
                &[JValue::Int(256)],
            )?;
            let spec = self
                .env
                .call_method(&builder, "build", "()Landroid/security/keystore/KeyGenParameterSpec;", &[])?
                .l()?;

            let algorithm = self.env.new_string("AES")?;
            let provider = self.env.new_string("AndroidKeyStore")?;
            let generator = self
                .env
                .call_static_method(
                    "javax/crypto/KeyGenerator",
                    "getInstance",
                    "(Ljava/lang/String;Ljava/lang/String;)Ljavax/crypto/KeyGenerator;",
                    &[JValue::from(&algorithm), JValue::from(&provider)],
                )?
                .l()?;
            self.env.call_method(
                &generator,
                "init",
                "(Ljava/security/spec/AlgorithmParameterSpec;)V",
                &[JValue::from(&spec)],
            )?;
            Ok(self
                .env
                .call_method(&generator, "generateKey", "()Ljavax/crypto/SecretKey;", &[])?
                .l()?)
        }

        fn encrypt(
            &mut self,
            key: &Self::Key,
            aad: &[u8],
            plain: &[u8],
        ) -> Result<(Vec<u8>, Vec<u8>), Error> {
            let cipher = self.new_cipher()?;
            // Keystore 密钥要求由 Cipher 生成随机 IV，加密时不能自带 IV。
            self.env.call_method(
                &cipher,
                "init",
                "(ILjava/security/Key;)V",
                &[JValue::Int(ENCRYPT_MODE), JValue::Object(key)],
            )?;
            let aad = self.env.byte_array_from_slice(aad)?;
            self.env
                .call_method(&cipher, "updateAAD", "([B)V", &[JValue::from(&aad)])?;
            let input = self.env.byte_array_from_slice(plain)?;
            let sealed = self
                .env
                .call_method(&cipher, "doFinal", "([B)[B", &[JValue::from(&input)])?
                .l()?;
            let sealed = self.env.convert_byte_array(JByteArray::from(sealed))?;
            let iv = self.env.call_method(&cipher, "getIV", "()[B", &[])?.l()?;
            let iv = self.env.convert_byte_array(JByteArray::from(iv))?;
            Ok((iv, sealed))
        }

        fn decrypt(
            &mut self,
            key: &Self::Key,
            aad: &[u8],
            iv: &[u8],
            sealed: &[u8],
        ) -> Result<Vec<u8>, Error> {
            let iv = self.env.byte_array_from_slice(iv)?;
            let spec = self.env.new_object(
                "javax/crypto/spec/GCMParameterSpec",
                "(I[B)V",
                &[JValue::Int(GCM_TAG_BITS), JValue::from(&iv)],
            )?;
            let cipher = self.new_cipher()?;
            self.env.call_method(
                &cipher,
                "init",
                "(ILjava/security/Key;Ljava/security/spec/AlgorithmParameterSpec;)V",
                &[JValue::Int(DECRYPT_MODE), JValue::Object(key), JValue::from(&spec)],
            )?;
            let aad = self.env.byte_array_from_slice(aad)?;
            self.env
                .call_method(&cipher, "updateAAD", "([B)V", &[JValue::from(&aad)])?;
            let input = self.env.byte_array_from_slice(sealed)?;
            let plain = self
                .env
                .call_method(&cipher, "doFinal", "([B)[B", &[JValue::from(&input)])?
                .l()?;
            Ok(self.env.convert_byte_array(JByteArray::from(plain))?)
        }
    }
}
