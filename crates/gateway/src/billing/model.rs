//! Reserve tokens before an upstream call, then settle from its actual usage.
use std::time::Duration;

use agent_proto::Usage;
use serde_json::{Value, json};
use worker::{
    Delay, Env, Fetch, Headers, Method, RequestRedirect, Response, Result, console_error,
};

use super::post;
use crate::{
    calls::ModelApi,
    platform::{error, expect_ok, random_uuid},
    proxy::{failure, kept_headers, rebuilt, refused},
};

pub enum Admission {
    Ready(Option<Reservation>),
    Refused(Response),
}

pub struct Reservation {
    env: Env,
    id: String,
}

impl Reservation {
    /// A repeated settlement has the same effect if the ledger committed but its response was lost.
    pub async fn finish(self, usage: Option<Usage>) {
        let body = json!({ "id": self.id, "failed": usage.is_none(), "usage": usage });
        for attempt in 0..3 {
            let result = async {
                expect_ok(
                    post(&self.env, "settle", body.clone()).await?,
                    "settling model usage",
                )
                .await
            }
            .await;
            match result {
                Ok(_) => return,
                Err(cause) if attempt == 2 => {
                    console_error!("settlement {} failed: {cause}", self.id)
                }
                Err(_) => Delay::from(Duration::from_millis(100 * (attempt + 1))).await,
            }
        }
    }
}

async fn denial(mut response: Response) -> Result<Admission> {
    let status = response.status_code();
    let problem = response.json::<Value>().await?;
    let (kind, message) = match status {
        402 => (
            "billing_error",
            "Send /topup in a private chat to buy tokens.",
        ),
        403 => ("permission_error", "This account cannot use the service."),
        429 => (
            "rate_limit_error",
            "Your tokens are reserved for a request in progress.",
        ),
        _ => return Err(error("billing admission is unavailable")),
    };
    Ok(Admission::Refused(refused(
        status,
        kind,
        problem["error"].as_str().unwrap_or(message),
    )?))
}

/// The token-count endpoint accepts the input side of a Messages request.
fn count_body(message: &Value) -> Value {
    let mut count = json!({});
    for key in [
        "model",
        "messages",
        "system",
        "tools",
        "tool_choice",
        "thinking",
        "output_config",
        "cache_control",
        "billing_policy",
        "compaction",
        "context_management",
        "mcp_servers",
        "speed",
        "user_profile_id",
        "workspace_id",
    ] {
        if let Some(value) = message.get(key) {
            count[key] = value.clone();
        }
    }
    count
}

/// Bound a single text/tool completion and request its actual token usage on streamed replies.
fn chat_limit(m: &mut Value) -> std::result::Result<&'static str, &'static str> {
    let messages = m["messages"]
        .as_array()
        .ok_or("A messages array is required.")?;
    if messages.is_empty()
        || messages.iter().any(|msg| {
            !(msg["content"].is_string()
                || msg["content"].is_null()
                || msg["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().all(|p| p["type"] == "text")))
        })
        || m.get("n").is_some_and(|n| n != 1)
        || !m["audio"].is_null()
        || !m["web_search_options"].is_null()
        || m["modalities"]
            .as_array()
            .is_some_and(|modes| modes.iter().any(|m| m != "text"))
        || m["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|t| t["type"] != "function"))
    {
        return Err("Only one text completion with function tools is supported.");
    }
    if m.get("max_tokens").is_some() && m.get("max_completion_tokens").is_some() {
        return Err("Specify one output limit.");
    }
    if m["stream"] == true {
        m["stream_options"] = json!({"include_usage":true});
    }
    Ok(if m.get("max_completion_tokens").is_some() {
        "max_completion_tokens"
    } else {
        "max_tokens"
    })
}

/// Responses can reference stored messages and remote files. Pi sends the transcript
/// inline, so only that stateless form is eligible for the deployment's token prices.
fn response_limit(m: &mut Value) -> std::result::Result<&'static str, &'static str> {
    fn text_parts(content: &Value) -> bool {
        content.is_string()
            || content.as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .all(|p| matches!(p["type"].as_str(), Some("input_text" | "output_text")))
            })
    }
    let inline = m["input"].is_string()
        || m["input"].as_array().is_some_and(|items| {
            items.iter().all(|item| match item["type"].as_str() {
                Some("function_call" | "reasoning") => true,
                Some("function_call_output") => text_parts(&item["output"]),
                None | Some("message") => item["role"].is_string() && text_parts(&item["content"]),
                _ => false,
            })
        });
    if !inline
        || !m["previous_response_id"].is_null()
        || !m["conversation"].is_null()
        || !m["prompt"].is_null()
        || m["background"] == true
        || m["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|t| t["type"] != "function"))
    {
        return Err("Only inline text and local function tools are supported.");
    }
    // Pi represents the chat's automatic effort as "none". Some Grok-compatible
    // providers only accept explicit effort on selected models. Omission uses their default.
    if m["reasoning"] == json!({"effort":"none"}) {
        m.as_object_mut()
            .expect("validated response request")
            .remove("reasoning");
    }
    m["store"] = false.into();
    Ok("max_output_tokens")
}

pub fn completion_body(body: &[u8], api: ModelApi) -> std::result::Result<Vec<u8>, &'static str> {
    let mut m: Value = serde_json::from_slice(body).map_err(|_| "Invalid completion request.")?;
    let cap = match api {
        ModelApi::Responses => response_limit(&mut m)?,
        ModelApi::ChatCompletions => chat_limit(&mut m)?,
        ModelApi::Messages => return Err("Unsupported completion format."),
    };
    if m.get(cap).is_none() {
        m[cap] = 4096.into();
    }
    if !m[cap].as_u64().is_some_and(|v| v > 0 && v <= 100_000_000) {
        return Err("Invalid output limit.");
    }
    serde_json::to_vec(&m).map_err(|_| "Invalid completion request.")
}

pub async fn prepare(
    env: &Env,
    user: &str,
    path: &str,
    count_target: &str,
    headers: &Headers,
    body: &mut Vec<u8>,
) -> Result<Admission> {
    if path.trim_end_matches('/').ends_with("/count_tokens") {
        let response = post(env, "access", json!({ "user": user })).await?;
        return if response.status_code() == 200 {
            Ok(Admission::Ready(None))
        } else {
            denial(response).await
        };
    }
    let id = random_uuid();
    let mut hold = json!({ "id": id, "user": user });
    let mut response = post(env, "reserve", hold.clone()).await?;
    if response.status_code() != 200 {
        return denial(response).await;
    }
    let decision: Value = response.json().await?;
    if decision["count_required"] == true {
        let mut message: Value = serde_json::from_slice(body)?;
        let path = path.trim_end_matches('/');
        let completion = path != "/v1/messages";
        let cap = match path {
            "/v1/responses" => "max_output_tokens",
            "/v1/chat/completions" if message.get("max_completion_tokens").is_some() => {
                "max_completion_tokens"
            }
            _ => "max_tokens",
        };
        let Some(output) = message[cap]
            .as_u64()
            .filter(|n| *n > 0 && *n <= 100_000_000)
        else {
            return Ok(Admission::Refused(refused(
                400,
                "invalid_request_error",
                "A positive max_tokens limit is required.",
            )?));
        };
        let estimate = if completion {
            // Compatible providers need not expose a count endpoint. Reserve against the UTF-8
            // request size plus framing; settle from the provider's actual usage.
            body.len() as u64 + 32
        } else {
            let request = rebuilt(
                Method::Post,
                count_target,
                headers.clone(),
                &serde_json::to_vec(&count_body(&message))?,
                RequestRedirect::Manual,
            )?;
            let mut count = Fetch::Request(request).send().await?;
            if !(200..300).contains(&count.status_code()) {
                let status = count.status_code();
                let headers = kept_headers(&count)?;
                return Ok(Admission::Refused(failure(
                    status,
                    &count.bytes().await?,
                    headers,
                )?));
            }
            count.json::<Value>().await?["input_tokens"]
                .as_u64()
                .ok_or_else(|| error("upstream did not count input tokens"))?
        };
        let minimum = message["thinking"]["budget_tokens"]
            .as_u64()
            .unwrap_or(0)
            .saturating_add(1);
        let minimum = if path == "/v1/responses" {
            minimum.max(16)
        } else {
            minimum
        };
        if minimum > output {
            return Ok(Admission::Refused(refused(
                400,
                "invalid_request_error",
                "The output limit is below the minimum for this request.",
            )?));
        }
        hold["input"] = estimate.into();
        hold["output"] = output.into();
        hold["min_output"] = minimum.into();
        let mut response = post(env, "reserve", hold).await?;
        if response.status_code() != 200 {
            return denial(response).await;
        }
        let decision = response.json::<Value>().await?;
        if let Some(limit) = decision["max_output"]
            .as_u64()
            .filter(|limit| *limit < output)
        {
            message[cap] = limit.into();
            *body = serde_json::to_vec(&message)?;
        }
    }
    Ok(Admission::Ready(Some(Reservation {
        env: env.clone(),
        id,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counting_uses_the_same_input_as_generation() {
        let request = json!({"model":"a","messages":[],"tools":[1],"system":"s","cache_control":{"type":"ephemeral"},"max_tokens":100,"stream":true});
        let count = count_body(&request);
        assert_eq!(
            count,
            json!({"model":"a","messages":[],"tools":[1],"system":"s","cache_control":{"type":"ephemeral"}})
        );
    }
}
