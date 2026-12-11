"""Exercise the deployed staging subscription application and passkey approval flow.

See docs/deployment/staging-application-journey.md for the private mailbox bridge.
Only public staging origins are accepted; no HTTP routes are mocked.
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
from ipaddress import IPv4Address
from pathlib import Path
from time import monotonic, sleep
from typing import Any
from urllib.parse import quote, urlsplit
from uuid import uuid4

from playwright.sync_api import Browser, CDPSession, Page, Playwright, Response, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_PRIVATE = ROOT / ".temp/staging-applications/private"
SUBSCRIBE = "https://subscribe-staging.moesegfault.dev"
OPS = "https://subscribe-ops-staging.moesegfault.dev"
LOGIN = "https://login-staging.moesegfault.dev"
IDENTITY = "https://identity-staging.moesegfault.dev"
AGENTS = "https://adash-staging.moesegfault.dev"
APP_PATH = "/api/applications"
OPS_PATH = "/api/ops/applications"
ROLES = ("applicant", "reviewer")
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
    flags = ["--no-sandbox"]
    edge = os.environ.get("SUBSCRIPTIONS_E2E_OPS_EDGE_IPV4")
    if edge:
        flags.append(f"--host-resolver-rules=MAP {urlsplit(OPS).hostname} {IPv4Address(edge)}")
    return playwright.chromium.launch(headless=not show, executable_path=executable, args=flags)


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
    require(not fixture_path.exists() and not any((private / f"{role}.passkey.json").exists() for role in ROLES),
            "Existing fixtures or credentials found.")
    fixtures = [fixture_person(browser, private, role) for role in ROLES]
    fixture_path.write_text("-- Scope: moesegfault-identity-staging only; synthetic accounts, no email identifiers.\n"
                            + "\n".join(row[3] for row in fixtures), encoding="utf-8")
    cleanup_path = private / "identity-staging-suspend-fixtures.sql"
    cleanup: list[str] = []
    for principal, authenticator_id, username, _ in fixtures:
        audit = str(uuid4())
        cleanup.extend([
            "INSERT INTO security_audit_events "
            "(audit_event_id,event_name,occurred_at,observed_at,subject_principal_id,authenticator_id,outcome,correlation_id,policy_revision,context_json) "
            f"SELECT '{audit}','identity.staging_fixture.suspended',unixepoch(),unixepoch(),p.principal_id,'{authenticator_id}',"
            f"'success','{audit}',1,json_object('suite','subscription_applications') FROM principals p "
            f"JOIN identifiers i ON p.principal_id=i.principal_id AND i.kind='username' AND i.normalized_value='{username}' "
            f"WHERE p.principal_id='{principal}' AND p.lifecycle_state='active';",
            "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) "
            f"SELECT audit_event_id,printf('security-audit/unix-day-%d/%s.json',CAST(unixepoch()/86400 AS INTEGER),audit_event_id),unixepoch() "
            f"FROM security_audit_events WHERE audit_event_id='{audit}';",
            "UPDATE principals SET lifecycle_state='suspended',updated_at=unixepoch(),state_changed_at=unixepoch() "
            f"WHERE principal_id=(SELECT subject_principal_id FROM security_audit_events WHERE audit_event_id='{audit}');",
        ])
    cleanup_path.write_text("-- Scope: exact synthetic staging fixtures only.\n" + "\n".join(cleanup) + "\n", encoding="utf-8")
    print("Prepared two staging-only synthetic principals with genuine ES256 passkeys. Identity has not been mutated.", flush=True)


def api_get(page: Page, path: str) -> tuple[int, dict[str, Any]]:
    status, payload = page.evaluate("""async path => {
        const response = await fetch(path, {cache: 'no-store', credentials: 'same-origin'});
        return [response.status, await response.json()];
    }""", path)
    return int(status), payload


def api_post(page: Page, path: str, csrf: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    status, payload = page.evaluate("""async ({path, csrf, body}) => {
        const response = await fetch(path, {method: 'POST', credentials: 'same-origin',
            headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf}, body: JSON.stringify(body)});
        return [response.status, await response.json()];
    }""", {"path": path, "csrf": csrf, "body": body})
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


def roster_subject(browser: Browser, private: Path) -> None:
    credentials = private / "reviewer.passkey.json"
    page, cdp, authenticator = browser_page(browser, credentials)
    session = login(page, OPS, "/ops", (cdp, authenticator, credentials))
    subject = session.get("user", {}).get("sub")
    require(isinstance(subject, str) and bool(subject), "Reviewer session did not supply its verified Ops subject.")
    write_private(private / "reviewer.subject.json", {"subject": subject})
    print("Reviewer passkey session verified; pairwise subject saved privately for staging-only roster.", flush=True)


def valid_review_url(value: str, request_id: str) -> bool:
    link = urlsplit(value)
    return (link.scheme == "https" and link.netloc == urlsplit(OPS).netloc
            and link.path == f"/applications/{request_id}" and not link.query and not link.fragment)


def verify_review_email(browser: Browser, private: Path, html: Path) -> None:
    receipt = json.loads((private / "application.result.json").read_text(encoding="utf-8"))
    request_id = receipt["application_id"]
    require(ID_PATTERN.fullmatch(request_id) and receipt["application_approved"], "Expected the original approved application receipt.")
    credentials = private / "reviewer.passkey.json"
    reviewer, cdp, authenticator = browser_page(browser, credentials)
    reviewer.set_content(html.read_text(encoding="utf-8"), wait_until="domcontentloaded")
    button = reviewer.get_by_role("link", name="审核申请", exact=True)
    href = button.get_attribute("href")
    require(href is not None and valid_review_url(href, request_id), "The received button does not identify this staging application.")
    with reviewer.expect_navigation(url=href, wait_until="domcontentloaded") as opened:
        button.click()
    require(opened.value is not None and opened.value.status == 200, "The received button did not open the live review page.")

    expected_api_path = f"{OPS_PATH}/{request_id}"
    with reviewer.expect_response(lambda r: matches_response(r, OPS, expected_api_path, "GET"), timeout=30_000) as loaded:
        reviewer.get_by_role("link", name=re.compile("sign in", re.I)).first.click()
        reviewer.wait_for_url(re.compile(re.escape(LOGIN) + r"/.*"))
        authenticate(reviewer, (cdp, authenticator, credentials))
        reviewer.wait_for_url(href, timeout=30_000)
    check_status(loaded.value, (200,), "Open the received review link as the staged reviewer")
    application = loaded.value.json()["application"]
    grant = application.get("grant")
    require(application["id"] == request_id and application["status"] == "approved"
            and application["plan_id"] == "agents-go" and bool(grant)
            and grant["plan_id"] == "agents-go", "The email opened a different application or grant.")
    reviewer.locator("main").get_by_text(re.compile(r"^(Approved|已批准)$")).first.wait_for()
    write_private(private / "application.email-click.json", {
        "checked_at": now(), "application_id": request_id, "received_button_clicked": True,
        "application_status": application["status"], "plan_id": application["plan_id"],
    })
    print("The original received email button opened the matching staging application and showed Approved after passkey login.", flush=True)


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


def run_journey(browser: Browser, private: Path, plan: str, timeout: int, direct: bool, resume: bool) -> None:
    credentials = private / "applicant.passkey.json"
    applicant, cdp, authenticator = browser_page(browser, credentials)
    applicant_storage = (cdp, authenticator, credentials)
    login(applicant, SUBSCRIBE, "/", applicant_storage)
    request_id = submit_application(applicant, private, plan, resume)
    status, before = api_get(applicant, "/api/billing")
    require(status == 200 and not any(item["plan_id"] == plan and item["status"] == "active"
                                    for item in before["subscriptions"]), "Use a fresh staging fixture for a new grant.")
    print("Application submitted and verified pending without an active grant.", flush=True)

    mail_received = not direct
    if direct:
        receipt = json.loads(wait_input(private / "application.provider-sent.json", timeout))
        require(receipt.get("application_id") == request_id and receipt.get("state") == "sent", "Provider proof does not match this application.")
    review_url = f"{OPS}/applications/{request_id}" if direct else wait_input(private / "application.review-link", timeout)
    require(valid_review_url(review_url, request_id), "Review link must identify this exact staging application.")
    credentials = private / "reviewer.passkey.json"
    reviewer, cdp, authenticator = browser_page(browser, credentials)
    reviewer_storage = (cdp, authenticator, credentials)
    reviewer.goto(review_url, wait_until="domcontentloaded")
    scanner = reviewer.context.new_page()
    denied = scanner.goto(f"{OPS}{OPS_PATH}/{request_id}", wait_until="domcontentloaded")
    require(denied is not None and denied.status in (401, 403), "The unverified review link could access application details.")
    scanner.close()
    status, pending = api_get(applicant, f"{APP_PATH}/{request_id}")
    require(status == 200 and pending["application"]["status"] == "pending", "Opening the review link changed the pending application.")
    print("The real Ops link is read-only before authenticated review.", flush=True)
    if reviewer.url.startswith(LOGIN + "/"):
        authenticate(reviewer, reviewer_storage)
    else:
        sign_in = reviewer.get_by_role("link", name=re.compile("sign in", re.I))
        sign_in.first.click()
        authenticate(reviewer, reviewer_storage)
    reviewer.wait_for_url(re.compile(re.escape(review_url) + r"(?:[?#].*)?$"), timeout=30_000)
    with reviewer.expect_response(lambda response: matches_response(response, OPS, f"{OPS_PATH}/{request_id}/approve")) as approved:
        reviewer.get_by_role("button", name=re.compile("approve", re.I)).first.click()
    check_status(approved.value, (200,), "Approve and grant")
    approved_application = approved.value.json()["application"]
    require(approved_application["status"] == "approved", "Review did not commit approval.")
    status, reviewer_session = api_get(reviewer, "/api/session")
    require(status == 200 and reviewer_session.get("csrfToken"), "No current reviewer CSRF state.")
    replay_status, replay = api_post(reviewer, f"{OPS_PATH}/{request_id}/approve", reviewer_session["csrfToken"], approved.value.request.post_data_json)
    require(replay_status == 200 and replay["application"].get("grant") == approved_application.get("grant"),
            "Same approval did not recover its original receipt.")

    status, fresh = api_get(applicant, "/api/billing")
    if status == 401:
        login(applicant, SUBSCRIBE, "/account", applicant_storage)
        status, fresh = api_get(applicant, "/api/billing")
    require(status == 200, "Applicant could not re-read Billing.")
    active = [item for item in fresh["subscriptions"] if item["plan_id"] == plan and item["status"] == "active"]
    require(len(active) == 1, "Approval did not create exactly one matching active grant.")
    grant = approved_application["grant"]
    require(active[0]["id"] == grant["id"] and active[0]["current_period_end"] == grant["current_period_end"],
            "Billing read and approval receipt report different subscription outcomes.")
    application_status, observed = api_get(applicant, f"{APP_PATH}/{request_id}")
    require(application_status == 200 and observed["application"]["status"] == "approved", "Applicant did not see committed approval.")
    applicant.goto(f"{SUBSCRIBE}/#activate", wait_until="domcontentloaded")
    applicant.locator("#activation-code").wait_for()
    write_private(private / "application.result.json", {
        "completed_at": now(), "mailbox_link_observed": mail_received, "application_approved": True,
        "unauthenticated_link_read_only": True, "active_grant_observed": True, "approval_replay_matched": True,
        "legacy_code_entry_visible": True, "application_id": request_id,
    })
    print("Reviewer approved, and applicant observed one matching active grant and the approved request.", flush=True)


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
    enrollment.add_argument("role", choices=ROLES)
    subparsers.add_parser("prepare-fixtures", help="Generate private local artifacts for reviewed staging fixture provisioning.")
    subparsers.add_parser("reviewer-subject")
    run = subparsers.add_parser("run")
    run.add_argument("--plan", default="agents-go")
    run.add_argument("--resume", action="store_true", help="Continue the same privately recorded pending application.")
    run.add_argument("--verified-provider-only", action="store_true",
                     help="Open deterministic review URL without claiming inbox observation; check provider separately.")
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
            elif args.command == "reviewer-subject":
                roster_subject(browser, private)
            elif args.command == "verify-agents":
                verify_agents(browser, private, args.tier)
            elif args.command == "verify-review-email":
                verify_review_email(browser, private, args.html)
            else:
                run_journey(browser, private, args.plan, args.wait, args.verified_provider_only, args.resume)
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
