//! HTTP 与事件流。界面和同步引擎的请求都从这里发出。
use crate::{fail, CallError, Res};
use reqwest::{redirect, Client, Method, Response, Url};
use serde_json::Value;
use std::time::Duration;
use tokio::time::timeout;

const TIMEOUT: Duration = Duration::from_secs(60);
const IDLE: Duration = Duration::from_secs(45); // 服务端每 20 秒发一次保活，超过两轮没有动静视为断线

pub fn client() -> Result<Client, reqwest::Error> {
    // reqwest 不自带加密实现，进程内登记一次即可，重复登记的报错可以忽略。
    #[allow(deprecated)] // ring 不含后量子算法，但体积小，交叉编译安卓时不需要 CMake
    let _ = rustls::crypto::ring::default_provider().install_default();
    let builder = Client::builder().user_agent("tempolist").pool_idle_timeout(Duration::from_secs(4)) // 早于服务端常见的 5 秒，避免用到刚被关掉的连接
        // 会话令牌不能跟着重定向交给别的站点，只在同源内跟随。
        .redirect(redirect::Policy::custom(|a| match a.previous().last() {
            Some(from) if from.origin() == a.url().origin() && a.previous().len() < 5 => a.follow(),
            _ => a.stop(),
        }));
    // shortcut: 安卓只信任内置的公共根证书，不读系统和用户安装的证书。自建站使用私有 CA 时再接入系统信任库。
    #[cfg(target_os = "android")]
    let builder = builder.tls_certs_only(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().filter_map(|c| reqwest::Certificate::from_der(c).ok()));
    builder.build()
}

fn offline<E>(_: E) -> CallError { fail("network", "连不上服务器") }

/// 包括保存在本机的旧工作区。只有本机回环地址能通过明文发送账号和同步数据。
pub(crate) fn server_url(value: &str) -> Res<Url> {
    let url = Url::parse(value).ok().filter(|u| u.has_host() && u.username().is_empty()
        && u.password().is_none() && u.fragment().is_none())
        .ok_or_else(|| fail("invalid", "无效的服务器地址"))?;
    match (url.scheme(), url.host_str()) {
        ("https", _) | ("http", Some("localhost" | "127.0.0.1" | "[::1]")) => Ok(url),
        _ => Err(fail("insecure_server", "服务器必须使用 HTTPS，只有本机回环地址可以使用 HTTP")),
    }
}

async fn send(http: &Client, method: &str, url: &str, token: Option<&str>, body: Option<&Value>) -> Res<Response> {
    let url = server_url(url)?;
    let mut req = http.request(Method::from_bytes(method.as_bytes()).map_err(offline)?, url);
    if let Some(token) = token { req = req.bearer_auth(token) }
    if let Some(body) = body { req = req.header("content-type", "application/json").body(serde_json::to_vec(body)?) }
    let res = req.send().await.map_err(offline)?;
    let status = res.status();
    if status.is_success() { return Ok(res) }
    let to = res.headers().get("location").and_then(|v| v.to_str().ok()).and_then(|l| res.url().join(l).ok());
    if let (true, Some(to)) = (status.is_redirection(), to) {
        return Err(CallError { status: status.as_u16(), ..fail("redirect", &format!("服务器已转到 {}，请改用这个地址", to.origin().ascii_serialization())) });
    }
    let body: Value = res.bytes().await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let detail = |key: &str| body["detail"][key].as_str().map(String::from);
    Err(CallError {
        status: status.as_u16(), code: detail("code").unwrap_or_else(|| "http".into()),
        message: detail("message").unwrap_or_else(|| format!("服务器返回 {}", status.as_u16())),
    })
}
/// 没有内容的响应返回 None。连不上或响应不是 JSON 时 code 为 network。
pub async fn request(http: &Client, method: &str, url: &str, token: Option<&str>, body: Option<&Value>) -> Res<Option<Value>> {
    timeout(TIMEOUT, async {
        let res = send(http, method, url, token, body).await?;
        if res.status().as_u16() == 204 { return Ok(None) }
        serde_json::from_slice(&res.bytes().await.map_err(offline)?).map(Some).map_err(offline)
    }).await.unwrap_or_else(|e| Err(offline(e)))
}

/// 工作区序号的事件流。
pub struct Events { res: Response, buffer: Vec<u8> }
pub async fn events(http: &Client, root: &str, token: Option<&str>) -> Res<Events> {
    let res = timeout(IDLE, send(http, "GET", &format!("{root}/api/v2/events"), token, None)).await.map_err(offline)??;
    Ok(Events { res, buffer: vec![] })
}
impl Events {
    /// 下一个序号。断线、被服务器关闭或长时间没有动静时报错。
    pub async fn next(&mut self) -> Res<i64> {
        loop {
            while let Some(end) = self.buffer.windows(2).position(|w| w == b"\n\n") {
                let block: Vec<u8> = self.buffer.drain(..end + 2).collect();
                if block.starts_with(b"event: closed") { return Err(offline(())) }
                if let Some(data) = block.strip_prefix(b"data: ") {
                    return serde_json::from_slice::<Value>(data).ok().and_then(|v| v["cursor"].as_i64()).ok_or_else(|| offline(()));
                }
            }
            let chunk = timeout(IDLE, self.res.chunk()).await.map_err(offline)?.map_err(offline)?;
            self.buffer.extend_from_slice(&chunk.ok_or_else(|| offline(()))?);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn 仅允许安全站点或本机回环地址() {
        for url in ["https://site.test/api/v2/changes?after=7", "http://localhost:8080", "http://127.0.0.1", "http://[::1]"] {
            assert!(server_url(url).is_ok());
        }
        for url in ["http://localhost.test", "http://192.168.0.1", "http://127.0.0.1.test", "https://user@site.test", "file:///tmp"] {
            assert!(server_url(url).is_err());
        }
    }

    #[tokio::test]
    async fn 请求六十秒没有结果按连不上处理() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", server.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut socket, _) = server.accept().await.unwrap();
            let _ = socket.read(&mut [0; 4096]).await;
            tokio::time::pause();
            std::future::pending::<()>().await
        });
        let start = tokio::time::Instant::now();
        assert_eq!(request(&client().unwrap(), "GET", &url, None, None).await.unwrap_err().code, "network");
        assert_eq!(start.elapsed().as_secs(), 60);
    }
    #[tokio::test]
    async fn 事件流长时间没有动静视为断线() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}", server.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut socket, _) = server.accept().await.unwrap();
            let _ = socket.read(&mut [0; 4096]).await;
            // 序号从中间断开，跨两次读取
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n: keepalive\n\ndata: {\"cur").await;
            tokio::task::yield_now().await;
            let _ = socket.write_all(b"sor\": 7}\n\n").await;
            std::future::pending::<()>().await
        });
        let mut events = events(&client().unwrap(), &root, None).await.unwrap();
        assert_eq!(events.next().await.unwrap(), 7);
        tokio::time::pause(); // 之后时钟自动快进，不用真等 45 秒
        let start = tokio::time::Instant::now();
        assert_eq!(events.next().await.unwrap_err().code, "network");
        assert_eq!(start.elapsed().as_secs(), 45);
    }
}
