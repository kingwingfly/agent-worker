use serde_json::{Value, json};
use worker::{Env, Result};

use super::post;
use crate::{
    bot::Bot,
    config::Config,
    platform::{error, expect_ok},
    render,
    update::{Origin, Update},
};

const UNAVAILABLE: &str = "Account services are temporarily unavailable. Please try again shortly.";

/// Older webhook registrations can have an explicit update list that omits Stars pre-checkout.
async fn ensure_payment_updates(
    bot: &Bot,
    cfg: &Config,
    received_url: &str,
) -> Result<Option<&'static str>> {
    let info = match bot.call("getWebhookInfo", json!({})).await {
        Ok(info) => info,
        Err(cause) => {
            // An unavailable management API does not invalidate an invoice. Telegram
            // still requires our successful pre-check before collecting any Stars.
            worker::console_error!("could not inspect Telegram Stars delivery settings: {cause}");
            return Ok(None);
        }
    };
    let Some(url) = info["url"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(Some(
            "Telegram Stars needs a registered bot webhook. Contact /paysupport.",
        ));
    };
    let Some(allowed) = info["allowed_updates"].as_array() else {
        return Ok(None);
    };
    // Telegram's default (also represented by an empty list) includes both payment updates.
    if allowed.is_empty() {
        return Ok(None);
    }
    let mut updates = allowed.clone();
    for kind in ["message", "pre_checkout_query"] {
        if !updates.iter().any(|value| value == kind) {
            updates.push(json!(kind));
        }
    }
    if updates.len() == allowed.len() {
        return Ok(None);
    }
    // A custom domain may receive Telegram while containers reach the Worker by its
    // workers.dev name. Only re-register an endpoint authenticated by this request or
    // explicitly configured by the deployer. Never deliver the secret to another URL.
    let registered = worker::Url::parse(url).ok();
    let canonical = cfg
        .public_origin
        .as_ref()
        .map(|origin| format!("{origin}/tg/webhook"));
    let known = [
        Some(received_url),
        canonical.as_deref(),
        cfg.registered_webhook.as_deref(),
    ]
    .into_iter()
    .flatten()
    .any(|address| registered.is_some() && worker::Url::parse(address).ok() == registered);
    if !known || info["has_custom_certificate"] == true {
        return Ok(Some(
            "The bot's webhook is missing payment updates. Ask /paysupport to enable pre_checkout_query on its existing webhook.",
        ));
    }
    let mut registration = json!({
        "url": url, "secret_token": cfg.webhook_secret, "allowed_updates": updates,
        "drop_pending_updates": false,
    });
    if let Some(limit) = info["max_connections"].as_u64() {
        registration["max_connections"] = limit.into();
    }
    if bot.call("setWebhook", registration).await? != true {
        return Err(error("Telegram did not confirm the payment webhook"));
    }
    Ok(None)
}

/// Money-bearing webhook updates must be retried by Telegram if the ledger is unavailable.
/// A completed purchase still belongs to its payer if the allow-list changed since checkout.
pub async fn payment_update(env: &Env, cfg: &Config, body: &str) -> Result<bool> {
    let Ok(update) = serde_json::from_str::<Value>(body) else {
        return Ok(false);
    };
    let precheck = &update["pre_checkout_query"];
    let message = &update["message"];
    let (kind, event, user) = if !precheck.is_null() {
        ("precheck", precheck, precheck["from"]["id"].as_i64())
    } else if !message["successful_payment"].is_null() {
        (
            "paid",
            &message["successful_payment"],
            message["from"]["id"].as_i64(),
        )
    } else if !message["refunded_payment"].is_null() {
        (
            "refund",
            &message["refunded_payment"],
            message["chat"]["id"].as_i64(),
        )
    } else {
        return Ok(false);
    };
    let user = user.ok_or_else(|| error("payment update missing its payer"))?;
    let payload = json!({
        "kind": kind, "user": user.to_string(), "invoice": event["invoice_payload"],
        "amount": event["total_amount"], "currency": event["currency"],
        "charge": event["telegram_payment_charge_id"], "query": precheck["id"],
    });
    if kind == "precheck" {
        let mut answer = json!({ "pre_checkout_query_id": precheck["id"], "ok": false });
        let mut response = post(env, "stars", payload).await?;
        if response.status_code() == 200 {
            answer["ok"] = true.into();
        } else {
            let reason = response.json::<Value>().await?;
            answer["error_message"] = reason["error"].as_str().unwrap_or(UNAVAILABLE).into();
        }
        Bot::new(cfg).call("answerPreCheckoutQuery", answer).await?;
    } else {
        expect_ok(
            post(env, "stars", payload).await?,
            "recording a Telegram payment",
        )
        .await?;
    }
    Ok(true)
}

/// Only private messages can issue browser sign-in codes or invoices. A guest's
/// refusal uses its one reply. Controls require approval without consuming chat quota.
pub async fn intercept(
    env: &Env,
    cfg: &Config,
    update: &Update,
    origin: &Origin,
    webhook_url: &str,
) -> Result<bool> {
    let Some(message) = update.message.as_ref().or(update.guest_message.as_ref()) else {
        let mut response =
            post(env, "welcome", json!({"user": origin.user_id.to_string()})).await?;
        if response.status_code() == 200 {
            return Ok(false);
        }
        if let Some(query) = &update.callback_query {
            let reason = response.json::<Value>().await.unwrap_or_default();
            Bot::new(cfg)
                .answer_callback(
                    &query.id,
                    Some(reason["error"].as_str().unwrap_or(UNAVAILABLE)),
                )
                .await?;
        }
        return Ok(true);
    };
    let guest = update.guest_message.is_some();
    let text = message.text.as_deref().unwrap_or_default().trim();
    let text = if guest {
        render::without_mentions(text)
    } else {
        text
    };
    let mut words = text.split_whitespace();
    let action = match words.next().and_then(|s| s.split('@').next()) {
        Some("/start") => "welcome",
        Some("/account") => "account",
        Some("/apply") => "apply",
        Some("/topup" | "/pay") => "topup",
        Some("/subscribe") => "subscribe",
        Some("/unsubscribe") => "unsubscribe",
        Some("/paysupport") => "support",
        Some(word) if word.starts_with('/') => "welcome",
        _ if text.is_empty() && !(guest && message.replied().is_some()) => "welcome",
        _ => "access",
    };
    let bot = Bot::new(cfg);
    let private = !guest && message.chat.is_private() && message.chat.id == origin.user_id;
    let mut login_code = None;
    let notice = if !matches!(action, "access" | "welcome") && !private {
        "Send this command in a private chat with me.".to_owned()
    } else {
        let mut payload = json!({ "user": origin.user_id.to_string() });
        if matches!(action, "account" | "apply")
            && let Some(sender) = &message.from
        {
            payload["profile"] = json!({"name": sender.first_name, "username": sender.username});
        }
        if action == "apply" {
            payload["note"] = words.collect::<Vec<_>>().join(" ").into();
        } else if let Some(argument) = words.next() {
            match action {
                "subscribe" => payload["quote"] = argument.into(),
                "topup" => payload["usd"] = argument.into(),
                _ => {}
            }
        }
        let response = post(env, action, payload).await;
        match response {
            Ok(mut response) if response.status_code() == 200 => {
                if matches!(action, "access" | "welcome") {
                    return Ok(false);
                }
                let value: Value = response.json().await?;
                if action != "topup" {
                    if action == "account" && private {
                        login_code = value["login_code"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                    }
                    value["text"].as_str().unwrap_or(UNAVAILABLE).to_owned()
                } else {
                    let issue = match ensure_payment_updates(&bot, cfg, webhook_url).await {
                        Ok(issue) => issue,
                        Err(cause) => {
                            worker::console_error!(
                                "Telegram payment webhook setup failed: {cause}"
                            );
                            Some(
                                "Telegram could not confirm the bot's payment webhook. Try /topup again or contact /paysupport.",
                            )
                        }
                    };
                    if let Some(notice) = issue {
                        bot.send_message(message.chat.id, notice, None).await?;
                        return Ok(true);
                    }
                    let amount: u64 = value["amount"]
                        .as_str()
                        .and_then(|s| s.parse().ok())
                        .ok_or_else(|| error("invalid Stars price"))?;
                    let description = format!(
                        "{} tokens for ${} USD. Use them to chat or pay for the monthly plan.",
                        value["tokens"],
                        value["usd"].as_str().unwrap_or_default()
                    );
                    if let Err(cause) = bot.call("sendInvoice", json!({
                        "chat_id": message.chat.id, "title": "Agent tokens", "description": description,
                        "payload": value["id"], "start_parameter": value["id"], "currency": "XTR",
                        "provider_token": "", "prices": [{"label": "Tokens", "amount": amount}]
                    })).await {
                        worker::console_error!("Telegram Stars invoice delivery failed: {cause}");
                        bot.send_message(message.chat.id, "Telegram could not deliver the Stars invoice. Try /topup again or contact /paysupport.", None).await?;
                    }
                    return Ok(true);
                }
            }
            Ok(mut response) => {
                if response.status_code() == 403 && !private && !guest {
                    return Ok(true);
                }
                let problem = response.json::<Value>().await.unwrap_or_default();
                problem["error"].as_str().unwrap_or(UNAVAILABLE).to_owned()
            }
            Err(cause) => {
                worker::console_error!("could not reach billing: {cause}");
                UNAVAILABLE.to_owned()
            }
        }
    };
    let mut html = render::escape(&notice);
    let keyboard = login_code.map(|code| {
        let escaped = render::escape(&code);
        html = html.replace(&escaped, &format!("<code>{escaped}</code>"));
        json!({"inline_keyboard": [[{"text": "Copy login code", "copy_text": {"text": code}}]]})
    });
    if let Some(query) = &message.guest_query_id {
        bot.answer_guest(query, &html, None).await?;
    } else {
        bot.send_message(message.chat.id, &html, keyboard.as_ref())
            .await?;
    }
    Ok(true)
}
