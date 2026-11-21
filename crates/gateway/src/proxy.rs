//! The routes agent containers call: `/llm/*` to the LLM gateway, and `/mcp` and `/file`
//! to the shared MCP container. All accept only a valid session token and replace it with
//! the real upstream credential or identity, so no upstream secret ever enters a container.
//! Nor does anything that says which gateway it is: see [`scrub`].
//!
//! A valid token is not enough by itself, because the agent can read its own: see
//! [`calls`] for what else a request has to be.

use agent_proto::{
    Usage,
    token::{self, Claims},
};
use futures_util::{Stream, StreamExt, stream};
use serde_json::json;
use wasm_bindgen::JsValue;
use worker::{
    ByteStream, Context, Env, Fetch, Headers, Method, Request, RequestInit, RequestRedirect,
    Response, Result, Stub, console_error, js_sys::Uint8Array,
};

use crate::{
    billing::{self, model::Reservation},
    calls::{self, Admission, Refusal},
    config::{Config, LlmAuth},
    mcp_host::{MCP_BINDING, MCP_INSTANCE},
    metering::{SseUsage, json_usage},
    platform::{error, now_ms},
    scrub::{self, SseScrub},
    session::{ADMIT_PATH, SESSION_BINDING, USAGE_PATH},
};

/// Header telling the MCP server which session a call belongs to. Set here from the
/// verified token; a value sent by the container is discarded.
const SESSION_HEADER: &str = "x-agent-session";

fn authenticate(request: &Request, cfg: &Config) -> Result<Option<Claims>> {
    let headers = request.headers();
    let presented = match headers.get("authorization")? {
        Some(value) => Some(value),
        None => headers.get("x-api-key")?,
    };
    Ok(presented.and_then(|value| {
        let token = token::from_header(&value);
        token::verify(cfg.token_secret.as_bytes(), token, now_ms() / 1000).ok()
    }))
}

/// What a chat is told when a model call is refused for the day's budget. Claude Code
/// prints it into the turn's result, which is how it reaches the chat.
const OVER_BUDGET: &str = "Today's usage limit for this chat is used up.";

/// A refusal of this Worker's own, in the shape of an Anthropic API error, which Claude
/// Code reports cleanly.
pub(crate) fn refused(status: u16, kind: &str, message: &str) -> Result<Response> {
    let body = json!({ "type": "error", "error": { "type": kind, "message": message } });
    Ok(Response::from_json(&body)?.with_status(status))
}

fn unauthorized() -> Result<Response> {
    refused(
        401,
        "authentication_error",
        "invalid or expired session token",
    )
}

/// Asks the chat's session whether the token is still its container's and, for a model
/// call, whether today's budget allows another. Returns the answer to give in place of
/// going on, if the session refuses.
///
/// A session that cannot be asked is an error, not a yes: the caller answers with a
/// failure that Claude Code tries again.
async fn admit(env: &Env, claims: &Claims, spends: bool) -> Result<Response> {
    let asked = Admission {
        expires_at: claims.expires_at,
        spends,
    };
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_body(Some(JsValue::from_str(&serde_json::to_string(&asked)?)));
    let question = Request::new_with_init(&format!("https://session{ADMIT_PATH}"), &init)?;
    let answer = env
        .durable_object(SESSION_BINDING)?
        .get_by_name(&claims.session)?
        .fetch_with_request(question)
        .await?;
    let status = answer.status_code();
    match Refusal::from_status(status) {
        Some(Refusal::Stale) => unauthorized(),
        Some(Refusal::OverBudget) => refused(402, "billing_error", OVER_BUDGET),
        None if status == 403 => {
            refused(403, "permission_error", "A billable turn must be active.")
        }
        None if status == 200 => Ok(answer),
        None => Err(error(format!(
            "the session answered {status} when asked about a token"
        ))),
    }
}

/// Copies the request headers minus credentials and everything describing the hop from
/// the container to this Worker.
fn forwarded_headers(request: &Request) -> Result<Headers> {
    const DROPPED: [&str; 10] = [
        "authorization",
        "cookie",
        "x-api-key",
        "host",
        "content-length",
        "connection",
        "cdn-loop",
        "x-real-ip",
        SESSION_HEADER,
        billing::PAYER_HEADER,
    ];
    let headers = Headers::new();
    for (name, value) in request.headers().entries() {
        let name = name.to_ascii_lowercase();
        let hop = name.starts_with("cf-") || name.starts_with("x-forwarded-");
        if !hop && !DROPPED.contains(&name.as_str()) {
            headers.append(&name, &value)?;
        }
    }
    Ok(headers)
}

/// A request for `target` with a body that has been read already.
pub(crate) fn rebuilt(
    method: Method,
    target: &str,
    headers: Headers,
    body: &[u8],
    redirect: RequestRedirect,
) -> Result<Request> {
    let mut init = RequestInit::new();
    init.with_method(method)
        .with_headers(headers)
        .with_redirect(redirect);
    if !body.is_empty() {
        init.with_body(Some(JsValue::from(Uint8Array::from(body))));
    }
    Request::new_with_init(target, &init)
}

/// Rebuilds the request for `target`. The body is buffered: these are JSON requests, and
/// a buffered body can be sent anywhere without the caveats of a streamed one.
async fn retarget(mut request: Request, target: &str, headers: Headers) -> Result<Request> {
    let body = request.bytes().await?;
    rebuilt(
        request.method(),
        target,
        headers,
        &body,
        RequestRedirect::Follow,
    )
}

/// How much of what the gateway said goes into one line of the log.
const LOGGED_CHARS: usize = 2000;

fn excerpt(said: &[u8]) -> String {
    String::from_utf8_lossy(said)
        .chars()
        .take(LOGGED_CHARS)
        .collect()
}

/// The headers of the gateway's response that are passed on.
pub(crate) fn kept_headers(response: &Response) -> Result<Headers> {
    let headers = Headers::new();
    for name in scrub::KEPT_HEADERS {
        if let Some(value) = response.headers().get(name)? {
            headers.set(name, &value)?;
        }
    }
    Ok(headers)
}

/// The answer to a model call that failed, in place of the gateway's own: what kind of
/// failure it was, and nothing about where it happened.
pub(crate) fn failure(status: u16, said: &[u8], headers: Headers) -> Result<Response> {
    // Never forward provider credentials to a redirect destination.
    let status = if (300..400).contains(&status) {
        502
    } else {
        status
    };
    headers.set("content-type", "application/json")?;
    let body = scrub::error_body(Some(status), said);
    Ok(Response::from_json(&body)?
        .with_status(status)
        .with_headers(headers))
}

/// An event stream on its way to the container, with the errors in it replaced. What
/// they said is logged for `session`.
fn scrubbed(body: ByteStream, session: String) -> impl Stream<Item = Result<Vec<u8>>> {
    stream::unfold(Some((body, SseScrub::default())), move |state| {
        let session = session.clone();
        async move {
            let (mut body, mut scrub) = state?;
            loop {
                let next = body.next().await;
                let ended = next.is_none();
                let out = match next {
                    Some(Ok(chunk)) => scrub.feed(&chunk),
                    Some(Err(error)) => return Some((Err(error), None)),
                    None => scrub.finish(),
                };
                for said in scrub.replaced.drain(..) {
                    let said = excerpt(said.as_bytes());
                    console_error!("{session}: the gateway failed inside its answer: {said}");
                }
                // Nothing to send yet means a line that has not arrived in full.
                match (out.is_empty(), ended) {
                    (false, false) => return Some((Ok(out), Some((body, scrub)))),
                    (false, true) => return Some((Ok(out), None)),
                    (true, true) => return None,
                    (true, false) => {}
                }
            }
        }
    })
}

/// `POST /llm/v1/messages[/count_tokens]` → the same path under `LLM_BASE_URL`. The
/// response, usually an event stream, is passed back as it arrives, and a copy of it is
/// read for the tokens it reports.
///
/// Nothing else is passed on, and nothing for a model other than the deployment's or
/// past the chat's budget; see [`calls`].
///
/// An error is not passed back as it arrives, whichever way the gateway reports it: with
/// a status, inside the stream, or as a success that is none. The container gets one of
/// our own making and the log gets the gateway's.
pub async fn llm(request: Request, env: &Env, ctx: &Context, cfg: &Config) -> Result<Response> {
    let Some(claims) = authenticate(&request, cfg)? else {
        return unauthorized();
    };
    let session = &claims.session;
    let answered = async {
        let admission = admit(env, &claims, true).await?;
        if admission.status_code() != 200 {
            return Ok(admission);
        }
        let payer = if cfg.billing_enabled {
            Some(
                admission
                    .headers()
                    .get(billing::PAYER_HEADER)?
                    .ok_or_else(|| error("missing payer"))?,
            )
        } else {
            None
        };
        forward(request, env, ctx, cfg, session, payer.as_deref()).await
    };
    answered.await.or_else(|error| {
        // Not returned as it is: the runtime's own errors can quote the address that
        // was being called.
        console_error!("{session}: a model call failed in the Worker: {error}");
        failure(502, b"", Headers::new())
    })
}

async fn forward(
    mut request: Request,
    env: &Env,
    ctx: &Context,
    cfg: &Config,
    session: &str,
    payer: Option<&str>,
) -> Result<Response> {
    let url = request.url()?;
    let path = url.path().strip_prefix("/llm").unwrap_or_default();
    let method = request.method();
    // The endpoint, credential and protocol for a model request come from one snapshot.
    let saved = if cfg.billing_enabled {
        match billing::provider(env).await {
            Ok(provider) => provider,
            Err(_) => {
                return refused(
                    503,
                    "api_error",
                    "Model provider settings are temporarily unavailable.",
                );
            }
        }
    } else {
        Default::default()
    };
    let profile = saved.profile.as_ref().unwrap_or(&cfg.model_profile);
    let connection = saved.connection.as_ref().or(cfg.model_provider.as_ref());
    if method == Method::Get && path == "/config" {
        let Some(model) = profile.primary().filter(|_| connection.is_some()) else {
            return refused(
                503,
                "api_error",
                "The model provider is not configured. Contact the operator.",
            );
        };
        // Explicitly select the wire-format options the runner can read.
        let mut selection = json!({"api_format": profile.api_format.name(), "model": model});
        if profile.api_format == calls::ModelApi::ChatCompletions {
            let compat = match profile.provider.as_str() {
                "openai" => Some(json!({"maxTokensField":"max_completion_tokens"})),
                "deepseek" => Some(
                    json!({"thinkingFormat":"deepseek","requiresReasoningContentOnAssistantMessages":true}),
                ),
                "xai" => Some(json!({"supportsReasoningEffort":false})),
                _ => None,
            };
            if let Some(compat) = compat {
                selection["chat_compat"] = compat;
            }
        }
        let mut response = Response::from_json(&selection)?;
        response.headers_mut().set("cache-control", "no-store")?;
        return Ok(response);
    }
    // Log rejected protocols and model IDs so an operator can diagnose configuration changes.
    if !profile.api_format.admits(method.as_ref(), path) {
        console_error!("{session}: refused {method} {path}, which is not a model call");
        return refused(404, "not_found_error", "There is nothing at this address.");
    }
    let mut body = request.bytes().await?;
    if !calls::names_a_configured_model(
        &body,
        profile.primary(),
        profile.small_model.as_deref().filter(|id| !id.is_empty()),
    ) {
        let named = calls::named_model(&body).unwrap_or_default();
        let named = excerpt(named.as_bytes());
        console_error!(
            "{session}: refused a call for the model {named:?}, which is not configured"
        );
        return refused(403, "permission_error", "This model is not available here.");
    }
    let query = url
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    if profile.api_format != calls::ModelApi::Messages {
        match billing::model::completion_body(&body, profile.api_format) {
            Ok(normalized) => body = normalized,
            Err(reason) => return refused(400, "invalid_request_error", reason),
        }
    }

    let Some(provider) = connection else {
        return refused(
            503,
            "api_error",
            "The model provider is not configured. Contact the operator.",
        );
    };
    // A dashboard profile takes an API base path verbatim. The three versioned
    // first-party presets also accept their bare origins. Older configurations
    // have always appended /v1 to the base path.
    let raw = &provider.base_url;
    let add_version = match &saved.profile {
        None => !raw.ends_with("/v1"),
        Some(profile) => {
            matches!(profile.provider.as_str(), "openai" | "anthropic" | "xai")
                && worker::Url::parse(raw).is_ok_and(|url| url.path() == "/")
        }
    };
    let base = if add_version {
        format!("{raw}/v1")
    } else {
        raw.clone()
    };
    let endpoint = path.strip_prefix("/v1").expect("admitted model endpoint");
    let target = format!("{base}{endpoint}{query}");
    let headers = forwarded_headers(&request)?;
    match profile.auth_style {
        LlmAuth::Bearer => headers.set("authorization", &format!("Bearer {}", provider.api_key))?,
        LlmAuth::ApiKey => headers.set("x-api-key", &provider.api_key)?,
    }
    let reservation = if let Some(user) = payer {
        let count_target = format!("{base}/messages/count_tokens{query}");
        match billing::model::prepare(env, user, path, &count_target, &headers, &mut body).await? {
            billing::model::Admission::Ready(reservation) => reservation,
            billing::model::Admission::Refused(response) => return Ok(response),
        }
    } else {
        None
    };
    let upstream = async {
        Fetch::Request(rebuilt(
            method,
            &target,
            headers,
            &body,
            RequestRedirect::Manual,
        )?)
        .send()
        .await
    }
    .await;
    let mut response = match upstream {
        Ok(response) => response,
        Err(cause) => {
            if let Some(hold) = reservation {
                ctx.wait_until(hold.finish(None));
            }
            return Err(cause);
        }
    };
    let status = response.status_code();
    let headers = kept_headers(&response)?;
    if !(200..300).contains(&status) {
        if let Some(hold) = reservation {
            ctx.wait_until(hold.finish(None));
        }
        let said = response.bytes().await.unwrap_or_default();
        let logged = excerpt(&said);
        console_error!("{session}: the gateway answered {status}: {logged}");
        return failure(status, &said, headers);
    }

    // Metering must never cost the agent its answer: anything that goes wrong with the
    // copy is logged and the original is returned regardless.
    let stub = env
        .durable_object(SESSION_BINDING)
        .and_then(|namespace| namespace.get_by_name(session));
    match response.cloned() {
        Ok(copy) => ctx.wait_until(async move {
            if let Err(error) = meter(copy, stub, reservation).await {
                console_error!("metering a model call failed: {error}");
            }
        }),
        Err(error) => console_error!("a model call could not be metered: {error}"),
    }

    let streamed = headers
        .get("content-type")?
        .is_some_and(|kind| kind.starts_with("text/event-stream"));
    if streamed {
        let body = scrubbed(response.stream()?, session.to_owned());
        return Ok(Response::from_stream(body)?
            .with_status(status)
            .with_headers(headers));
    }
    let body = response.bytes().await?;
    if !scrub::is_answer(&body) {
        let logged = excerpt(&body);
        console_error!("{session}: the gateway answered {status} with no answer: {logged}");
        return failure(502, &body, headers);
    }
    Ok(Response::from_bytes(body)?
        .with_status(status)
        .with_headers(headers))
}

/// Reads a copy of a model response to its end and reports the tokens to the session.
async fn meter(
    mut copy: Response,
    session: Result<Stub>,
    reservation: Option<Reservation>,
) -> Result<()> {
    let streamed = copy
        .headers()
        .get("content-type")?
        .is_some_and(|kind| kind.starts_with("text/event-stream"));
    let usage = if streamed {
        let mut scanner = SseUsage::default();
        let mut body = copy.stream()?;
        // A stream that breaks off still counts for what it had reported by then.
        while let Some(Ok(chunk)) = body.next().await {
            scanner.feed(&chunk);
        }
        scanner.finish()
    } else {
        let body = copy.bytes().await?;
        (reservation.is_none() || scrub::is_answer(&body)).then(|| json_usage(&body))
    };
    if let Some(hold) = reservation {
        hold.finish(usage).await;
    }
    let tokens = usage.as_ref().map_or(0, Usage::billable);
    if tokens == 0 {
        return Ok(());
    }

    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_body(Some(JsValue::from_str(
            &json!({ "tokens": tokens }).to_string(),
        )));
    let report = Request::new_with_init(&format!("https://session{USAGE_PATH}"), &init)?;
    session?.fetch_with_request(report).await.map(drop)
}

/// `ANY /mcp[/...]` and `/file` → the shared MCP container, by way of its Durable Object.
/// The path is kept, and the container's own proxy tells the two apart.
pub async fn mcp(request: Request, env: &Env, cfg: &Config) -> Result<Response> {
    let Some(claims) = authenticate(&request, cfg)? else {
        return unauthorized();
    };
    // The MCP server acts in the chat's name, which a token that has left its container
    // must not be able to borrow.
    let admission = admit(env, &claims, false).await?;
    if admission.status_code() != 200 {
        return Ok(admission);
    }
    if cfg.billing_enabled {
        let user = admission
            .headers()
            .get(billing::PAYER_HEADER)?
            .ok_or_else(|| error("missing payer"))?;
        if !billing::member_allowed(env, &user).await? {
            return refused(
                403,
                "permission_error",
                "Chat access is closed or this account has no access.",
            );
        }
    }
    let url = request.url()?;
    let query = url
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    let base = match &cfg.dev_mcp_url {
        Some(url) => url.clone(),
        // `localhost` is what an rmcp server accepts as `Host` out of the box.
        None => format!("http://localhost:{}", agent_proto::MCP_PORT),
    };
    let target = format!("{base}{}{query}", url.path());

    let headers = forwarded_headers(&request)?;
    headers.set(SESSION_HEADER, &claims.session)?;
    let forwarded = retarget(request, &target, headers).await?;
    if cfg.dev_mcp_url.is_some() {
        return Fetch::Request(forwarded).send().await;
    }
    env.durable_object(MCP_BINDING)?
        .get_by_name(MCP_INSTANCE)?
        .fetch_with_request(forwarded)
        .await
}
