//! Registered application and review routes, with a separate operator login audience.

use serde_json::Value;
use worker::{Env, Method};

pub const OPS_ASSURANCE_HEADER: &str = "X-Subscribe-Ops-Assurance";
const PASSKEY_ACR: &str = "urn:moesegfault:acr:passkey-uv";
const OPS_FRESHNESS_SECONDS: i64 = 300;
const CLOCK_SKEW_SECONDS: i64 = 30;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Portal {
    Customer,
    Ops,
}

impl Portal {
    pub fn from_env(env: &Env) -> Self {
        if env
            .var("APP_ROLE")
            .is_ok_and(|value| value.to_string() == "ops")
        {
            Self::Ops
        } else {
            Self::Customer
        }
    }

    pub fn home(self) -> &'static str {
        match self {
            Self::Customer => "/",
            Self::Ops => "/ops",
        }
    }

    pub fn accepts_login_path(self, path: &str) -> bool {
        match self {
            Self::Customer => {
                matches!(path, "/" | "/account") || super::hosted_authorization_path(path)
            }
            Self::Ops => path == "/ops" || review_path(path),
        }
    }

    /// Opaque IDs bind the precise Billing operation, never an arbitrary upstream URL.
    pub fn application_path(self, path: &str, method: Method) -> Option<String> {
        let (browser, upstream) = match self {
            Self::Customer => ("/api/applications", "/v1/applications"),
            Self::Ops => ("/api/ops/applications", "/v1/ops/applications"),
        };
        if path == browser {
            return (method == Method::Get || (self == Self::Customer && method == Method::Post))
                .then(|| upstream.into());
        }
        let suffix = path.strip_prefix(browser)?.strip_prefix('/')?;
        let action = suffix.split_once('/');
        if action.is_none() && method == Method::Get && application_id(suffix) {
            return Some(format!("{upstream}/{suffix}"));
        }
        let (id, action) = action?;
        if method != Method::Post || !application_id(id) {
            return None;
        }
        matches!(
            (self, action),
            (Self::Customer, "withdraw") | (Self::Ops, "approve" | "decline")
        )
        .then(|| format!("{upstream}/{suffix}"))
    }
}

pub fn review_path(path: &str) -> bool {
    path.strip_prefix("/applications/")
        .is_some_and(application_id)
}

pub fn ops_asset_path(path: &str) -> bool {
    path == "/ops"
        || review_path(path)
        || path.starts_with("/assets/")
        || path.starts_with("/style/")
}

fn application_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Called only after validating the exact compact ID token with its stored nonce.
pub fn ops_session_deadline(claims: &Value, now: i64) -> Option<i64> {
    if claims["acr"].as_str()? != PASSKEY_ACR {
        return None;
    }
    let authenticated = claims["auth_time"].as_i64()?;
    let deadline = authenticated.checked_add(OPS_FRESHNESS_SECONDS)?;
    (authenticated >= 0
        && authenticated <= now.saturating_add(CLOCK_SKEW_SECONDS)
        && deadline > now)
        .then_some(deadline)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn operator_routes_are_exact_and_exclusive_to_the_ops_portal() {
        let id = "abcdefghijklmnopqrstuvwxyzABCD01";
        let review = format!("/applications/{id}");
        assert!(Portal::Ops.accepts_login_path(&review));
        assert!(ops_asset_path(&review));
        assert!(ops_asset_path("/assets/index.js"));
        assert!(!ops_asset_path("/account"));
        assert!(!Portal::Customer.accepts_login_path(&review));
        assert!(!Portal::Ops.accepts_login_path("/account"));
        let ops = format!("/api/ops/applications/{id}/approve");
        assert_eq!(
            Portal::Ops.application_path(&ops, Method::Post),
            Some(format!("/v1/ops/applications/{id}/approve"))
        );
        assert!(
            Portal::Customer
                .application_path(&ops, Method::Post)
                .is_none()
        );
        assert!(Portal::Ops.application_path(&ops, Method::Get).is_none());
        assert!(
            Portal::Ops
                .application_path(&format!("{ops}/extra"), Method::Post)
                .is_none()
        );
        assert!(!Portal::Ops.accepts_login_path(&format!("{review}/extra")));
        assert!(
            Portal::Ops
                .application_path("/api/ops/applications", Method::Post)
                .is_none()
        );
    }

    #[test]
    fn customer_routes_expose_read_create_and_owner_withdrawal() {
        let id = "abcdefghijklmnopqrstuvwxyzABCD01";
        assert_eq!(
            Portal::Customer
                .application_path("/api/applications", Method::Get)
                .as_deref(),
            Some("/v1/applications")
        );
        assert_eq!(
            Portal::Customer
                .application_path("/api/applications", Method::Post)
                .as_deref(),
            Some("/v1/applications")
        );
        let path = format!("/api/applications/{id}/withdraw");
        assert_eq!(
            Portal::Customer.application_path(&path, Method::Post),
            Some(format!("/v1/applications/{id}/withdraw"))
        );
        assert!(Portal::Ops.application_path(&path, Method::Post).is_none());
        assert!(
            Portal::Customer
                .application_path(&format!("/api/applications/{id}/approve"), Method::Post)
                .is_none()
        );
        assert!(
            Portal::Customer
                .application_path(&format!("/api/applications/{id}/"), Method::Get)
                .is_none()
        );
    }

    #[test]
    fn staffing_session_needs_fresh_passkey_user_verification() {
        let now = 1234;
        let claims = |acr, time| json!({"acr":acr,"auth_time":time});
        assert_eq!(
            ops_session_deadline(&claims(PASSKEY_ACR, now), now),
            Some(now + 300)
        );
        assert_eq!(
            ops_session_deadline(&claims(PASSKEY_ACR, now - 299), now),
            Some(now + 1)
        );
        assert!(ops_session_deadline(&claims(PASSKEY_ACR, now - 300), now).is_none());
        assert!(ops_session_deadline(&claims(PASSKEY_ACR, now + 31), now).is_none());
        assert!(ops_session_deadline(&claims("urn:moesegfault:acr:pwd", now), now).is_none());
        assert!(
            ops_session_deadline(&json!({"acr":PASSKEY_ACR,"auth_time":"1234"}), now).is_none()
        );
    }
}
