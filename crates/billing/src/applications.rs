//! Account-bound applications and durable Decisions callbacks for the grant trigger.

use crate::{admin, application_mail, auth, domain, problem, read_json, repository};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use worker::{
    Context, D1Database, D1PreparedStatement, Env, Error, Method, Request, Response, Result,
    console_log, wasm_bindgen::JsValue,
};

const CUSTOMER: &str = "/v1/applications";
const PLANS: &str = "/v1/applications/plans";

const CREATE: &str = "INSERT INTO subscription_applications (id,account_id,product_id,plan_id,plan_label,duration_days,entitlements_json,terms_digest,created_at,updated_at) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,unixepoch(),unixepoch() WHERE NOT EXISTS (SELECT 1 FROM subscription_application_intents WHERE account_id=?2 AND key_hash=?9) AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE account_id=?2 AND product_id=?3 AND current_period_end>unixepoch() AND plan_id<>?4) ON CONFLICT DO NOTHING";
const BIND_INTENT: &str = "INSERT INTO subscription_application_intents(account_id,key_hash,application_id) SELECT account_id,?2,id FROM subscription_applications WHERE account_id=?1 AND plan_id=?3 AND status='pending' ON CONFLICT DO NOTHING";
const CUSTOMER_PROJECTION: &str = "a.id,a.product_id,a.plan_id,a.plan_label,a.duration_days,a.status,a.created_at,a.updated_at,a.reason,r.result_json AS grant_json";
const CUSTOMER_TABLES: &str = "subscription_applications a LEFT JOIN activation_redemptions r ON r.code_hash='ops:v1:' || a.id";
const WITHDRAW: &str = "UPDATE subscription_applications SET status='withdrawn',updated_at=unixepoch() WHERE id=?1 AND account_id=?2 AND status='pending'";
const RECORD_DECISION: &str = "INSERT INTO application_decision_events(event_id,decision_id,application_id,choice,note,current_terms_digest,submitted_at,payload_hash) SELECT ?1,?2,o.application_id,?4,?5,(SELECT value FROM json_each(?6) WHERE key=a.plan_id),?7,?8 FROM application_notification_outbox o JOIN subscription_applications a ON a.id=o.application_id WHERE o.application_id=?3 AND o.decision_id=?2 AND ?7>=a.created_at AND ?7<o.decision_expires_at ON CONFLICT DO NOTHING";
const DECISION_RECEIPT: &str = "SELECT event_id, decision_id, application_id, payload_hash, outcome FROM application_decision_events WHERE event_id=?1 OR decision_id=?2";
const DECISION_TARGET: &str =
    "SELECT decision_id FROM application_notification_outbox WHERE application_id=?1";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewApplication {
    plan_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DecisionEvent {
    event_id: String,
    decision_id: String,
    #[serde(rename = "type")]
    kind: String,
    service: String,
    submitted_at: i64,
    response: DecisionResponse,
    context: DecisionContext,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DecisionResponse {
    choice: DecisionChoice,
    fields: DecisionFields,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum DecisionChoice {
    Approve,
    Deny,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DecisionFields {
    note: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DecisionContext {
    request_id: String,
}

#[derive(Deserialize)]
struct DecisionReceipt {
    event_id: String,
    decision_id: String,
    application_id: String,
    payload_hash: String,
    outcome: String,
}

#[derive(Deserialize)]
struct DecisionTarget {
    decision_id: Option<String>,
}

#[derive(Deserialize)]
struct Row {
    id: String,
    product_id: String,
    plan_id: String,
    plan_label: String,
    duration_days: u32,
    status: String,
    created_at: i64,
    updated_at: i64,
    reason: Option<String>,
    grant_json: Option<String>,
}

pub(crate) fn matches(path: &str) -> bool {
    path == CUSTOMER
        || path
            .strip_prefix(CUSTOMER)
            .is_some_and(|tail| tail.starts_with('/'))
}

pub(crate) async fn route(
    req: &Request,
    env: &Env,
    ctx: Option<&Context>,
    path: &str,
) -> Result<Response> {
    if env.var("REQUESTABLE_PLAN_IDS").is_err() {
        return missing();
    }
    let method = req.method();
    if method == Method::Get && path == PLANS {
        return Response::from_json(
            &json!({"plan_ids": requestable(env)?.iter().map(|plan| &plan.id).collect::<Vec<_>>()}),
        );
    }
    let Some((id, action)) = path
        .strip_prefix(CUSTOMER)
        .and_then(|tail| parse_route(tail, &method))
    else {
        return missing();
    };
    let Some(policy) = access_policy(env)? else {
        return missing();
    };
    let actor = match access(req, env, &policy).await {
        Ok(actor) => actor,
        Err(error) => return auth_problem(error),
    };
    let db = env.d1("BILLING_DB")?;
    let account = repository::ensure_account(&db, &actor.issuer, &actor.subject).await?;
    match (id, action, method) {
        (None, None, Method::Get) => customer_list(&db, &account.id).await,
        (None, None, Method::Post) => submit(req, env, ctx, &db, &account.id).await,
        (Some(id), None, Method::Get) => customer_detail(&db, &account.id, id).await,
        (Some(id), Some("withdraw"), Method::Post) => withdraw(&db, &account.id, id).await,
        _ => missing(),
    }
}

fn parse_route<'a>(tail: &'a str, method: &Method) -> Option<(Option<&'a str>, Option<&'a str>)> {
    if tail.is_empty() {
        return matches!(method, Method::Get | Method::Post).then_some((None, None));
    }
    let mut parts = tail.strip_prefix('/')?.split('/');
    let id = parts.next()?;
    if !valid_application_id(id) {
        return None;
    }
    let action = parts.next();
    if parts.next().is_some() {
        return None;
    }
    match (method, action) {
        (Method::Get, None) | (Method::Post, Some("withdraw")) => Some((Some(id), action)),
        _ => None,
    }
}

fn valid_application_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn access_policy(env: &Env) -> Result<Option<auth::ValidationPolicy>> {
    let Ok(client) = env.var("SUBSCRIBE_CLIENT_ID") else {
        return Ok(None);
    };
    if client.to_string().is_empty() {
        return Ok(None);
    }
    Ok(Some(auth::ValidationPolicy {
        issuer: env.var("IDENTITY_ISSUER")?.to_string(),
        audiences: vec![client.to_string()],
        token_use: "access".into(),
        nonce: None,
        required_scope: Some("openid".into()),
    }))
}

async fn access(
    req: &Request,
    env: &Env,
    policy: &auth::ValidationPolicy,
) -> std::result::Result<auth::Principal, auth::AuthError> {
    let authorization = req
        .headers()
        .get("Authorization")
        .ok()
        .flatten()
        .ok_or(auth::AuthError::Unauthorized)?;
    let (scheme, token) = authorization
        .split_once(' ')
        .ok_or(auth::AuthError::Unauthorized)?;
    if !scheme.eq_ignore_ascii_case("Bearer")
        || token.is_empty()
        || token.contains(char::is_whitespace)
    {
        return Err(auth::AuthError::Unauthorized);
    }
    auth::verify_token(token, env, policy).await
}

fn auth_problem(error: auth::AuthError) -> Result<Response> {
    match error {
        auth::AuthError::Unauthorized => {
            let mut response = problem(401, "invalid_token", "Sign in to continue.")?;
            response
                .headers_mut()
                .set("WWW-Authenticate", "Bearer error=\"invalid_token\"")?;
            Ok(response)
        }
        auth::AuthError::Forbidden => problem(
            403,
            "insufficient_scope",
            "Your account cannot access this operation.",
        ),
        auth::AuthError::Configuration => problem(
            500,
            "identity_configuration_error",
            "Billing is temporarily unavailable.",
        ),
        auth::AuthError::Unavailable => problem(
            503,
            "identity_unavailable",
            "Sign-in verification is temporarily unavailable.",
        ),
    }
}

fn missing() -> Result<Response> {
    problem(
        404,
        "application_not_found",
        "Subscription application not found.",
    )
}

fn resolved() -> Result<Response> {
    problem(
        409,
        "application_resolved",
        "The application has already been resolved.",
    )
}

fn stmt(db: &D1Database, sql: &str, args: &[JsValue]) -> Result<D1PreparedStatement> {
    db.prepare(sql).bind(args)
}

fn requestable(env: &Env) -> Result<Vec<domain::Plan>> {
    if env
        .var("APPLICATION_SUBMISSIONS_ENABLED")
        .is_ok_and(|setting| setting.to_string() == "false")
    {
        return Ok(Vec::new());
    }
    application_plans(env)
}

fn terms(plan: &domain::Plan) -> String {
    let mut entitlements = plan.entitlements.clone();
    entitlements.sort_unstable();
    entitlements.dedup();
    domain::hash(&json!([plan.product_id, plan.id, plan.duration_days, entitlements]).to_string())
}

impl Row {
    fn public(&self) -> Result<Value> {
        let mut out = json!({"id":self.id,"product_id":self.product_id,"plan_id":self.plan_id,"plan_label":self.plan_label,
            "status":self.status,"created_at":self.created_at,"updated_at":self.updated_at,"duration_days":self.duration_days});
        if let Some(reason) = &self.reason {
            out["reason"] = json!(reason);
        }
        if let Some(grant) = &self.grant_json {
            out["grant"] = serde_json::from_str(grant)?;
        }
        Ok(out)
    }
}

fn one(row: Result<Value>) -> Result<Response> {
    Response::from_json(&json!({"application":row?}))
}

fn customer_query(tail: &str) -> String {
    format!("SELECT {CUSTOMER_PROJECTION} FROM {CUSTOMER_TABLES} {tail}")
}

async fn customer_list(db: &D1Database, account: &str) -> Result<Response> {
    let records = stmt(
        db,
        &customer_query("WHERE a.account_id=?1 ORDER BY a.created_at DESC,a.id LIMIT 100"),
        &[account.into()],
    )?
    .all()
    .await?
    .results::<Row>()?;
    Response::from_json(
        &json!({"applications":records.iter().map(Row::public).collect::<Result<Vec<_>>>()?}),
    )
}

async fn user_row(db: &D1Database, account: &str, id: &str) -> Result<Option<Row>> {
    stmt(
        db,
        &customer_query("WHERE a.account_id=?1 AND a.id=?2"),
        &[account.into(), id.into()],
    )?
    .first(None)
    .await
}

async fn customer_detail(db: &D1Database, account: &str, id: &str) -> Result<Response> {
    match user_row(db, account, id).await? {
        Some(row) => one(row.public()),
        None => missing(),
    }
}

async fn withdraw(db: &D1Database, account: &str, id: &str) -> Result<Response> {
    let results = db
        .batch(vec![
            stmt(db, WITHDRAW, &[id.into(), account.into()])?,
            stmt(
                db,
                &customer_query("WHERE a.account_id=?1 AND a.id=?2"),
                &[account.into(), id.into()],
            )?,
        ])
        .await?;
    match results[1].results::<Row>()?.into_iter().next() {
        Some(row) if row.status == "withdrawn" => one(row.public()),
        Some(_) => resolved(),
        None => missing(),
    }
}

fn intent_statement(db: &D1Database, account: &str, key: &str) -> Result<D1PreparedStatement> {
    let sql = customer_query(
        "JOIN subscription_application_intents i ON i.application_id=a.id AND i.account_id=a.account_id WHERE i.account_id=?1 AND i.key_hash=?2",
    );
    stmt(db, &sql, &[account.into(), key.into()])
}

async fn submit(
    req: &Request,
    env: &Env,
    ctx: Option<&Context>,
    db: &D1Database,
    account: &str,
) -> Result<Response> {
    let mut req = req.clone_mut()?;
    let input: NewApplication = match read_json(&mut req).await {
        Ok(input) => input,
        Err(_) => return problem(400, "invalid_request", "Choose a subscription plan."),
    };
    let key = req.headers().get("Idempotency-Key")?.unwrap_or_default();
    if !admin::valid_intent(&key) {
        return problem(
            400,
            "invalid_idempotency_key",
            "Retry using the same application request ID.",
        );
    }
    let key = domain::hash(&key);
    let plans = requestable(env)?;
    let plan = plans.iter().find(|plan| plan.id == input.plan_id);
    let mut batch = Vec::with_capacity(3);
    if let Some(plan) = plan {
        batch.push(stmt(
            db,
            CREATE,
            &[
                domain::random_token()?.into(),
                account.into(),
                plan.product_id.clone().into(),
                plan.id.clone().into(),
                plan.name
                    .get("en")
                    .map_or(plan.id.as_str(), String::as_str)
                    .into(),
                JsValue::from_f64(f64::from(plan.duration_days)),
                serde_json::to_string(&plan.entitlements)?.into(),
                terms(plan).into(),
                key.as_str().into(),
            ],
        )?);
    }
    batch.push(stmt(
        db,
        BIND_INTENT,
        &[
            account.into(),
            key.as_str().into(),
            input.plan_id.as_str().into(),
        ],
    )?);
    batch.push(intent_statement(db, account, &key)?);
    let results = db.batch(batch).await?;
    let intent = results
        .last()
        .ok_or_else(|| Error::RustError("missing_application_batch".into()))?
        .results::<Row>()?
        .into_iter()
        .next();
    if let Some(row) = intent {
        if row.plan_id != input.plan_id {
            return problem(
                409,
                "idempotency_conflict",
                "This application request ID belongs to another plan.",
            );
        }
        if plan.is_some()
            && results[0]
                .meta()?
                .and_then(|meta| meta.changes)
                .is_some_and(|count| count > 0)
        {
            if let Some(ctx) = ctx {
                let env = env.clone();
                let id = row.id.clone();
                ctx.wait_until(async move {
                    application_mail::deliver(&env, &id).await;
                });
            }
        }
        return one(row.public());
    }
    let Some(plan) = plan else {
        return plan_problem("plan_unavailable");
    };
    let conflict = stmt(db,"SELECT 1 FROM subscriptions WHERE account_id=?1 AND product_id=?2 AND current_period_end>unixepoch() AND plan_id<>?3",
        &[account.into(),plan.product_id.as_str().into(),plan.id.as_str().into()])?.first::<Value>(None).await?;
    if conflict.is_some() {
        return plan_problem("plan_conflict");
    }
    problem(
        409,
        "application_pending",
        "This product already has a pending application. Withdraw it before choosing another plan.",
    )
}

fn application_plans(env: &Env) -> Result<Vec<domain::Plan>> {
    let ids: Vec<String> = serde_json::from_str(&env.var("REQUESTABLE_PLAN_IDS")?.to_string())
        .map_err(|_| Error::RustError("invalid_requestable_plan_ids".into()))?;
    Ok(domain::registry(env)?
        .into_iter()
        .filter(|plan| plan.active && ids.contains(&plan.id))
        .collect())
}

impl DecisionEvent {
    fn valid(&self, request: &Request) -> bool {
        self.service == "subscribe"
            && self.kind == "decision.submitted"
            && admin::valid_intent(&self.event_id)
            && admin::valid_intent(&self.decision_id)
            && valid_application_id(&self.context.request_id)
            && self.submitted_at > 0
            && ["Idempotency-Key", "X-MoeSegFault-Event-Id"]
                .iter()
                .all(|header| {
                    request.headers().get(header).ok().flatten().as_deref()
                        == Some(self.event_id.as_str())
                })
    }
}

impl DecisionReceipt {
    fn matches(&self, event: &DecisionEvent, hash: &str) -> bool {
        self.event_id == event.event_id
            && self.decision_id == event.decision_id
            && self.application_id == event.context.request_id
            && self.payload_hash == hash
    }
}

async fn decision_event(req: &Request) -> Result<Option<DecisionEvent>> {
    if req.method() != Method::Post
        || req
            .headers()
            .get("Content-Type")?
            .as_deref()
            .and_then(|value| value.split(';').next())
            .is_none_or(|value| value.trim() != "application/json")
    {
        return Ok(None);
    }
    let payload = req.clone_mut()?.text().await?;
    // A Decisions textarea accepts 4,000 code units, including multibyte text.
    if payload.len() > 32_768 {
        return Ok(None);
    }
    Ok(serde_json::from_str::<DecisionEvent>(&payload)
        .ok()
        .filter(|event| event.valid(req)))
}

fn decision_note(note: Option<&str>) -> Option<String> {
    let value = note?
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\t' | '\n'))
        .collect::<String>();
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn decision_write(
    db: &D1Database,
    env: &Env,
    event: &DecisionEvent,
    hash: &str,
) -> Result<D1PreparedStatement> {
    let (choice, current_terms) = match event.response.choice {
        DecisionChoice::Deny => ("deny", "{}".to_owned()),
        DecisionChoice::Approve => {
            let plans = application_plans(env)?
                .iter()
                .map(|plan| (plan.id.clone(), json!(terms(plan))))
                .collect::<serde_json::Map<String, Value>>();
            ("approve", serde_json::to_string(&plans)?)
        }
    };
    let note = decision_note(event.response.fields.note.as_deref());
    stmt(
        db,
        RECORD_DECISION,
        &[
            event.event_id.as_str().into(),
            event.decision_id.as_str().into(),
            event.context.request_id.as_str().into(),
            choice.into(),
            note.as_deref().map_or(JsValue::NULL, JsValue::from_str),
            current_terms.into(),
            JsValue::from_f64(event.submitted_at as f64),
            hash.into(),
        ],
    )
}

/// Only the named Decisions binding calls this path; the public router has no mutation.
pub(crate) async fn decision_callback(req: &Request, env: &Env) -> Result<Response> {
    let Some(event) = decision_event(req).await? else {
        return problem(
            400,
            "invalid_decision_event",
            "Invalid subscription decision event.",
        );
    };
    let hash = domain::hash(&serde_json::to_string(&event)?);
    let db = env.d1("BILLING_DB")?;
    let results = db
        .batch(vec![
            decision_write(&db, env, &event, &hash)?,
            stmt(
                &db,
                DECISION_RECEIPT,
                &[
                    event.event_id.as_str().into(),
                    event.decision_id.as_str().into(),
                ],
            )?,
            stmt(
                &db,
                DECISION_TARGET,
                &[event.context.request_id.as_str().into()],
            )?,
        ])
        .await?;
    let receipts = results[1].results::<DecisionReceipt>()?;
    match receipts.as_slice() {
        [receipt] if receipt.matches(&event, &hash) => {
            console_log!(
                "{}",
                json!({
                    "event": "application_decision_receipt",
                    "application_id": receipt.application_id,
                    "decision_id": receipt.decision_id,
                    "event_id": receipt.event_id,
                    "outcome": receipt.outcome,
                }),
            );
            return Response::from_json(&json!({"outcome": receipt.outcome}));
        }
        [] => {}
        _ => {
            return problem(
                409,
                "decision_event_conflict",
                "The decision event conflicts with its recorded receipt.",
            );
        }
    }
    let target = results[2].results::<DecisionTarget>()?.into_iter().next();
    match target {
        // The mail can be delivered before the producer records its 202 acknowledgement.
        Some(target) if target.decision_id.is_none() => problem(
            503,
            "decision_handoff_pending",
            "The decision handoff is pending. Retry the event.",
        ),
        Some(target) if target.decision_id.as_deref() == Some(&event.decision_id) => problem(
            409,
            "decision_outside_window",
            "The decision was submitted outside its review window.",
        ),
        _ => problem(
            409,
            "decision_target_mismatch",
            "The decision does not belong to this application.",
        ),
    }
}

fn plan_problem(code: &str) -> Result<Response> {
    let title = match code {
        "plan_conflict" => "The current subscription uses a different active plan.",
        _ => "This plan is not currently taking applications.",
    };
    problem(409, code, title)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_families_require_an_exact_prefix_boundary() {
        assert!(matches("/v1/applications"));
        assert!(matches("/v1/applications/plans"));
        assert!(!matches("/v1/ops/applications/32"));
        assert!(!matches("/v1/subscription-application-decisions"));
        assert!(!matches("/v1/applications-archive"));
        assert!(!matches("/v1/admin/activation-codes"));
    }

    #[test]
    fn customer_routes_only_expose_customer_actions() {
        let id = "o_XGsi3D7W2jdJ2AEtwykcjgzHG0GwKL";
        assert_eq!(
            parse_route(&format!("/{id}"), &Method::Get),
            Some((Some(id), None))
        );
        let approve = format!("/{id}/approve");
        assert!(parse_route(&approve, &Method::Post).is_none());
        let withdraw = format!("/{id}/withdraw");
        assert!(parse_route(&withdraw, &Method::Post).is_some());
        assert!(parse_route(&format!("/{id}/withdraw/again"), &Method::Post).is_none());
    }

    #[test]
    fn notes_accept_unicode_and_empty_optional_values() {
        assert_eq!(decision_note(Some(" \r\t ")), None);
        assert_eq!(
            decision_note(Some(" 申请已满\r\n请下月再试。")),
            Some("申请已满\n请下月再试。".into())
        );
    }
}
