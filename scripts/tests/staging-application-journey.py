"""Exercise hosted staging from customer submission through the received Decisions email and grant.

See docs/deployment/staging-application-journey.md for the private mailbox bridge.
Only real staging origins are used; no HTTP routes are mocked.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic, sleep
from typing import Any
from urllib.parse import quote, urlsplit
from uuid import uuid4

from playwright.sync_api import Browser, CDPSession, Page, Playwright, Response, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_PRIVATE = ROOT / ".temp/staging-application-decisions/private"
SUBSCRIBE = "https://subscribe-staging.moesegfault.dev"
DECISIONS = "https://decisions-staging.moesegfault.dev"
LOGIN = "https://login-staging.moesegfault.dev"
IDENTITY = "https://identity-staging.moesegfault.dev"
AGENTS = "https://adash-staging.moesegfault.dev"
APP_PATH = "/api/applications"
ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{16,128}")
PLAN_PATTERN = re.compile(r"[a-z0-9-]{1,80}")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def require(condition: object, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def private_directory(path: Path) -> Path:
    path = path.resolve()
    require(path.is_relative_to(ROOT / ".temp"), "Private artifacts must stay under .temp in the checkout.")
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    path.chmod(0o700)
    return path


def write_private(path: Path, payload: Any) -> None:
    tmp = path.with_suffix(path.suffix + ".writing")
    with tmp.open("w", encoding="utf-8") as handle:
        tmp.chmod(0o600)
        json.dump(payload, handle)
        handle.write("\n")
    tmp.replace(path)


def wait_input(path: Path, timeout: int) -> str:
    end = monotonic() + timeout
    while monotonic() < end:
        if path.is_file():
            value = path.read_text(encoding="utf-8").strip()
            if value:
                return value
        sleep(0.5)
    raise RuntimeError(f"Timed out waiting for {path.name}.")


def launch(playwright: Playwright, show: bool) -> Browser:
    executable = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE") or shutil.which("chromium")
    return playwright.chromium.launch(headless=not show, executable_path=executable, args=["--no-sandbox"])


def browser_page(browser: Browser, credentials: Path | None = None) -> tuple[Page, CDPSession, str]:
    context = browser.new_context(locale="en-US", viewport={"width": 1200, "height": 860})
    page = context.new_page()
    page.set_default_timeout(30_000)
    cdp = context.new_cdp_session(page)
    cdp.send("WebAuthn.enable")
    authenticator = cdp.send("WebAuthn.addVirtualAuthenticator", {
        "options": {
            "protocol": "ctap2", "transport": "internal",
            "hasResidentKey": True, "hasUserVerification": True,
            "isUserVerified": True, "automaticPresenceSimulation": True,
        },
    })["authenticatorId"]
    if credentials is not None:
        for credential in json.loads(credentials.read_text(encoding="utf-8")):
            # CDP records backup flags but some Chromium builds do not accept them
            # on import. The actual private key and counter remain untouched.
            keys = ("credentialId", "isResidentCredential", "rpId", "privateKey", "userHandle", "signCount")
            cdp.send("WebAuthn.addCredential", {
                "authenticatorId": authenticator,
                "credential": {key: credential[key] for key in keys if key in credential},
            })
    return page, cdp, authenticator


def matches_response(response: Response, origin: str, path_pattern: str, method: str = "POST") -> bool:
    target = urlsplit(response.url)
    return (f"{target.scheme}://{target.netloc}" == origin and response.request.method == method
            and re.fullmatch(path_pattern, target.path) is not None)


def check_status(response: Response, allowed: tuple[int, ...], step: str) -> None:
    if response.status not in allowed:
        problem = None
        try:
            problem = response.json().get("error_code")
        except (ValueError, AttributeError):
            pass
        if not isinstance(problem, str) or re.fullmatch(r"[a-z_]{1,70}", problem) is None:
            problem = "unknown"
        correlation = response.headers.get("x-moesegfault-correlation-id", "")
        if re.fullmatch(r"[A-Za-z0-9:-]{1,100}", correlation) is None:
            correlation = "unavailable"
        raise RuntimeError(f"{step}: HTTP {response.status}, {problem}, correlation {correlation}")


def enroll(browser: Browser, private: Path, role: str, timeout: int) -> None:
    credentials_path = private / f"{role}.passkey.json"
    require(not credentials_path.exists(), f"Existing {role} passkey found; use the existing principal.")
    address = (private / f"{role}.email").read_text(encoding="utf-8").strip()
    require(bool(re.fullmatch(r"[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}", address)), "Invalid test mailbox address.")
    username = f"subapp_{role[0]}_{secrets.token_hex(5)}"
    code_path = private / f"{role}.verification-code"
    require(not code_path.exists(), f"Remove the previous {role} verification-code file before enrollment.")
    page, cdp, authenticator = browser_page(browser)
    page.goto(LOGIN + "/register", wait_until="domcontentloaded")
    page.locator('input[name="display_name"]').fill(f"Subscribe staging {role}")
    page.locator('input[name="username"]').fill(username)
    page.locator('input[name="email"]').fill(address)
    started = now()
    with page.expect_response(lambda response: matches_response(response, IDENTITY, r"/v1/registration-email-transactions")) as pending:
        page.get_by_role("button", name="Send verification code", exact=True).click()
    check_status(pending.value, (201,), "Start mailbox challenge")
    write_private(private / f"{role}.challenge.json", {"requested_at": started})
    print(f"{role}: mailbox challenge requested. Waiting for the controlled receipt.", flush=True)
    code = wait_input(code_path, timeout)
    require(re.fullmatch(r"[0-9]{8}", code), "Mailbox proof must contain exactly eight digits.")
    with page.expect_response(lambda response: matches_response(response, IDENTITY, r"/v1/registration-email-transactions/[^/]+/completion")) as pending:
        page.locator('input[name="code"]').fill(code)
        page.locator('input[name="code"]').press("Enter")
    check_status(pending.value, (200,), "Verify mailbox proof")
    code_path.unlink(missing_ok=True)
    page.get_by_text("Email verified. Complete signup within 10 minutes.", exact=True).wait_for()
    with page.expect_response(lambda response: matches_response(response, IDENTITY, r"/v1/registration-transactions/[^/]+/completion")) as pending:
        page.locator('button[name="method"][value="passkey"]').click()
    check_status(pending.value, (200, 201), "Enroll staged passkey")
    response = pending.value.json()
    result = cdp.send("WebAuthn.getCredentials", {"authenticatorId": authenticator})["credentials"]
    require(len(result) == 1, "Expected one new virtual WebAuthn credential.")
    write_private(credentials_path, result)
    write_private(private / f"{role}.enrollment.json", {
        "registered_at": now(), "username": username,
        "principal_id": response.get("account", {}).get("principal_id"),
    })
    page.context.close()
    print(f"{role}: staged mailbox proof and WebAuthn registration completed.", flush=True)


def binary(value: str) -> bytes:
    normalized = value.replace("-", "+").replace("_", "/")
    return base64.b64decode(normalized + "=" * (-len(normalized) % 4), validate=True)


def blob(value: bytes) -> str:
    return f"X'{value.hex()}'"


def fixture_person(browser: Browser, private: Path, role: str) -> tuple[str, str, str, str]:
    credentials_path = private / f"{role}.passkey.json"
    require(not credentials_path.exists(), f"Existing {role} passkey found; use the existing principal.")
    principal = str(uuid4())
    username = f"subapp_{role[0]}_{secrets.token_hex(5)}"
    authenticator_id = str(uuid4())
    audit = str(uuid4())
    handle = secrets.token_bytes(32)
    challenge = secrets.token_bytes(32)
    rp_host = urlsplit(LOGIN).hostname
    require(rp_host, "Missing staging relying party host.")
    page, cdp, authenticator = browser_page(browser)
    page.goto(LOGIN + "/login", wait_until="domcontentloaded")
    attestation = page.evaluate("""async ({challenge, handle, username, rp, role}) => {
        const credential = await navigator.credentials.create({publicKey: {
            rp: {id: rp, name: 'moeSegFault staging'},
            user: {id: new Uint8Array(handle), name: username, displayName: `Subscribe staging ${role}`},
            challenge: new Uint8Array(challenge), pubKeyCredParams: [{type: 'public-key', alg: -7}],
            authenticatorSelection: {residentKey: 'required', requireResidentKey: true, userVerification: 'required'},
            attestation: 'none', timeout: 10000,
        }});
        if (!(credential instanceof PublicKeyCredential)) throw new Error('No credential');
        return {id: Array.from(new Uint8Array(credential.rawId)), data: Array.from(new Uint8Array(credential.response.getAuthenticatorData()))};
    }""", {"role": role, "username": username, "rp": rp_host, "challenge": list(challenge), "handle": list(handle)})
    credentials = cdp.send("WebAuthn.getCredentials", {"authenticatorId": authenticator})["credentials"]
    require(len(credentials) == 1, "Expected one generated fixture credential.")
    credential = credentials[0]
    page.context.close()
    raw_id = bytes(attestation["id"])
    data = bytes(attestation["data"])
    length = int.from_bytes(data[53:55])
    require(credential["rpId"] == rp_host and binary(credential["credentialId"]) == raw_id
            and binary(credential["userHandle"]) == handle, "Generated credential did not bind the intended test principal.")
    require(data[:32] == hashlib.sha256(rp_host.encode()).digest() and data[32] & 0x45 == 0x45
            and data[32] & 0x80 == 0 and data[55:55 + length] == raw_id,
            "Attested credential was not a verified, extension-free fixture.")
    cose = data[55 + length:]
    require(16 <= len(cose) <= 4096, "Invalid fixture public key.")
    write_private(credentials_path, credentials)
    write_private(private / f"{role}.enrollment.json", {
        "generated_at": now(), "username": username, "principal_id": principal,
        "method": "staging_fixture_public_key"})
    sql = f"""
INSERT INTO principals
  (principal_id,kind,lifecycle_state,webauthn_user_handle,created_at,updated_at,state_changed_at)
  VALUES('{principal}','human','active',{blob(handle)},unixepoch(),unixepoch(),unixepoch());
INSERT INTO human_profiles(principal_id,display_name,locale,created_at,updated_at)
  VALUES('{principal}','Subscribe staging {role}','en',unixepoch(),unixepoch());
INSERT INTO account_profile_details(principal_id,profile_visibility,created_at,updated_at)
  VALUES('{principal}','private',unixepoch(),unixepoch());
INSERT INTO account_preferences(principal_id,locale,created_at,updated_at)
  VALUES('{principal}','en',unixepoch(),unixepoch());
INSERT INTO identifiers
  (identifier_id,principal_id,kind,value,normalized_value,is_primary,verification_state,verified_at,created_at,updated_at)
  VALUES('{uuid4()}','{principal}','username','{username}','{username}',1,'verified',unixepoch(),unixepoch(),unixepoch());
INSERT INTO authenticators
  (authenticator_id,principal_id,credential_id,public_key_cose,sign_count,aaguid,transports_json,backup_eligible,backup_state,label,created_at)
  VALUES('{authenticator_id}','{principal}',{blob(raw_id)},{blob(cose)},{int.from_bytes(data[33:37])},
         {blob(data[37:53])},'["internal"]',0,0,'Staging fixture only',unixepoch());
INSERT INTO security_audit_events
  (audit_event_id,event_name,occurred_at,observed_at,subject_principal_id,authenticator_id,outcome,correlation_id,policy_revision,context_json)
  VALUES('{audit}','identity.staging_fixture.created',unixepoch(),unixepoch(),'{principal}','{authenticator_id}',
         'success','{audit}',1,json_object('suite','subscription_applications','role','{role}'));
INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at)
  VALUES('{audit}',printf('security-audit/unix-day-%d/%s.json',CAST(unixepoch()/86400 AS INTEGER),'{audit}'),unixepoch());
""".lstrip()
    return principal, authenticator_id, username, sql


def prepare_fixtures(browser: Browser, private: Path) -> None:
    fixture_path = private / "identity-staging-fixtures.sql"
    require(not fixture_path.exists() and not (private / "applicant.passkey.json").exists(),
            "Existing applicant fixture or credential found.")
    principal, authenticator_id, username, sql = fixture_person(browser, private, "applicant")
    fixture_path.write_text("-- Scope: moesegfault-identity-staging only; synthetic account, no email identifiers.\n" + sql,
                            encoding="utf-8")
    cleanup_path = private / "identity-staging-suspend-fixtures.sql"
    audit = str(uuid4())
    cleanup_path.write_text(
        "-- Scope: exact synthetic staging applicant only.\n"
        "INSERT INTO security_audit_events "
        "(audit_event_id,event_name,occurred_at,observed_at,subject_principal_id,authenticator_id,outcome,correlation_id,policy_revision,context_json) "
        f"SELECT '{audit}','identity.staging_fixture.suspended',unixepoch(),unixepoch(),p.principal_id,'{authenticator_id}',"
        f"'success','{audit}',1,json_object('suite','subscription_applications') FROM principals p "
        f"JOIN identifiers i ON p.principal_id=i.principal_id AND i.kind='username' AND i.normalized_value='{username}' "
        f"WHERE p.principal_id='{principal}' AND p.lifecycle_state='active';\n"
        "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) "
        f"SELECT audit_event_id,printf('security-audit/unix-day-%d/%s.json',CAST(unixepoch()/86400 AS INTEGER),audit_event_id),unixepoch() "
        f"FROM security_audit_events WHERE audit_event_id='{audit}';\n"
        "UPDATE principals SET lifecycle_state='suspended',updated_at=unixepoch(),state_changed_at=unixepoch() "
        f"WHERE principal_id=(SELECT subject_principal_id FROM security_audit_events WHERE audit_event_id='{audit}');\n",
        encoding="utf-8",
    )
    print("Prepared one staging-only synthetic applicant with a genuine ES256 passkey. SQL was saved locally.", flush=True)


def api_get(page: Page, path: str) -> tuple[int, dict[str, Any]]:
    status, payload = page.evaluate("""async path => {
        const response = await fetch(path, {cache: 'no-store', credentials: 'same-origin'});
        return [response.status, await response.json()];
    }""", path)
    return int(status), payload


def authenticate(page: Page, storage: tuple[CDPSession, str, Path]) -> None:
    cdp, authenticator, credentials_path = storage
    with page.expect_response(lambda response: matches_response(response, IDENTITY, r"/v1/authentication-transactions/[^/]+/completion")) as authenticated:
        page.get_by_role("button", name="Use a passkey", exact=True).click()
    check_status(authenticated.value, (200,), "Verify staged passkey assertion")
    # Identity rejects non-increasing sign counters. Save as soon as the assertion
    # commits, even if the caller's independent OIDC callback subsequently fails.
    write_private(credentials_path, cdp.send("WebAuthn.getCredentials", {"authenticatorId": authenticator})["credentials"])


def login(page: Page, origin: str, path: str, storage: tuple[CDPSession, str, Path]) -> dict[str, Any]:
    page.goto(f"{origin}/auth/login?path={quote(path, safe='')}&locale=en", wait_until="domcontentloaded")
    if page.url.startswith(LOGIN + "/"):
        authenticate(page, storage)
    page.wait_for_url(re.compile(re.escape(origin + path) + r"(?:[?#].*)?$"), timeout=30_000)
    status, session = api_get(page, "/api/session")
    require(status == 200 and session.get("authenticated") is True, "Staging passkey app session was not established.")
    return session


def applicant_page(browser: Browser, private: Path) -> Page:
    credentials = private / "applicant.passkey.json"
    page, cdp, authenticator = browser_page(browser, credentials)
    login(page, SUBSCRIBE, "/", (cdp, authenticator, credentials))
    return page


def click_review_email(page: Page, html: str, request_id: str, expected_digest: str | None = None) -> str:
    # Preserve the actual anchor and its text while keeping the message body inert.
    page.set_content("""<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">""" + html,
      wait_until="domcontentloaded")
    require(request_id in page.locator("body").inner_text(), "Received mail is for a different application.")
    button = page.get_by_role("link", name="查看并回复", exact=True)
    href = button.get_attribute("href")
    if href is None or not re.fullmatch(re.escape(DECISIONS) + r"/d/[A-Za-z0-9_-]{43}", href):
        raise RuntimeError("Received button is outside the staging Decisions capability route.")
    digest = hashlib.sha256(href.encode()).hexdigest()
    require(expected_digest is None or digest == expected_digest, "Received button does not match the previously verified Decision.")
    with page.expect_navigation(url=href, wait_until="domcontentloaded") as opened:
        button.click()
    require(opened.value is not None and opened.value.status == 200 and page.url == href,
            "The original mail button did not open the live Decisions page.")
    return digest


def expect_completed(page: Page) -> None:
    page.get_by_role("heading", name="已提交回复", exact=True).wait_for()
    require(page.locator("form").count() == 0, "A completed Decision still allows submission.")


def verify_review_email(browser: Browser, private: Path, html: Path) -> None:
    receipt = json.loads((private / "application.result.json").read_text(encoding="utf-8"))
    request_id = receipt["application_id"]
    require(ID_PATTERN.fullmatch(request_id) and receipt["application_approved"], "Expected an approved application receipt.")
    applicant = applicant_page(browser, private)
    reviewer = browser.new_context(java_script_enabled=False).new_page()
    click_review_email(reviewer, html.read_text(encoding="utf-8"), request_id, receipt["decision_link_digest"])
    expect_completed(reviewer)
    status, observed = api_get(applicant, f"{APP_PATH}/{request_id}")
    application = observed.get("application", {})
    require(status == 200 and application.get("status") == "approved"
            and application.get("grant", {}).get("id") == receipt["grant_id"],
            "The original email and the applicant no longer show the same committed grant.")
    write_private(private / "application.email-click.json", {
        "checked_at": now(), "application_id": request_id, "received_button_clicked": True,
        "application_status": application["status"], "grant_id": receipt["grant_id"],
    })
    print("The original email button showed a completed Decision; Subscribe confirmed the same approved application and grant.", flush=True)


def submit_application(page: Page, private: Path, plan: str, resume: bool) -> str:
    require(PLAN_PATTERN.fullmatch(plan), "Invalid plan id.")
    marker = private / "application.submitted.json"
    if resume:
        intent = json.loads(marker.read_text(encoding="utf-8"))
        require(intent["plan"] == plan and ID_PATTERN.fullmatch(intent["id"]), "Saved application does not match the requested plan.")
        status, response = api_get(page, f"{APP_PATH}/{intent['id']}")
        require(status == 200 and response["application"]["status"] == "pending", "Saved application is not pending for this account.")
        return str(intent["id"])
    require(not marker.exists(), "Use --resume to avoid creating a second application in this fixture.")
    page.goto(f"{SUBSCRIBE}/?locale=en&plan={plan}#apply", wait_until="domcontentloaded")
    started = now()
    with page.expect_response(lambda response: matches_response(response, SUBSCRIBE, APP_PATH)) as submitted:
        page.locator("#apply form button").click()
    check_status(submitted.value, (200, 201), "Submit staging application")
    application = submitted.value.json()["application"]
    request_id = application["id"]
    require(ID_PATTERN.fullmatch(request_id), "Unexpected application id.")
    require(application["status"] == "pending" and application["plan_id"] == plan, "Expected pending request for the selected plan.")
    write_private(marker, {"id": request_id, "plan": plan, "requested_at": started})
    return str(request_id)


def wait_for_approval(page: Page, request_id: str, timeout: int) -> dict[str, Any]:
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        status, response = api_get(page, f"{APP_PATH}/{request_id}")
        require(status == 200, "Applicant could not re-read the submitted application.")
        application = response["application"]
        if application["status"] == "approved":
            return application
        require(application["status"] == "pending", "The application was resolved without approval.")
        sleep(1)
    raise RuntimeError("Decisions accepted the response; Billing approval did not appear before the deadline.")


def active_grant(page: Page, plan: str, grant: dict[str, Any]) -> None:
    status, fresh = api_get(page, "/api/billing")
    require(status == 200, "Applicant could not re-read Billing.")
    active = [item for item in fresh["subscriptions"] if item["plan_id"] == plan and item["status"] == "active"]
    require(len(active) == 1 and active[0]["id"] == grant["id"]
            and active[0]["current_period_end"] == grant["current_period_end"],
            "The account did not show exactly one matching active grant.")


def run_journey(browser: Browser, private: Path, plan: str, timeout: int, resume: bool) -> None:
    applicant = applicant_page(browser, private)
    request_id = submit_application(applicant, private, plan, resume)
    status, before = api_get(applicant, "/api/billing")
    require(status == 200 and not any(item["plan_id"] == plan and item["status"] == "active"
                                    for item in before["subscriptions"]), "Use a fresh staging fixture for a new grant.")
    print("Application submitted and verified pending without an active grant. Waiting for the controlled receipt.", flush=True)

    message = wait_input(private / "application.review-email.html", timeout)
    reviewer = browser.new_context(java_script_enabled=False).new_page()
    decision_link_digest = click_review_email(reviewer, message, request_id)
    reviewer.get_by_role("heading", name=re.compile(re.escape(request_id))).wait_for()
    reviewer.get_by_role("radio", name="批准并开通订阅", exact=True).check()
    status, pending = api_get(applicant, f"{APP_PATH}/{request_id}")
    require(status == 200 and pending["application"]["status"] == "pending",
            "Opening the invitation or selecting a choice changed the pending application.")
    with reviewer.expect_response(lambda response: matches_response(response, DECISIONS, r"/d/[A-Za-z0-9_-]{43}/submit")) as submitted:
        reviewer.get_by_role("button", name="确认并提交", exact=True).click()
    check_status(submitted.value, (303,), "Confirm approval in Decisions")
    expect_completed(reviewer)
    approved = wait_for_approval(applicant, request_id, timeout)
    grant = approved["grant"]
    require(approved["id"] == request_id and approved["plan_id"] == plan and isinstance(grant, dict),
            "The approved request does not match the submitted application.")
    active_grant(applicant, plan, grant)

    reopened = browser.new_context(java_script_enabled=False).new_page()
    click_review_email(reopened, message, request_id, decision_link_digest)
    expect_completed(reopened)
    active_grant(applicant, plan, grant)
    applicant.goto(f"{SUBSCRIBE}/#activate", wait_until="domcontentloaded")
    applicant.locator("#activation-code").wait_for()
    write_private(private / "application.result.json", {
        "completed_at": now(), "mailbox_button_clicked": True, "application_approved": True,
        "pending_until_confirmation": True, "active_grant_observed": True,
        "same_button_reopened_completed": True, "legacy_code_entry_visible": True,
        "application_id": request_id, "grant_id": grant["id"], "decision_link_digest": decision_link_digest,
    })
    print("The real email button approved the application in Decisions; Subscribe showed one matching grant and the legacy code entry.", flush=True)


def verify_agents(browser: Browser, private: Path, tier: str) -> None:
    credentials = private / "applicant.passkey.json"
    page, cdp, authenticator = browser_page(browser, credentials)
    page.add_init_script("""if (location.origin === 'https://adash-staging.moesegfault.dev')
        localStorage.setItem('magents.language', 'en');""")
    page.goto(f"{AGENTS}/auth/login?return_to=%2F%23usage", wait_until="domcontentloaded")
    if page.url.startswith(LOGIN + "/"):
        authenticate(page, (cdp, authenticator, credentials))
    page.wait_for_url(f"{AGENTS}/#usage", timeout=30_000)
    status, account = api_get(page, "/v1/account")
    require(status == 200 and account.get("plan") == tier, "Agents staging did not recognize the applicant's subscription.")
    return_path = f"{AGENTS}/billing/return"
    page.get_by_role("link", name="Manage subscription", exact=True).click()
    page.wait_for_url(re.compile(re.escape(SUBSCRIBE) + r"/\?.*$"), timeout=30_000)
    page.locator(f'a[href="{return_path}"]').first.click()
    page.wait_for_url(f"{AGENTS}/#usage", timeout=30_000)
    status, after = api_get(page, "/v1/account")
    require(status == 200 and after.get("account_id") == account.get("account_id") and after.get("plan") == tier,
            "The exact Agents return did not preserve the account and committed tier.")
    print(f"Agents staging dashboard and exact billing return both read the granted {tier} tier for the same account.", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=DEFAULT_PRIVATE)
    parser.add_argument("--headed", action="store_true", help="Use a visible Chromium instance.")
    parser.add_argument("--wait", type=int, default=420, help="Seconds to await the mailbox bridge.")
    subparsers = parser.add_subparsers(dest="command", required=True)
    enrollment = subparsers.add_parser("enroll")
    enrollment.add_argument("role", choices=("applicant",))
    subparsers.add_parser("prepare-fixtures", help="Generate private local artifacts for reviewed staging fixture provisioning.")
    run = subparsers.add_parser("run")
    run.add_argument("--plan", default="agents-go")
    run.add_argument("--resume", action="store_true", help="Continue the same privately recorded pending application.")
    agents = subparsers.add_parser("verify-agents", help="Read the real downstream account and test the registered Agents return.")
    agents.add_argument("--tier", choices=("go", "plus", "pro"), default="go")
    email = subparsers.add_parser("verify-review-email", help="Click the original received HTML action and read the matching approved application.")
    email.add_argument("html", type=Path, help="HTML MIME part retained from the exact received administrator email.")
    args = parser.parse_args()
    os.umask(0o077)
    private = private_directory(args.private_dir)
    with sync_playwright() as playwright:
        browser = launch(playwright, args.headed)
        try:
            if args.command == "enroll":
                enroll(browser, private, args.role, args.wait)
            elif args.command == "prepare-fixtures":
                prepare_fixtures(browser, private)
            elif args.command == "verify-agents":
                verify_agents(browser, private, args.tier)
            elif args.command == "verify-review-email":
                verify_review_email(browser, private, args.html)
            else:
                run_journey(browser, private, args.plan, args.wait, args.resume)
        finally:
            browser.close()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        # Playwright call logs can include filled OTPs or authorization URLs.
        print(f"Staging journey failed: {error if isinstance(error, RuntimeError) else type(error).__name__}", file=sys.stderr)
        sys.exit(1)
