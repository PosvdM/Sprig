//! 本机的图片。每张图一个文件，放在应用数据目录的 `images/`，文件名就是图片 id，见 `src/images.ts`。
//!
//! 带图片的请求在这里拼好正文再发出，网页只给出图片 id。安卓的 WebView 只能用 JSON 向原生端传数据，
//! `tauri-plugin-http` 传一张照片就要占用上百 MB 内存。

use std::collections::HashMap;
use std::error::Error;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::async_runtime::{spawn, spawn_blocking, JoinHandle};
use tauri::http::{header, Response, StatusCode};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager};
use tauri_plugin_http::reqwest;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// 图片 id 对应的 MIME 类型。规则与 `isImageId` 相同，不合规则的 id 返回 `None`，因此文件路径不会超出图片目录。
fn content_type(id: &str) -> Option<&'static str> {
    let (hash, extension) = id.split_once('.')?;
    if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    match extension {
        "jpg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

pub struct Images {
    dir: PathBuf,
    writing: Mutex<()>,
}

impl Images {
    /// 打开图片目录，删除上次没有写完的临时文件。
    pub fn open(dir: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(&dir)?;
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            if path.extension().is_some_and(|e| e == "tmp") {
                // 删不掉的留到下次启动，不影响使用。
                let _ = fs::remove_file(path);
            }
        }
        Ok(Self { dir, writing: Mutex::new(()) })
    }

    fn path(&self, id: &str) -> io::Result<PathBuf> {
        content_type(id).map(|_| self.dir.join(id)).ok_or_else(|| ErrorKind::InvalidInput.into())
    }

    /// 每张图片的 id 和字节数。
    pub fn list(&self) -> io::Result<Vec<(String, u64)>> {
        let mut images = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            if let Some(id) = entry.file_name().to_str().filter(|id| content_type(id).is_some()) {
                images.push((id.to_owned(), entry.metadata()?.len()));
            }
        }
        Ok(images)
    }

    pub fn has(&self, id: &str) -> bool {
        self.path(id).is_ok_and(|path| path.is_file())
    }

    /// 写完临时文件再改名，中途退出时不会留下残缺的图片。
    pub fn put(&self, id: &str, bytes: &[u8]) -> io::Result<()> {
        let path = self.path(id)?;
        let temp = path.with_extension("tmp");
        let _guard = lock(&self.writing);
        let mut file = File::create(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(temp, path)
    }

    /// 保存下载的图片。内容与 id 不符时不保存，返回 `false`。
    fn put_checked(&self, id: &str, bytes: &[u8]) -> io::Result<bool> {
        let hash: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
        let matches = id.split_once('.').is_some_and(|(name, _)| name == hash);
        if matches {
            self.put(id, bytes)?;
        }
        Ok(matches)
    }

    pub fn remove(&self, id: &str) -> io::Result<()> {
        match fs::remove_file(self.path(id)?) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// 回答 `sprig-image` 协议的请求。图片已在本机，不让 WebView 再存一份缓存。
    pub fn serve(&self, id: &str) -> Response<Vec<u8>> {
        let response = Response::builder().header(header::CACHE_CONTROL, "no-store");
        let found = content_type(id).and_then(|kind| Some((kind, fs::read(self.dir.join(id)).ok()?)));
        match found {
            Some((kind, bytes)) => response.header(header::CONTENT_TYPE, kind).body(bytes),
            None => response.status(StatusCode::NOT_FOUND).body(Vec::new()),
        }
        .expect("响应头都是固定的")
    }

    /// 一段在请求正文里占的字节数。
    fn size(&self, part: &Part) -> io::Result<usize> {
        Ok(match part {
            Part::Text(text) => text.len(),
            Part::Image { image, base64 } => {
                let size = fs::metadata(self.path(image)?)?.len() as usize;
                if *base64 { size.div_ceil(3) * 4 } else { size }
            }
        })
    }

    /// 把各段依次连成请求正文。先算好总长度，边写边扩容要多占一倍内存。
    fn body(&self, parts: Vec<Part>) -> io::Result<Vec<u8>> {
        let mut body = Vec::with_capacity(parts.iter().map(|part| self.size(part)).sum::<io::Result<_>>()?);
        for part in parts {
            match part {
                Part::Text(text) => body.extend_from_slice(text.as_bytes()),
                Part::Image { image, base64 } => {
                    let bytes = fs::read(self.path(&image)?)?;
                    let start = body.len();
                    let size = if base64 { bytes.len().div_ceil(3) * 4 } else { bytes.len() };
                    body.resize(start + size, 0);
                    if base64 {
                        STANDARD.encode_slice(&bytes, &mut body[start..]).map_err(io::Error::other)?;
                    } else {
                        body[start..].copy_from_slice(&bytes);
                    }
                }
            }
        }
        Ok(body)
    }
}

/// 请求正文的一段，与 `src/contracts.ts` 的 `BodyPart` 对应。
#[derive(Deserialize)]
#[serde(untagged)]
enum Part {
    Text(String),
    Image {
        image: String,
        #[serde(default)]
        base64: bool,
    },
}

#[derive(Deserialize)]
pub struct Request {
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: Vec<Part>,
}

/// 发给网页的事件：先是响应的状态和响应头，然后是响应正文的各段（原始字节），最后是 `End`。
#[derive(Serialize)]
#[serde(untagged)]
enum Event {
    Head { status: u16, headers: Vec<(String, String)> },
    End { ok: bool },
}

type Events = Channel<InvokeResponseBody>;
type Fallible<T> = Result<T, Box<dyn Error + Send + Sync>>;

fn emit(events: &Events, event: Event) -> Fallible<()> {
    Ok(events.send(InvokeResponseBody::Json(serde_json::to_string(&event)?))?)
}

/// 正在发送的请求，编号由网页给出。
#[derive(Default)]
pub struct Requests(Mutex<HashMap<u32, JoinHandle<()>>>);

impl Requests {
    pub fn start(&self, app: AppHandle, id: u32, request: Request, events: Events) {
        // 任务结束时要等这里登记完，才能删掉自己的记录。
        let mut running = lock(&self.0);
        let task = spawn(async move {
            let ok = send(&app, request, &events).await.is_ok();
            let _ = emit(&events, Event::End { ok });
            lock(&app.state::<Requests>().0).remove(&id);
        });
        running.insert(id, task);
    }

    pub fn cancel(&self, id: u32) {
        if let Some(task) = lock(&self.0).remove(&id) {
            task.abort();
        }
    }
}

/// 地址限制与 `capabilities/default.json` 中 `tauri-plugin-http` 的相同，重定向由网页拒绝。
fn request(method: &str, url: &str, headers: &HashMap<String, String>) -> Fallible<reqwest::RequestBuilder> {
    let url = reqwest::Url::parse(url)?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
    if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
        return Err("地址不在允许范围内".into());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("Sprig/", env!("CARGO_PKG_VERSION")))
        .build()?;
    Ok(client.request(method.parse()?, url).headers(headers.try_into()?))
}

/// 下载的结果，与 `src/contracts.ts` 的 `ImageStore.receive` 对应。
#[derive(Serialize)]
pub struct Received {
    status: u16,
    saved: bool,
}

/// 下载一张图片存到本机。
pub async fn receive(app: AppHandle, id: String, url: String, headers: HashMap<String, String>) -> Fallible<Received> {
    let response = request("GET", &url, &headers)?.send().await?;
    let status = response.status().as_u16();
    let saved = status == 200 && {
        let bytes = response.bytes().await?;
        spawn_blocking(move || app.state::<Images>().put_checked(&id, &bytes)).await??
    };
    Ok(Received { status, saved })
}

async fn send(app: &AppHandle, Request { method, url, headers, body }: Request, events: &Events) -> Fallible<()> {
    let builder = request(&method, &url, &headers)?;
    let images = app.clone();
    let body = spawn_blocking(move || images.state::<Images>().body(body)).await??;
    let mut response = builder.body(body).send().await?;
    let status = response.status().as_u16();
    // 网页的 `Response` 只接受这个范围内的状态。
    if !(200..=599).contains(&status) {
        return Err("响应的状态无效".into());
    }
    let headers = response.headers().iter();
    let headers = headers.filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_owned())));
    emit(events, Event::Head { status, headers: headers.collect() })?;
    while let Some(chunk) = response.chunk().await? {
        events.send(InvokeResponseBody::Raw(chunk.into()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(c: char, extension: &str) -> String {
        format!("{}.{extension}", c.to_string().repeat(64))
    }

    #[test]
    fn stores_and_serves_images() {
        let dir = std::env::temp_dir().join(format!("sprig-images-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let images = Images::open(dir.clone()).unwrap();
        let (a, b) = (id('a', "jpg"), id('b', "png"));
        images.put(&a, b"\xff\xd8\xff").unwrap();
        images.put(&b, b"1").unwrap();
        images.put(&b, b"2222").unwrap();
        fs::write(dir.join("other.txt"), b"x").unwrap();
        fs::write(dir.join("half.tmp"), b"x").unwrap();
        // 目录不能当文件删除，代替被占用的临时文件。
        fs::create_dir(dir.join("stuck.tmp")).unwrap();
        drop(images);

        let images = Images::open(dir.clone()).unwrap();
        assert!(!dir.join("half.tmp").exists());
        let mut all = images.list().unwrap();
        all.sort();
        assert_eq!(all, [(a.clone(), 3), (b.clone(), 4)]);
        assert!(images.has(&a) && !images.has(&id('c', "png")));

        let found = images.serve(&a);
        assert_eq!(found.headers()[header::CONTENT_TYPE], "image/jpeg");
        assert_eq!(found.body(), b"\xff\xd8\xff");
        assert_eq!(images.serve(&id('c', "png")).status(), StatusCode::NOT_FOUND);

        let image = |image: &str, base64| Part::Image { image: image.into(), base64 };
        let parts = vec![Part::Text("{\"url\":\"".into()), image(&a, true), image(&b, true), Part::Text("图\"}".into())];
        let body = images.body(parts).unwrap();
        assert_eq!(body, "{\"url\":\"/9j/MjIyMg==图\"}".as_bytes());
        assert_eq!(body.capacity(), body.len());
        assert_eq!(images.body(vec![image(&a, false), image(&b, false)]).unwrap(), b"\xff\xd8\xff2222");
        assert!(images.body(vec![image(&id('c', "png"), true)]).is_err());

        images.remove(&a).unwrap();
        images.remove(&a).unwrap();
        assert_eq!(images.list().unwrap(), [(b.clone(), 4)]);

        // "abc" 的 SHA-256。
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.gif";
        assert!(!images.put_checked(abc, b"abd").unwrap());
        assert!(images.put_checked(abc, b"abc").unwrap());
        assert_eq!(images.serve(abc).body(), b"abc");
        assert_eq!(images.list().unwrap().len(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ids_never_leave_the_folder() {
        let images = Images { dir: PathBuf::from("images"), writing: Mutex::new(()) };
        let hash = "0".repeat(64);
        let bad = ["".into(), "sprig.db".into(), hash.clone(), format!("{hash}.exe"), format!("../{hash}.jpg"), format!("{hash}.jpg/.."), id('A', "jpg"), id('é', "jpg")];
        for id in bad {
            assert!(images.path(&id).is_err(), "{id}");
            assert!(images.remove(&id).is_err(), "{id}");
            assert!(!images.has(&id), "{id}");
            assert_eq!(images.serve(&id).status(), StatusCode::NOT_FOUND);
        }
    }

    #[test]
    fn reads_the_request_of_the_page() {
        let json = format!(r#"{{"method":"PUT","url":"https://a.example/x","headers":{{"A":"b"}},"body":["t",{{"image":"{0}","base64":true}},{{"image":"{0}"}}]}}"#, id('a', "gif"));
        let request: Request = serde_json::from_str(&json).unwrap();
        let parts: Vec<_> = request.body.iter().map(|part| match part {
            Part::Text(text) => (text.as_str(), false),
            Part::Image { image, base64 } => (&image[64..], *base64),
        }).collect();
        assert_eq!(parts, [("t", false), (".gif", true), (".gif", false)]);
        assert_eq!(serde_json::to_string(&Event::Head { status: 201, headers: vec![("etag".into(), "1".into())] }).unwrap(), r#"{"status":201,"headers":[["etag","1"]]}"#);
        assert_eq!(serde_json::to_string(&Event::End { ok: true }).unwrap(), r#"{"ok":true}"#);
        assert_eq!(serde_json::to_string(&Received { status: 200, saved: true }).unwrap(), r#"{"status":200,"saved":true}"#);
    }
}
