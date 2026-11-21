//! A short-lived MCP client used only to establish container readiness.

use std::{future::Future, io::Cursor, pin::pin, rc::Rc, time::Duration};

use agent_proto::MCP_PORT;
use futures_util::{
    StreamExt, TryStreamExt,
    future::{Either, select},
};
use serde_json::{Value, json};
use sse_stream::SseStream;
use worker::{
    Delay, Fetcher, Headers, Method, Request, RequestInit, RequestRedirect, Response, Result,
    State, web_sys,
};

use crate::platform::{error, now_ms};

const START_TIMEOUT_MS: u64 = 30_000;
const POLL_MS: u64 = 200;
// The versions and maximum message size supported by the packaged Pi MCP client.
const VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BYTES: usize = 16 * 1024 * 1024;

async fn until<T>(deadline: u64, work: impl Future<Output = Result<T>>) -> Result<T> {
    let left = deadline.saturating_sub(now_ms());
    if left > 0 {
        let work = pin!(work);
        let timer = pin!(Delay::from(Duration::from_millis(left)));
        if let Either::Left((result, _)) = select(work, timer).await {
            return result;
        }
    }
    Err(error("MCP readiness deadline elapsed"))
}

async fn send(
    port: &Fetcher,
    headers: &Headers,
    method: Method,
    body: Option<Value>,
    deadline: u64,
) -> Result<Response> {
    let mut init = RequestInit::new();
    init.with_method(method)
        .with_headers(headers.clone())
        .with_redirect(RequestRedirect::Manual)
        .with_body(body.map(|value| value.to_string().into()));
    let init: web_sys::RequestInit = (&init).into();
    let signal = web_sys::AbortSignal::timeout_with_f64(deadline.saturating_sub(now_ms()) as f64);
    init.set_signal(Some(&signal));
    let request = web_sys::Request::new_with_str_and_init(
        &format!("http://localhost:{MCP_PORT}/mcp"),
        &init,
    )?;
    let response = port.fetch_request(Request::from(request)).await?;
    match response.status_code() {
        200..300 => Ok(response),
        status => Err(error(format!("MCP probe received HTTP {status}"))),
    }
}

fn rpc_result(mut message: Value, id: u64) -> Result<Option<Value>> {
    if message["jsonrpc"] != "2.0" {
        return Err(error("invalid MCP JSON-RPC envelope"));
    }
    if message.get("method").is_some() || message["id"].as_u64() != Some(id) {
        return Ok(None); // SSE can carry server requests or notifications before the reply.
    }
    if message.get("error").is_some() || !message["result"].is_object() {
        return Err(error("MCP probe received an unsuccessful RPC reply"));
    }
    Ok(Some(message["result"].take()))
}

async fn reply(mut response: Response, id: u64) -> Result<Value> {
    let kind = response.headers().get("content-type")?.unwrap_or_default();
    let mut bytes = 0;
    let mut body = response.stream()?.map(|chunk| {
        let chunk = chunk?;
        bytes += chunk.len();
        if bytes > MAX_BYTES {
            return Err(error("MCP probe reply is too large"));
        }
        Ok(chunk)
    });
    match kind
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "application/json" => {
            let mut data = Vec::new();
            while let Some(chunk) = body.try_next().await? {
                data.extend(chunk);
            }
            if let Some(result) = rpc_result(serde_json::from_slice(&data)?, id)? {
                return Ok(result);
            }
        }
        "text/event-stream" => {
            let mut events = SseStream::from_bytes_stream(body.map_ok(Cursor::new));
            while let Some(event) = events.next().await {
                let event = event.map_err(|_| error("invalid MCP event stream"))?;
                if matches!(event.event.as_deref(), None | Some("message"))
                    && let Some(data) = event.data.filter(|data| !data.trim().is_empty())
                    && let Some(result) = rpc_result(serde_json::from_str(&data)?, id)?
                {
                    return Ok(result);
                }
            }
        }
        _ => return Err(error("MCP probe received an unsupported content type")),
    }
    Err(error("MCP probe did not receive its RPC reply"))
}

async fn probe(port: &Fetcher, state: &State, deadline: u64) -> Result<()> {
    let headers = Headers::new();
    headers.set("accept", "application/json, text/event-stream")?;
    headers.set("content-type", "application/json")?;
    let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":VERSIONS[0],"capabilities":{},"clientInfo":{"name":"agent-worker-readiness","version":"1"}
    }});
    let response = until(
        deadline,
        send(port, &headers, Method::Post, Some(init), deadline),
    )
    .await?;
    let session = response.headers().get("mcp-session-id")?;
    if let Some(id) = &session {
        headers.set("mcp-session-id", id)?;
    }

    let outcome = until(deadline, async {
        let init = reply(response, 1).await?;
        let version = init["protocolVersion"]
            .as_str()
            .filter(|v| VERSIONS.contains(v))
            .ok_or_else(|| error("unsupported MCP protocol version"))?;
        if !init["capabilities"].is_object()
            || !init["serverInfo"]["name"].is_string()
            || !init["serverInfo"]["version"].is_string()
            || init.get("instructions").is_some_and(|v| !v.is_string())
        {
            return Err(error("invalid MCP initialization result"));
        }
        headers.set("mcp-protocol-version", version)?;
        let initialized = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
        let accepted = send(port, &headers, Method::Post, Some(initialized), deadline).await?;
        if !matches!(accepted.status_code(), 202 | 204) {
            return Err(error("MCP server did not acknowledge initialization"));
        }
        if let Some(capability) = init["capabilities"].get("tools") {
            if !capability.is_object() {
                return Err(error("invalid MCP tools capability"));
            }
            let list = json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}});
            let result = reply(
                send(port, &headers, Method::Post, Some(list), deadline).await?,
                2,
            )
            .await?;
            if !result["tools"].as_array().is_some_and(|tools| {
                tools
                    .iter()
                    .all(|t| t["name"].is_string() && t["inputSchema"].is_object())
            }) || result
                .get("nextCursor")
                .is_some_and(|v| !v.is_null() && !v.is_string())
            {
                return Err(error("invalid MCP tool list"));
            }
        }
        Ok(())
    })
    .await;

    if session.is_some() {
        // A server may refuse DELETE. Even a malformed or timed-out probe must attempt
        // to release its own session, independently of the startup deadline.
        let port = port.clone();
        state.wait_until(async move {
            let end = now_ms() + 1_000;
            let _ = until(end, send(&port, &headers, Method::Delete, None, end)).await;
        });
    }
    outcome
}

pub(super) async fn wait(port: Fetcher, state: Rc<State>) -> std::result::Result<(), String> {
    let deadline = now_ms() + START_TIMEOUT_MS;
    loop {
        let Err(cause) = probe(&port, &state, deadline).await else {
            return Ok(());
        };
        let remaining = deadline.saturating_sub(now_ms());
        if remaining == 0 {
            return Err(cause.to_string());
        }
        Delay::from(Duration::from_millis(POLL_MS.min(remaining))).await;
        if now_ms() >= deadline {
            return Err(cause.to_string());
        }
    }
}
