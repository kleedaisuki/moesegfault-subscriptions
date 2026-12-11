//! Account-bound requests and operator review; the legacy grant trigger applies approvals.

use crate::{admin, application_mail, auth, domain, problem, read_json, repository};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use worker::{
    Context, D1Database, D1PreparedStatement, Env, Error, Method, Request, Response, Result,
    wasm_bindgen::JsValue,
};

const CUSTOMER: &str = "/v1/applications";
const OPS: &str = "/v1/ops/applications";
const PLANS: &str = "/v1/applications/plans";

const CREATE: &str = "INSERT INTO subscription_applications (id,account_id,product_id,plan_id,plan_label,duration_days,entitlements_json,terms_digest,created_at,updated_at) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,unixepoch(),unixepoch() WHERE NOT EXISTS (SELECT 1 FROM subscription_application_intents WHERE account_id=?2 AND key_hash=?9) AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE account_id=?2 AND product_id=?3 AND current_period_end>unixepoch() AND plan_id<>?4) ON CONFLICT DO NOTHING";
const BIND_INTENT: &str = "INSERT INTO subscription_application_intents(account_id,key_hash,application_id) SELECT account_id,?2,id FROM subscription_applications WHERE account_id=?1 AND plan_id=?3 AND status='pending' ON CONFLICT DO NOTHING";
const CUSTOMER_PROJECTION: &str = "a.id,a.account_id,a.product_id,a.plan_id,a.plan_label,a.duration_days,a.terms_digest,a.status,a.created_at,a.updated_at,a.reason,r.result_json AS grant_json";
const CUSTOMER_TABLES: &str = "subscription_applications a LEFT JOIN activation_redemptions r ON r.code_hash='ops:v1:' || a.id";
const OPS_PROJECTION: &str = "q.expected_version,q.current_plan_id,q.current_active,q.current_period_start,q.current_period_end,q.proposed_period_end,n.state AS notification_state,n.attempt_count AS notification_attempt_count,n.message_id AS notification_message_id,n.last_error_code AS notification_last_error_code";
const OPS_TABLES: &str = "JOIN subscription_application_review q ON q.id=a.id LEFT JOIN application_notification_outbox n ON n.application_id=a.id";
const APPROVE: &str = "UPDATE subscription_applications SET status='approved',updated_at=unixepoch(),decided_by_issuer=?2,decided_by_subject=?3 WHERE id=?1 AND status='pending' AND terms_digest=?4 AND EXISTS (SELECT 1 FROM subscription_application_review WHERE id=?1 AND expected_version=?5 AND (current_active=0 OR current_plan_id=?6))";
const DECLINE: &str = "UPDATE subscription_applications SET status='declined',updated_at=unixepoch(),decided_by_issuer=?2,decided_by_subject=?3,reason=?4 WHERE id=?1 AND status='pending'";
const WITHDRAW: &str = "UPDATE subscription_applications SET status='withdrawn',updated_at=unixepoch() WHERE id=?1 AND account_id=?2 AND status='pending'";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewApplication {
    plan_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    expected_version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decline {
    reason: String,
}

#[derive(Deserialize)]
struct Row {
    id: String,
    account_id: String,
    product_id: String,
    plan_id: String,
    plan_label: String,
    duration_days: u32,
    terms_digest: String,
    status: String,
    created_at: i64,
    updated_at: i64,
    reason: Option<String>,
    grant_json: Option<String>,
    expected_version: Option<String>,
    current_plan_id: Option<String>,
    current_active: Option<i64>,
    current_period_start: Option<i64>,
    current_period_end: Option<i64>,
    proposed_period_end: Option<i64>,
    notification_state: Option<String>,
    notification_attempt_count: Option<u32>,
    notification_message_id: Option<String>,
    notification_last_error_code: Option<String>,
}

#[derive(Deserialize)]
struct Evidence {
    nonce: String,
    acr: String,
    auth_time: i64,
    exp: i64,
}

enum ReviewError {
    Missing,
    Invalid(auth::AuthError),
    NotOperator,
    AssuranceRequired,
}

pub(crate) fn matches(path: &str) -> bool {
    [CUSTOMER, OPS].iter().any(|base| {
        path == *base
            || path
                .strip_prefix(base)
                .is_some_and(|tail| tail.starts_with('/'))
    })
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
    if let Some(tail) = path.strip_prefix(OPS) {
        let Some((id, action)) = parse_route(tail, true, &method) else {
            return missing();
        };
        let actor = match operator(req, env).await {
            Ok(actor) => actor,
            Err(error) => return operator_problem(error),
        };
        return ops(req, env, actor, id, action).await;
    }
    let Some((id, action)) = path
        .strip_prefix(CUSTOMER)
        .and_then(|tail| parse_route(tail, false, &method))
    else {
        return missing();
    };
    let Some(policy) = access_policy(env, "SUBSCRIBE_CLIENT_ID")? else {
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

fn parse_route<'a>(
    tail: &'a str,
    operator: bool,
    method: &Method,
) -> Option<(Option<&'a str>, Option<&'a str>)> {
    if tail.is_empty() {
        return (*method == Method::Get || (!operator && *method == Method::Post))
            .then_some((None, None));
    }
    let mut parts = tail.strip_prefix('/')?.split('/');
    let id = parts.next()?;
    if id.len() != 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return None;
    }
    let action = parts.next();
    if parts.next().is_some() {
        return None;
    }
    match (method, operator, action) {
        (Method::Get, _, None)
        | (Method::Post, false, Some("withdraw"))
        | (Method::Post, true, Some("approve" | "decline")) => Some((Some(id), action)),
        _ => None,
    }
}

fn access_policy(env: &Env, client_binding: &str) -> Result<Option<auth::ValidationPolicy>> {
    let Ok(client) = env.var(client_binding) else {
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

async fn operator(req: &Request, env: &Env) -> std::result::Result<auth::Principal, ReviewError> {
    let mut policy = access_policy(env, "OPS_CLIENT_ID")
        .map_err(|_| ReviewError::Invalid(auth::AuthError::Configuration))?
        .ok_or(ReviewError::Missing)?;
    let roster = env
        .secret("OPS_OPERATOR_SUBJECTS")
        .or_else(|_| env.var("OPS_OPERATOR_SUBJECTS"))
        .map_err(|_| ReviewError::Missing)?
        .to_string();
    let roster: Vec<String> = serde_json::from_str(&roster)
        .map_err(|_| ReviewError::Invalid(auth::AuthError::Configuration))?;
    let actor = access(req, env, &policy)
        .await
        .map_err(ReviewError::Invalid)?;
    if !roster.contains(&actor.subject) {
        return Err(ReviewError::NotOperator);
    }
    let token = req
        .headers()
        .get("X-Subscribe-Ops-Assurance")
        .ok()
        .flatten()
        .ok_or(ReviewError::AssuranceRequired)?;
    let evidence = evidence(&token, domain::now()).ok_or(ReviewError::AssuranceRequired)?;
    // The BFF checks the nonce against its login transaction; here it must be covered by the issuer signature.
    policy.token_use = "id".into();
    policy.required_scope = None;
    policy.nonce = Some(evidence.nonce);
    match auth::verify_token(&token, env, &policy).await {
        Ok(subject) if subject == actor => Ok(actor),
        Err(error @ (auth::AuthError::Unavailable | auth::AuthError::Configuration)) => {
            Err(ReviewError::Invalid(error))
        }
        _ => Err(ReviewError::AssuranceRequired),
    }
}

fn evidence(token: &str, now: i64) -> Option<Evidence> {
    if token.len() > 16_384 {
        return None;
    }
    let payload = URL_SAFE_NO_PAD.decode(token.split('.').nth(1)?).ok()?;
    let evidence: Evidence = serde_json::from_slice(&payload).ok()?;
    (evidence.acr == "urn:moesegfault:acr:passkey-uv"
        && evidence.exp > now
        && (now - 300..=now + 30).contains(&evidence.auth_time)
        && (16..=128).contains(&evidence.nonce.len()))
    .then_some(evidence)
}

fn operator_problem(error: ReviewError) -> Result<Response> {
    match error {
        ReviewError::Missing => missing(),
        ReviewError::Invalid(error) => auth_problem(error),
        ReviewError::NotOperator => problem(
            403,
            "operator_required",
            "An authorized subscription operator is required.",
        ),
        ReviewError::AssuranceRequired => problem(
            403,
            "operator_assurance_required",
            "Sign in again with a passkey.",
        ),
    }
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
    requestable_for_review(env)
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

    fn conflict(&self, plans: &[domain::Plan]) -> Option<&'static str> {
        if self.status != "pending" {
            return None;
        }
        let Some(plan) = plans.iter().find(|p| p.id == self.plan_id) else {
            return Some("plan_unavailable");
        };
        if terms(plan) != self.terms_digest {
            return Some("plan_terms_changed");
        }
        (self.current_active == Some(1) && self.current_plan_id.as_deref() != Some(&self.plan_id))
            .then_some("plan_conflict")
    }

    fn review(&self, plans: &[domain::Plan]) -> Result<Value> {
        let mut out = self.public()?;
        out["account_id"] = json!(self.account_id);
        if self.status == "pending" {
            out["review"] = json!({"expected_version":self.expected_version,"current_plan_id":self.current_plan_id,
                "current_period_start":self.current_period_start,"current_period_end":self.current_period_end,
                "proposed_period_end":self.proposed_period_end,"conflict":self.conflict(plans)});
        }
        if let Some(state) = &self.notification_state {
            out["notification"] = json!({"state":state,"attempt_count":self.notification_attempt_count,
                "message_id":self.notification_message_id,"last_error_code":self.notification_last_error_code});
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

fn ops_query(tail: &str) -> String {
    format!(
        "SELECT {CUSTOMER_PROJECTION},{OPS_PROJECTION} FROM {CUSTOMER_TABLES} {OPS_TABLES} {tail}"
    )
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

async fn ops(
    req: &Request,
    env: &Env,
    actor: auth::Principal,
    id: Option<&str>,
    action: Option<&str>,
) -> Result<Response> {
    let db = env.d1("BILLING_DB")?;
    let plans = requestable_for_review(env)?;
    let Some(id) = id else {
        let rows = db.prepare(ops_query("ORDER BY a.status <> 'pending', CASE WHEN a.status = 'pending' THEN a.created_at ELSE -a.updated_at END, a.id LIMIT 100")).all().await?.results::<Row>()?;
        return Response::from_json(
            &json!({"applications":rows.iter().map(|row| row.review(&plans)).collect::<Result<Vec<_>>>()?}),
        );
    };
    let query = ops_query("WHERE a.id=?1");
    let Some(row) = stmt(&db, &query, &[id.into()])?.first::<Row>(None).await? else {
        return missing();
    };
    match action {
        Some("approve") => approve(req, &db, &actor, &plans, &query, row).await,
        Some("decline") => decline(req, &db, &actor, &plans, &query, row).await,
        _ => one(row.review(&plans)),
    }
}

fn requestable_for_review(env: &Env) -> Result<Vec<domain::Plan>> {
    let ids: Vec<String> = serde_json::from_str(&env.var("REQUESTABLE_PLAN_IDS")?.to_string())
        .map_err(|_| Error::RustError("invalid_requestable_plan_ids".into()))?;
    Ok(domain::registry(env)?
        .into_iter()
        .filter(|plan| plan.active && ids.contains(&plan.id))
        .collect())
}

async fn approve(
    req: &Request,
    db: &D1Database,
    actor: &auth::Principal,
    plans: &[domain::Plan],
    query: &str,
    row: Row,
) -> Result<Response> {
    let input = match read_json::<Approval>(&mut req.clone_mut()?).await {
        Ok(input) if !input.expected_version.is_empty() && input.expected_version.len() <= 512 => {
            input
        }
        _ => {
            return problem(
                400,
                "invalid_request",
                "Confirm the current subscription review.",
            );
        }
    };
    if row.status == "approved" {
        return one(row.review(plans));
    }
    if row.status != "pending" {
        return resolved();
    }
    if let Some(conflict) = row.conflict(plans) {
        return plan_problem(conflict);
    }
    if row.expected_version.as_deref() != Some(&input.expected_version) {
        return changed_review();
    }
    let winner = db
        .batch(vec![
            stmt(
                db,
                APPROVE,
                &[
                    row.id.as_str().into(),
                    actor.issuer.as_str().into(),
                    actor.subject.as_str().into(),
                    row.terms_digest.as_str().into(),
                    input.expected_version.into(),
                    row.plan_id.as_str().into(),
                ],
            )?,
            stmt(db, query, &[row.id.as_str().into()])?,
        ])
        .await?;
    match winner[1].results::<Row>()?.into_iter().next() {
        Some(saved) if saved.status == "approved" => one(saved.review(plans)),
        Some(saved) if saved.status == "pending" => changed_review(),
        Some(_) => resolved(),
        None => missing(),
    }
}

async fn decline(
    req: &Request,
    db: &D1Database,
    actor: &auth::Principal,
    plans: &[domain::Plan],
    query: &str,
    row: Row,
) -> Result<Response> {
    let input: Decline = match read_json(&mut req.clone_mut()?).await {
        Ok(input) => input,
        Err(_) => {
            return problem(
                400,
                "invalid_request",
                "Provide a reason for declining the application.",
            );
        }
    };
    let reason = input.reason.trim();
    if reason.is_empty()
        || reason.len() > 800
        || reason
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return problem(
            400,
            "invalid_reason",
            "Provide a reason of 800 bytes or fewer.",
        );
    }
    let winner = db
        .batch(vec![
            stmt(
                db,
                DECLINE,
                &[
                    row.id.as_str().into(),
                    actor.issuer.as_str().into(),
                    actor.subject.as_str().into(),
                    reason.into(),
                ],
            )?,
            stmt(db, query, &[row.id.as_str().into()])?,
        ])
        .await?;
    match winner[1].results::<Row>()?.into_iter().next() {
        Some(saved) if saved.status == "declined" && saved.reason.as_deref() == Some(reason) => {
            one(saved.review(plans))
        }
        Some(_) => resolved(),
        None => missing(),
    }
}

fn changed_review() -> Result<Response> {
    problem(
        409,
        "review_changed",
        "The subscription changed. Review the current period before approving.",
    )
}

fn plan_problem(code: &str) -> Result<Response> {
    let title = match code {
        "plan_conflict" => "The current subscription uses a different active plan.",
        "plan_terms_changed" => {
            "Plan terms changed. The customer needs to confirm a new application."
        }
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
        assert!(matches("/v1/ops/applications/32"));
        assert!(!matches("/v1/applications-archive"));
        assert!(!matches("/v1/admin/activation-codes"));
    }

    #[test]
    fn actions_cannot_cross_the_customer_and_operator_routes() {
        let id = "o_XGsi3D7W2jdJ2AEtwykcjgzHG0GwKL";
        assert_eq!(
            parse_route(&format!("/{id}"), false, &Method::Get),
            Some((Some(id), None))
        );
        let approve = format!("/{id}/approve");
        assert!(parse_route(&approve, true, &Method::Post).is_some());
        assert!(parse_route(&approve, false, &Method::Post).is_none());
        let withdraw = format!("/{id}/withdraw");
        assert!(parse_route(&withdraw, false, &Method::Post).is_some());
        assert!(parse_route(&withdraw, true, &Method::Post).is_none());
        assert!(parse_route(&format!("/{id}/withdraw/again"), false, &Method::Post).is_none());
    }

    #[test]
    fn assurance_requires_fresh_passkey_claims() {
        let now = 1_800_000_000;
        let marker = "urn:moesegfault:acr:passkey-uv";
        let token = |auth_time: i64, exp: i64, acr: &str| {
            let payload = json!({"nonce":"a browser transaction nonce", "auth_time":auth_time, "exp":exp,"acr":acr});
            format!(
                "header.{}.signature",
                URL_SAFE_NO_PAD.encode(payload.to_string())
            )
        };
        assert!(evidence(&token(now - 300, now + 30, marker), now).is_some());
        assert!(evidence(&token(now - 301, now + 30, marker), now).is_none());
        assert!(evidence(&token(now, now, marker), now).is_none());
        assert!(evidence(&token(now, now + 30, "password"), now).is_none());
    }
}
