//! Browser-facing application routes. Review stays in the Decisions service.

use worker::Method;

const BROWSER_PATH: &str = "/api/applications";
const BILLING_PATH: &str = "/v1/applications";

/// Forward only the exact account-owned application operations.
pub fn application_path(path: &str, method: Method) -> Option<String> {
    if path == BROWSER_PATH {
        return matches!(method, Method::Get | Method::Post).then(|| BILLING_PATH.into());
    }

    let tail = path.strip_prefix(BROWSER_PATH)?.strip_prefix('/')?;
    match (method, tail.split_once('/')) {
        (Method::Get, None) if application_id(tail) => Some(format!("{BILLING_PATH}/{tail}")),
        (Method::Post, Some((id, "withdraw"))) if application_id(id) => {
            Some(format!("{BILLING_PATH}/{tail}"))
        }
        _ => None,
    }
}

fn application_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn customer_routes_expose_read_create_and_owner_withdrawal() {
        let id = "abcdefghijklmnopqrstuvwxyzABCD01";
        assert_eq!(
            application_path(BROWSER_PATH, Method::Get).as_deref(),
            Some(BILLING_PATH)
        );
        assert_eq!(
            application_path(BROWSER_PATH, Method::Post).as_deref(),
            Some(BILLING_PATH)
        );
        let detail = format!("{BROWSER_PATH}/{id}");
        assert_eq!(
            application_path(&detail, Method::Get),
            Some(format!("{BILLING_PATH}/{id}"))
        );
        assert_eq!(
            application_path(&format!("{detail}/withdraw"), Method::Post),
            Some(format!("{BILLING_PATH}/{id}/withdraw"))
        );
        assert!(application_path(&format!("{detail}/withdraw"), Method::Get).is_none());
        assert!(application_path(&format!("{detail}/"), Method::Get).is_none());
    }

    #[test]
    fn browser_cannot_forward_review_actions_or_decision_callbacks() {
        let id = "abcdefghijklmnopqrstuvwxyzABCD01";
        for path in [
            "/api/ops/applications".to_owned(),
            format!("/api/ops/applications/{id}/approve"),
            format!("{BROWSER_PATH}/{id}/approve"),
            format!("{BROWSER_PATH}/{id}/decline"),
            "/v1/subscription-application-decisions".to_owned(),
        ] {
            assert!(application_path(&path, Method::Get).is_none());
            assert!(application_path(&path, Method::Post).is_none());
        }
    }
}
