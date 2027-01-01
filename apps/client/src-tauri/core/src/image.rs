//! 图片只通过工作区服务端收发。WebView 桥接使用 base64，HTTP 传输原始二进制。
use crate::{fail, CallError, Res};
use base64::{prelude::BASE64_STANDARD, Engine};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const LIMIT: usize = 20_000_000;
const FORMATS: [&str; 6] = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif"];

#[derive(Deserialize)]
struct Request {
    server: String,
    token: String,
    digest: Option<String>,
    mime: Option<String>,
    data: Option<String>,
}
fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn invalid() -> CallError { fail("invalid_image", "图片数据或格式无效") }
fn too_large() -> CallError { fail("image_too_large", "单张图片不能超过 20 MB") }
fn offline(_: reqwest::Error) -> CallError { fail("network", "连不上服务器") }

pub async fn request(http: Client, args: Value) -> Res<Value> {
    let r: Request = serde_json::from_value(args).map_err(|_| invalid())?;
    let url = crate::net::server_url(&format!("{}/api/v2/images", r.server.trim_end_matches('/')))?;
    if url.query().is_some() { return Err(fail("invalid", "无效的服务器地址")) }
    if r.token.is_empty() { return Err(fail("unauthorized", "请重新登录")) }
    let (req, uploaded) = match (r.digest, r.mime, r.data) {
        (Some(id), None, None) if valid_id(&id) => (http.get(format!("{url}/{id}")), None),
        (None, Some(mime), Some(data)) if FORMATS.contains(&mime.as_str()) => {
            if data.len() > LIMIT.div_ceil(3) * 4 { return Err(too_large()) }
            let bytes = BASE64_STANDARD.decode(data).map_err(|_| invalid())?;
            let size = bytes.len();
            if size == 0 { return Err(invalid()) }
            if size > LIMIT { return Err(too_large()) }
            (http.post(url).header("content-type", mime).body(bytes), Some(size))
        }
        _ => return Err(invalid()),
    };
    let mut res = req.bearer_auth(r.token).timeout(Duration::from_secs(60)).send().await.map_err(offline)?;
    let status = res.status();
    let download = status.is_success() && uploaded.is_none();
    let mime = res.headers().get("content-type").and_then(|v| v.to_str().ok())
        .unwrap_or_default().split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    if download && !FORMATS.contains(&mime.as_str()) { return Err(invalid()) }
    // 不依赖 Content-Length，无长度的分块响应也要限流。元数据与错误信息最多 64 KiB。
    let limit = if download { LIMIT } else { 65_536 };
    if res.content_length().is_some_and(|size| size > limit as u64) { return Err(too_large()) }
    let mut body = Vec::new();
    while let Some(bytes) = res.chunk().await.map_err(offline)? {
        if body.len() + bytes.len() > limit { return Err(too_large()) }
        body.extend_from_slice(&bytes);
    }
    if !status.is_success() {
        let error = serde_json::from_slice::<Value>(&body).unwrap_or_default();
        let detail = &error["detail"];
        return Err(CallError {
            status: status.as_u16(),
            code: detail["code"].as_str().unwrap_or("http").into(),
            message: detail["message"].as_str().unwrap_or("图片请求失败").into(),
        })
    }
    if let Some(size) = uploaded {
        let meta: Value = serde_json::from_slice(&body).map_err(|_| invalid())?;
        if !meta["id"].as_str().is_some_and(valid_id) || meta["size"].as_u64() != Some(size as u64)
            || !FORMATS.contains(&meta["type"].as_str().unwrap_or_default()) { return Err(invalid()) }
        return Ok(meta)
    }
    if body.is_empty() { return Err(invalid()) }
    let mut result = json!({ "type": mime });
    result["data"] = Value::String(BASE64_STANDARD.encode(body));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn 远端明文地址在读取令牌和图片前拒绝() {
        let args = json!({"server":"http://example.invalid", "token":""});
        assert_eq!(request(crate::net::client().unwrap(), args).await.unwrap_err().code, "insecure_server");
    }

    #[tokio::test]
    async fn 非法图片请求在联网前拒绝() {
        let http = crate::net::client().unwrap();
        for mut args in [
            json!({"digest": "../outside"}),
            json!({"digest": "A".repeat(64)}),
            json!({"mime":"image/svg+xml", "data":"YWJj"}),
            json!({"mime":"image/png", "data":"!"}),
            json!({"mime":"image/png", "data":""}),
        ] {
            args["server"] = json!("https://example.invalid");
            args["token"] = json!("test");
            assert_eq!(request(http.clone(), args).await.unwrap_err().code, "invalid_image");
        }
    }
}
