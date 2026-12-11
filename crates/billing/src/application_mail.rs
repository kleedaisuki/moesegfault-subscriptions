//! Durable application-to-Notifications handoff; provider delivery belongs to Notifications.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{StreamExt, future::Either, stream};
use js_sys::{Array, Object, Reflect, Uint8Array};
use serde::{Deserialize, Serialize};
use std::{pin::pin, time::Duration};
use url::Url;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use worker::{D1Database, Delay, Env, Fetcher, Method, RequestInit, RequestRedirect, console_log};

use crate::domain;

const MAX_ATTEMPTS: i64 = 12;
const LEASE_SECONDS: i64 = 90;
const DELIVERY_SECONDS: i64 = 86_400;

type MailResult<T> = std::result::Result<T, Failure>;

#[derive(Clone, Copy, Debug)]
struct Failure {
    code: &'static str,
    permanent: bool,
}

impl Failure {
    fn retry(code: &'static str) -> Self {
        Self {
            code,
            permanent: false,
        }
    }

    fn permanent(code: &'static str) -> Self {
        Self {
            code,
            permanent: true,
        }
    }

    fn storage(_: worker::Error) -> Self {
        Self::retry("storage_unavailable")
    }

    fn crypto(_: JsValue) -> Self {
        Self::retry("outbox_crypto_unavailable")
    }
}

#[derive(Deserialize)]
struct Job {
    plan_label: String,
    duration_days: i64,
    created_at: i64,
    attempt_count: i64,
    payload: Option<String>,
}

#[derive(Deserialize)]
struct Candidate {
    application_id: String,
}

#[derive(Serialize)]
struct Message {
    service: &'static str,
    sender: &'static str,
    to: String,
    template: &'static str,
    locale: &'static str,
    subject: String,
    title: &'static str,
    body: String,
    expires_at: i64,
    action: Action,
}

#[derive(Serialize)]
struct Action {
    label: &'static str,
    url: String,
}

#[derive(Deserialize)]
struct Receipt {
    message_id: String,
    state: ReceiptState,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ReceiptState {
    Queued,
    Sending,
    Sent,
    Failed,
}

/// Try immediate handoff after committing an application and its outbox row.
pub(crate) async fn deliver(env: &Env, application_id: &str) {
    let result = match env.d1("BILLING_DB") {
        Ok(db) => deliver_job(env, &db, application_id).await,
        Err(error) => Err(Failure::storage(error)),
    };
    if let Err(failure) = result {
        log("handoff_error", application_id, failure.code);
    }
}

/// Recover lost post-commit attempts and leases with a bounded scheduled drain.
pub(crate) async fn drain(env: &Env) {
    if let Err(failure) = drain_ready(env).await {
        log("drain_error", "", failure.code);
    }
}

async fn drain_ready(env: &Env) -> MailResult<()> {
    let db = env.d1("BILLING_DB").map_err(Failure::storage)?;
    let now = domain::now();
    db.prepare(
        "UPDATE application_notification_outbox SET state='failed',payload=NULL,lease_token=NULL,lease_until=NULL,last_error_code='attempts_exhausted',updated_at=?1 WHERE state='sending' AND lease_until<=?1 AND attempt_count>=?2",
    )
    .bind(&[timestamp(now), timestamp(MAX_ATTEMPTS)])
    .map_err(Failure::storage)?
    .run()
    .await
    .map_err(Failure::storage)?;
    let candidates = db.prepare(
        "SELECT application_id FROM application_notification_outbox WHERE attempt_count<?2 AND ((state='queued' AND next_attempt_at<=?1) OR (state='sending' AND lease_until<=?1)) ORDER BY next_attempt_at,application_id LIMIT 20",
    )
    .bind(&[timestamp(now), timestamp(MAX_ATTEMPTS)])
    .map_err(Failure::storage)?
    .all()
    .await
    .map_err(Failure::storage)?
    .results::<Candidate>()
    .map_err(Failure::storage)?;
    stream::iter(candidates)
        .for_each_concurrent(4, |candidate| async {
            let id = candidate.application_id;
            if let Err(failure) = deliver_job(env, &db, &id).await {
                log("handoff_error", &id, failure.code);
            }
        })
        .await;
    Ok(())
}

async fn deliver_job(env: &Env, db: &D1Database, id: &str) -> MailResult<()> {
    let now = domain::now();
    let token = domain::random_token().map_err(|_| Failure::retry("lease_token_unavailable"))?;
    let job = db
        .prepare("UPDATE application_notification_outbox SET state='sending',lease_token=?2,lease_until=?3,attempt_count=attempt_count+1,updated_at=?4 WHERE application_id=?1 AND attempt_count<?5 AND ((state='queued' AND next_attempt_at<=?4) OR (state='sending' AND lease_until<=?4)) RETURNING plan_label,duration_days,created_at,attempt_count,payload")
        .bind(&[id.into(), token.as_str().into(), timestamp(now + LEASE_SECONDS), timestamp(now), timestamp(MAX_ATTEMPTS)])
        .map_err(Failure::storage)?
        .first::<Job>(None)
        .await
        .map_err(Failure::storage)?;
    let Some(job) = job else { return Ok(()) };
    let result = dispatch(env, db, id, &token, &job).await;
    settle(db, id, &token, &job, result).await
}

async fn dispatch(
    env: &Env,
    db: &D1Database,
    id: &str,
    lease: &str,
    job: &Job,
) -> MailResult<Receipt> {
    let service = env
        .get_binding::<Fetcher>("NOTIFICATIONS")
        .map_err(|_| Failure::retry("notifications_binding_unavailable"))?;
    let payload = retry_payload(env, db, id, lease, job).await?;
    let mut request = RequestInit::new();
    request
        .with_method(Method::Post)
        .with_redirect(RequestRedirect::Manual)
        .with_body(Some(JsValue::from_str(&payload)));
    request
        .headers
        .set("content-type", "application/json")
        .map_err(Failure::storage)?;
    request
        .headers
        .set("idempotency-key", &event_key(id))
        .map_err(Failure::storage)?;
    request
        .headers
        .set("x-moesegfault-correlation-id", id)
        .map_err(Failure::storage)?;
    let timeout = pin!(Delay::from(Duration::from_secs(15)));
    let send = pin!(forward(&service, request));
    match futures_util::future::select(send, timeout).await {
        Either::Left((result, _)) => result,
        Either::Right(_) => Err(Failure::retry("notifications_timeout")),
    }
}

async fn forward(service: &Fetcher, request: RequestInit) -> MailResult<Receipt> {
    let mut response = service
        .fetch("https://notifications.internal/v1/messages", Some(request))
        .await
        .map_err(|_| Failure::retry("notifications_unavailable"))?;
    match response.status_code() {
        202 => {
            let receipt = response
                .json::<Receipt>()
                .await
                .map_err(|_| Failure::retry("notification_receipt_invalid"))?;
            if !valid_receipt_id(&receipt.message_id) {
                return Err(Failure::retry("notification_receipt_invalid"));
            }
            Ok(receipt)
        }
        409 => Err(Failure::permanent("notification_intent_conflict")),
        400 | 415 | 422 => Err(Failure::permanent("notification_payload_rejected")),
        _ => Err(Failure::retry("notifications_unavailable")),
    }
}

async fn retry_payload(
    env: &Env,
    db: &D1Database,
    id: &str,
    lease: &str,
    job: &Job,
) -> MailResult<String> {
    let crypto = MailCrypto::new(env).await?;
    if let Some(payload) = &job.payload {
        return crypto.open(id, payload).await;
    }
    if domain::now() >= job.created_at + DELIVERY_SECONDS {
        return Err(Failure::permanent("notification_intent_expired"));
    }
    let origin = env
        .var("OPS_APP_ORIGIN")
        .map_err(|_| Failure::retry("ops_origin_unconfigured"))?;
    let to =
        crate::admin::destination(env).map_err(|_| Failure::retry("admin_email_unconfigured"))?;
    let submitted_at = js_sys::Date::new(&timestamp(job.created_at * 1000))
        .to_iso_string()
        .as_string()
        .ok_or_else(|| Failure::permanent("application_timestamp_invalid"))?;
    let message = make_message(id, job, &origin.to_string(), to, &submitted_at)?;
    let payload =
        serde_json::to_string(&message).map_err(|_| Failure::permanent("payload_encoding"))?;
    let sealed = crypto.seal(id, &payload).await?;
    // Freeze before the first network call. The original intent survives an ambiguous acknowledgement.
    let frozen = db.prepare("UPDATE application_notification_outbox SET payload=?3 WHERE application_id=?1 AND state='sending' AND lease_token=?2 AND payload IS NULL RETURNING application_id")
        .bind(&[id.into(), lease.into(), sealed.into()])
        .map_err(Failure::storage)?
        .first::<Candidate>(None)
        .await
        .map_err(Failure::storage)?;
    if frozen.is_none() {
        return Err(Failure::retry("mail_lease_lost"));
    }
    Ok(payload)
}

async fn settle(
    db: &D1Database,
    id: &str,
    lease: &str,
    job: &Job,
    result: MailResult<Receipt>,
) -> MailResult<()> {
    let now = domain::now();
    let (state, next, message, error) = match result {
        Ok(receipt) => {
            let error = matches!(receipt.state, ReceiptState::Failed)
                .then_some("notification_delivery_failed");
            ("accepted", now, Some(receipt.message_id), error)
        }
        Err(failure)
            if failure.permanent
                || job.attempt_count >= MAX_ATTEMPTS
                || now >= job.created_at + DELIVERY_SECONDS =>
        {
            ("failed", now, None, Some(failure.code))
        }
        Err(failure) => (
            "queued",
            now + retry_delay(job.attempt_count),
            None,
            Some(failure.code),
        ),
    };
    let settled = db.prepare("UPDATE application_notification_outbox SET state=?3,next_attempt_at=?4,message_id=?5,last_error_code=?6,payload=CASE WHEN ?3='queued' THEN payload ELSE NULL END,lease_token=NULL,lease_until=NULL,updated_at=?7 WHERE application_id=?1 AND state='sending' AND lease_token=?2 RETURNING application_id")
        .bind(&[id.into(), lease.into(), state.into(), timestamp(next), optional_string(message.as_deref()), optional_string(error), timestamp(now)])
        .map_err(Failure::storage)?
        .first::<Candidate>(None)
        .await
        .map_err(Failure::storage)?;
    if settled.is_some() {
        console_log!(
            "{}",
            serde_json::json!({"event":"application_mail_settled","application_id":id,"state":state,"attempt":job.attempt_count,"message_id":message,"error_code":error})
        );
    }
    Ok(())
}

fn make_message(
    id: &str,
    job: &Job,
    origin: &str,
    to: String,
    submitted_at: &str,
) -> MailResult<Message> {
    let url = review_url(origin, id)?;
    let plan = job
        .plan_label
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let label: String = plan.chars().take(32).collect();
    // Delivery expiry bounds provider work; the authenticated review URL follows the application.
    Ok(Message {
        service: "subscribe",
        sender: "subscribe",
        to,
        template: "notification",
        locale: "zh-CN",
        subject: format!("[Subscribe] 待审核：{label} · {id}"),
        title: "新的订阅申请",
        body: format!(
            "申请编号：{id}\n套餐：{plan}\n时长：{} 天\n提交时间：{submitted_at}",
            job.duration_days
        ),
        expires_at: job.created_at + DELIVERY_SECONDS,
        action: Action {
            label: "审核申请",
            url: url.into(),
        },
    })
}

fn review_url(origin: &str, id: &str) -> MailResult<Url> {
    let origin_error = || Failure::retry("ops_origin_invalid");
    let mut url = Url::parse(origin).map_err(|_| origin_error())?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != origin {
        return Err(origin_error());
    }
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
    {
        return Err(Failure::permanent("application_id_invalid"));
    }
    url.set_path(&format!("/applications/{id}"));
    Ok(url)
}

fn valid_receipt_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, ch)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                ch == b'-'
            } else {
                ch.is_ascii_hexdigit()
            }
        })
}

fn event_key(id: &str) -> String {
    format!("subscribe:application:{id}:review")
}

fn retry_delay(attempt: i64) -> i64 {
    (30 * (1_i64 << (attempt - 1).clamp(0, 7))).min(3600)
}

fn timestamp(value: i64) -> JsValue {
    JsValue::from_f64(value as f64)
}

fn optional_string(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, JsValue::from_str)
}

fn log(event: &str, id: &str, code: &str) {
    console_log!(
        "{}",
        serde_json::json!({"event":event,"application_id":id,"error_code":code})
    );
}

struct MailCrypto {
    subtle: web_sys::SubtleCrypto,
    key: web_sys::CryptoKey,
}

impl MailCrypto {
    async fn new(env: &Env) -> MailResult<Self> {
        let configured = env
            .secret("APPLICATION_MAIL_OUTBOX_KEY")
            .map_err(|_| Failure::retry("outbox_key_unconfigured"))?
            .to_string();
        let decoded = URL_SAFE_NO_PAD
            .decode(configured.trim())
            .map_err(|_| Failure::retry("outbox_key_invalid"))?;
        if decoded.len() != 32 {
            return Err(Failure::retry("outbox_key_invalid"));
        }
        let global = js_sys::global();
        let crypto = Reflect::get(&global, &JsValue::from_str("crypto"))
            .map_err(Failure::crypto)?
            .dyn_into::<web_sys::Crypto>()
            .map_err(Failure::crypto)?;
        let subtle = crypto.subtle();
        let usages = Array::of2(&"encrypt".into(), &"decrypt".into());
        let key = JsFuture::from(
            subtle
                .import_key_with_str(
                    "raw",
                    &Uint8Array::from(decoded.as_slice()),
                    "AES-GCM",
                    false,
                    usages.as_ref(),
                )
                .map_err(Failure::crypto)?,
        )
        .await
        .map_err(Failure::crypto)?
        .dyn_into::<web_sys::CryptoKey>()
        .map_err(Failure::crypto)?;
        Ok(Self { subtle, key })
    }

    async fn seal(&self, id: &str, payload: &str) -> MailResult<String> {
        let mut nonce = [0; 12];
        getrandom::getrandom(&mut nonce).map_err(|_| Failure::retry("outbox_nonce_unavailable"))?;
        let params = cipher_params(id, &nonce)?;
        let bytes = payload.as_bytes();
        let encrypted = JsFuture::from(
            self.subtle
                .encrypt_with_object_and_u8_array(&params, &self.key, bytes)
                .map_err(Failure::crypto)?,
        )
        .await
        .map_err(Failure::crypto)?;
        Ok(format!(
            "v1.{}.{}",
            URL_SAFE_NO_PAD.encode(nonce),
            URL_SAFE_NO_PAD.encode(Uint8Array::new(&encrypted).to_vec())
        ))
    }

    async fn open(&self, id: &str, payload: &str) -> MailResult<String> {
        let invalid = || Failure::permanent("outbox_snapshot_invalid");
        let Some((version, tail)) = payload.split_once('.') else {
            return Err(invalid());
        };
        let Some((nonce, sealed)) = tail.split_once('.') else {
            return Err(invalid());
        };
        let nonce = URL_SAFE_NO_PAD.decode(nonce).map_err(|_| invalid())?;
        let sealed = URL_SAFE_NO_PAD.decode(sealed).map_err(|_| invalid())?;
        if version != "v1" || nonce.len() != 12 || sealed.len() < 16 {
            return Err(invalid());
        }
        let params = cipher_params(id, &nonce)?;
        let decrypted = JsFuture::from(
            self.subtle
                .decrypt_with_object_and_u8_array(&params, &self.key, &sealed)
                .map_err(Failure::crypto)?,
        )
        .await
        .map_err(|_| Failure::retry("outbox_snapshot_unreadable"))?;
        String::from_utf8(Uint8Array::new(&decrypted).to_vec()).map_err(|_| invalid())
    }
}

fn cipher_params(id: &str, nonce: &[u8]) -> MailResult<Object> {
    let params = Object::new();
    let aad = format!("moesegfault.subscribe.application-mail.v1:{id}");
    Reflect::set(&params, &"name".into(), &"AES-GCM".into()).map_err(Failure::crypto)?;
    Reflect::set(&params, &"iv".into(), &Uint8Array::from(nonce)).map_err(Failure::crypto)?;
    Reflect::set(
        &params,
        &"additionalData".into(),
        &Uint8Array::from(aad.as_bytes()),
    )
    .map_err(Failure::crypto)?;
    Ok(params)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_uses_only_the_configured_https_origin_and_application_id() {
        let url = review_url("https://ops.example", "request_AB-123").unwrap();
        assert_eq!(
            url.as_str(),
            "https://ops.example/applications/request_AB-123"
        );
        for origin in [
            "https://ops.example/path",
            "https://u@ops.example",
            "https://ops.example?x=1",
            "http://ops.example",
        ] {
            assert!(review_url(origin, "id").is_err());
        }
        for id in ["../escape", "id#fragment", "id?query", "id%2Fchild"] {
            assert!(review_url("https://ops.example", id).is_err());
        }
    }

    #[test]
    fn notification_contract_carries_review_navigation_without_a_bearer_credential() {
        let job = Job {
            plan_label: "Agents Go".into(),
            duration_days: 30,
            created_at: 1700100000,
            attempt_count: 1,
            payload: None,
        };
        let message = make_message(
            "request-123",
            &job,
            "https://ops.example",
            "admin@example.com".into(),
            "2023-11-16T02:00:00.000Z",
        )
        .unwrap();
        let value = serde_json::to_value(message).unwrap();
        assert_eq!(value["template"], "notification");
        assert_eq!(value["sender"], "subscribe");
        assert_eq!(
            value["action"]["url"],
            "https://ops.example/applications/request-123"
        );
        assert!(value["action"].get("expires_at").is_none());
        assert!(
            value["body"]
                .as_str()
                .unwrap()
                .contains("2023-11-16T02:00:00.000Z")
        );
        assert_eq!(value["expires_at"], 1700186400);
        assert_eq!(
            event_key("request-123"),
            "subscribe:application:request-123:review"
        );
        assert_eq!(retry_delay(1), 30);
        assert_eq!(retry_delay(MAX_ATTEMPTS), 3600);
    }
}
