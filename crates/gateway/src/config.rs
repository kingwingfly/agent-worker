//! Deployment settings, read from the Worker's variables and secrets.

use serde::Deserialize;
use worker::{Env, Result};

use crate::{calls::ModelApi, platform::error};

/// How the LLM gateway wants its credential presented.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum LlmAuth {
    /// `Authorization: Bearer <key>`
    #[serde(rename = "bearer")]
    Bearer,
    /// `x-api-key: <key>`
    #[serde(rename = "x-api-key")]
    ApiKey,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AllowedUsers {
    Anyone,
    Only(Vec<i64>),
}

impl AllowedUsers {
    /// `*` admits everyone; otherwise a comma separated list of Telegram user ids.
    /// Unset admits nobody, since every message costs the operator tokens.
    fn parse(value: Option<&str>) -> Self {
        match value.map(str::trim) {
            Some("*") => Self::Anyone,
            Some(list) => Self::Only(
                list.split(',')
                    .filter_map(|id| id.trim().parse().ok())
                    .collect(),
            ),
            None => Self::Only(Vec::new()),
        }
    }

    pub fn admits(&self, user_id: i64) -> bool {
        match self {
            Self::Anyone => true,
            Self::Only(ids) => ids.contains(&user_id),
        }
    }
}

#[derive(Clone, Deserialize)]
pub struct ModelProvider {
    pub base_url: String,
    pub api_key: String,
}

#[derive(Clone, Deserialize)]
pub struct ModelProfile {
    pub api_format: ModelApi,
    pub auth_style: LlmAuth,
    pub model: Option<String>,
    pub small_model: Option<String>,
    pub provider: String,
}

impl ModelProfile {
    pub fn primary(&self) -> Option<&str> {
        self.model
            .as_deref()
            .or_else(|| (self.api_format == ModelApi::Messages).then_some("claude-sonnet-4-5"))
    }
}

#[derive(Default)]
pub struct ProviderOverride {
    pub connection: Option<ModelProvider>,
    pub profile: Option<ModelProfile>,
}

/// Hardware tier passed to `ctx.container.start({ instance })` under Durable Object
/// container scheduling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerInstance {
    Lite,
    Basic,
    Standard1,
    Standard2,
    Standard3,
    Standard4,
}

impl ContainerInstance {
    fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "lite" => Some(Self::Lite),
            "basic" => Some(Self::Basic),
            "standard-1" => Some(Self::Standard1),
            "standard-2" => Some(Self::Standard2),
            "standard-3" => Some(Self::Standard3),
            "standard-4" => Some(Self::Standard4),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Lite => "lite",
            Self::Basic => "basic",
            Self::Standard1 => "standard-1",
            Self::Standard2 => "standard-2",
            Self::Standard3 => "standard-3",
            Self::Standard4 => "standard-4",
        }
    }
}

#[derive(Clone)]
pub struct Config {
    /// Explicit container callback origin, or the origin of an authenticated Telegram update.
    pub public_origin: Option<String>,
    /// Bot API server, normally Telegram's own.
    pub telegram_api: String,
    pub bot_token: String,
    pub webhook_secret: String,
    pub registered_webhook: Option<String>,
    /// Key for signing session tokens.
    pub token_secret: String,
    /// The deployment-config fallback is usable only when both bindings are present.
    pub model_provider: Option<ModelProvider>,
    pub model_profile: ModelProfile,
    pub allowed_users: AllowedUsers,
    pub billing_enabled: bool,
    /// How long an agent container stays warm after a turn.
    pub idle_ttl_ms: u64,
    pub approval_timeout_ms: u64,
    pub turn_timeout_ms: u64,
    /// Fresh (non cache-read) tokens a chat may use per UTC day. Zero means unlimited.
    pub daily_token_budget: u64,
    pub mcp_idle_ttl_ms: u64,
    /// Instance tier for per-session agent containers (`AGENT_INSTANCE_TYPE`).
    pub agent_instance_type: ContainerInstance,
    /// Instance tier for the shared MCP container (`MCP_INSTANCE_TYPE`).
    pub mcp_instance_type: ContainerInstance,
    /// Names of this Worker's secrets or variables the MCP container is started with, as
    /// environment variables of the same name: the MCP server's own credentials, which an
    /// image would hand to whoever can pull it. Only the names are kept here.
    pub mcp_container_env: Vec<String>,
    /// Development only: a runner started by hand that every session uses in place of
    /// its container, e.g. `http://127.0.0.1:8080`. See the README.
    pub dev_runner_url: Option<String>,
    /// Development only: an MCP container's port served by processes started by hand,
    /// e.g. `http://127.0.0.1:8090`, used in place of the shared MCP container.
    pub dev_mcp_url: Option<String>,
}

fn var(env: &Env, name: &str) -> Option<String> {
    let value = env.var(name).ok()?.to_string();
    (!value.trim().is_empty()).then_some(value)
}

fn configured_origin(value: &str) -> Result<String> {
    let invalid = || {
        error(
            "PUBLIC_ORIGIN must be an HTTP or HTTPS origin without a path, credentials, query or fragment",
        )
    };
    let url = worker::Url::parse(value.trim()).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(url.origin().ascii_serialization())
}

#[cfg(test)]
#[test]
fn configured_callbacks_must_be_bare_origins() {
    assert_eq!(
        configured_origin(" https://Worker.Example/ ").unwrap(),
        "https://worker.example"
    );
    assert_eq!(
        configured_origin("http://127.0.0.1:8787").unwrap(),
        "http://127.0.0.1:8787"
    );
    for invalid in [
        "gateway.example",
        "file:///tmp/a",
        "https://user:pass@example.org",
        "https://example.org/tg/webhook",
        "https://example.org/?key=x",
        "https://example.org/#x",
    ] {
        assert!(configured_origin(invalid).is_err());
    }
}

#[cfg(test)]
#[test]
fn container_instance_types_match_runtime_tiers() {
    for (raw, expected) in [
        ("lite", ContainerInstance::Lite),
        (" basic ", ContainerInstance::Basic),
        ("standard-1", ContainerInstance::Standard1),
        ("standard-2", ContainerInstance::Standard2),
        ("standard-3", ContainerInstance::Standard3),
        ("standard-4", ContainerInstance::Standard4),
    ] {
        let parsed = ContainerInstance::parse(raw).unwrap();
        assert_eq!(parsed, expected);
        assert_eq!(parsed.as_str(), raw.trim());
    }
    for invalid in ["", "dev", "standard", "standard-5", "BASIC"] {
        assert_eq!(ContainerInstance::parse(invalid), None);
    }
}

/// The shortest key session tokens may be signed with. Whoever holds a token can try
/// keys against its signature for as long as they like, so a short one would let them
/// sign tokens for other chats.
const MIN_TOKEN_SECRET_CHARS: usize = 16;

/// A secret that is set and not empty. An empty one is worse than none: an empty
/// webhook secret is what a request without the header presents.
fn secret(env: &Env, name: &str) -> Result<String> {
    let value = env
        .secret(name)
        .map(|secret| secret.to_string())
        .map_err(|_| error(format!("secret {name} is not set")))?;
    if value.trim().is_empty() {
        return Err(error(format!("secret {name} is empty")));
    }
    Ok(value)
}

fn token_secret(env: &Env) -> Result<String> {
    let name = "SESSION_TOKEN_SECRET";
    let value = secret(env, name)?;
    if value.len() < MIN_TOKEN_SECRET_CHARS {
        return Err(error(format!(
            "secret {name} must be at least {MIN_TOKEN_SECRET_CHARS} characters long"
        )));
    }
    Ok(value)
}

/// The secrets `Config::load` reads, which no container may be started with. The MCP
/// container runs code that acts on what agents send it, and with one of these whoever
/// controls that code could sign session tokens for any chat, spend the gateway key or
/// speak as the bot.
const OWN_SECRETS: [&str; 4] = [
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_WEBHOOK_SECRET",
    "LLM_API_KEY",
    "SESSION_TOKEN_SECRET",
];

fn seconds(env: &Env, name: &str, default: u64) -> Result<u64> {
    match var(env, name) {
        Some(value) => value
            .trim()
            .parse::<u64>()
            .map(|seconds| seconds * 1000)
            .map_err(|_| error(format!("variable {name} is not a number of seconds"))),
        None => Ok(default * 1000),
    }
}

fn instance_type(env: &Env, name: &str, default: ContainerInstance) -> Result<ContainerInstance> {
    match var(env, name) {
        Some(value) => ContainerInstance::parse(&value).ok_or_else(|| {
            error(format!(
                "{name} must be lite, basic, standard-1, standard-2, standard-3 or standard-4, \
                 not {value}"
            ))
        }),
        None => Ok(default),
    }
}

impl Config {
    pub fn load(env: &Env) -> Result<Self> {
        Ok(Self {
            public_origin: var(env, "PUBLIC_ORIGIN")
                .as_deref()
                .map(configured_origin)
                .transpose()?,
            telegram_api: var(env, "TELEGRAM_API_BASE")
                .unwrap_or_else(|| "https://api.telegram.org".into())
                .trim_end_matches('/')
                .to_owned(),
            bot_token: secret(env, "TELEGRAM_BOT_TOKEN")?,
            webhook_secret: secret(env, "TELEGRAM_WEBHOOK_SECRET")?,
            registered_webhook: var(env, "TELEGRAM_WEBHOOK_URL"),
            token_secret: token_secret(env)?,
            model_provider: var(env, "LLM_BASE_URL").zip(var(env, "LLM_API_KEY")).map(
                |(base_url, api_key)| ModelProvider {
                    base_url: base_url.trim_end_matches('/').to_owned(),
                    api_key,
                },
            ),
            model_profile: ModelProfile {
                provider: "custom".into(),
                api_format: match var(env, "LLM_API_FORMAT").as_deref() {
                    None | Some("anthropic-messages") => ModelApi::Messages,
                    Some("openai-completions") => ModelApi::ChatCompletions,
                    Some("openai-responses") => ModelApi::Responses,
                    _ => {
                        return Err(error(
                            "LLM_API_FORMAT must be anthropic-messages, openai-completions or openai-responses",
                        ));
                    }
                },
                auth_style: match var(env, "LLM_AUTH_STYLE").as_deref() {
                    None | Some("bearer") => LlmAuth::Bearer,
                    Some("x-api-key") => LlmAuth::ApiKey,
                    Some(other) => {
                        return Err(error(format!(
                            "LLM_AUTH_STYLE must be bearer or x-api-key, not {other}"
                        )));
                    }
                },
                model: var(env, "MODEL"),
                small_model: var(env, "SMALL_MODEL"),
            },
            allowed_users: AllowedUsers::parse(var(env, "ALLOWED_TG_USERS").as_deref()),
            billing_enabled: match var(env, "BILLING_ENABLED").as_deref() {
                None | Some("false") => false,
                Some("true") => true,
                _ => return Err(error("BILLING_ENABLED must be true or false")),
            },
            idle_ttl_ms: seconds(env, "IDLE_TTL_SECS", 120)?,
            approval_timeout_ms: seconds(env, "APPROVAL_TIMEOUT_SECS", 600)?,
            turn_timeout_ms: seconds(env, "TURN_TIMEOUT_SECS", 1800)?,
            daily_token_budget: match var(env, "DAILY_TOKEN_BUDGET") {
                Some(value) => value
                    .trim()
                    .parse()
                    .map_err(|_| error("DAILY_TOKEN_BUDGET is not a number"))?,
                None => 0,
            },
            mcp_idle_ttl_ms: seconds(env, "MCP_IDLE_TTL_SECS", 900)?,
            agent_instance_type: instance_type(
                env,
                "AGENT_INSTANCE_TYPE",
                ContainerInstance::Basic,
            )?,
            mcp_instance_type: instance_type(env, "MCP_INSTANCE_TYPE", ContainerInstance::Lite)?,
            mcp_container_env: var(env, "MCP_CONTAINER_ENV")
                .map(|names| {
                    names
                        .split(',')
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
            dev_runner_url: var(env, "DEV_RUNNER_URL")
                .map(|url| url.trim_end_matches('/').to_owned()),
            dev_mcp_url: var(env, "DEV_MCP_URL").map(|url| url.trim_end_matches('/').to_owned()),
        })
    }

    /// The environment the MCP container is started with: each name `MCP_CONTAINER_ENV`
    /// lists, with its value as it is now. A name that is one of the Worker's own secrets,
    /// or that has no text value, is an error.
    pub fn mcp_container_vars(&self, env: &Env) -> Result<Vec<(String, String)>> {
        self.mcp_container_env
            .iter()
            .map(|name| {
                if OWN_SECRETS.contains(&name.as_str()) {
                    return Err(error(format!(
                        "{name}, named in MCP_CONTAINER_ENV, is a secret of this Worker, \
                         which no container may hold"
                    )));
                }
                // `var` reads secrets too. The cause is kept because a variable that is
                // set to something other than text, such as a number in `[vars]`, is
                // refused all the same, and "not set" alone would send the operator
                // looking for a secret that is there.
                let value = env
                    .var(name)
                    .map_err(|cause| {
                        error(format!(
                            "{name}, named in MCP_CONTAINER_ENV, is not set as text ({cause})"
                        ))
                    })?
                    .to_string();
                if value.trim().is_empty() {
                    return Err(error(format!(
                        "{name}, named in MCP_CONTAINER_ENV, is empty"
                    )));
                }
                Ok((name.clone(), value))
            })
            .collect()
    }
}
