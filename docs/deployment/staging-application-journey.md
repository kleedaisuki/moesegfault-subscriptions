# Staging application browser journey

Use this acceptance driver after [staging deployment](staging-subscription-applications.md).
It uses real staging Login/Identity OIDC, a Chromium virtual WebAuthn authenticator
for each test identity, the public Subscribe and Ops UIs, and the actual Billing
readback. It never routes or mocks an HTTP request. Use only newly owned staging
fixtures; never import credentials belonging to an existing user.

## Prepare test principals

The driver needs Python 3.11+ with Playwright and either Chromium on `PATH` or
`PLAYWRIGHT_CHROMIUM_EXECUTABLE`. Install test dependencies beneath the checkout:

```bash
uv venv .temp/staging-applications-venv
uv pip install --python .temp/staging-applications-venv/bin/python playwright==1.56.0
python=.temp/staging-applications-venv/bin/python
driver=scripts/tests/staging-application-journey.py
```

If the new Ops custom hostname's negative resolver cache is still live, verify
the public DNS answer and HTTPS service first. `SUBSCRIPTIONS_E2E_OPS_EDGE_IPV4`
can pin that published address in Chromium for the one staging hostname while
keeping the genuine hostname, certificate verification and remote Worker.

For real registration, place a separately owned mailbox address in each of
`applicant.email` and `reviewer.email` within `.temp/staging-applications/private`
using owner-only permissions. Run `$python "$driver" enroll applicant` and
`$python "$driver" enroll reviewer` in separate terminals. After each announces
its challenge, the mailbox owner can save that exact new email's eight-digit
proof to the matching `<role>.verification-code` under the same directory.
The driver removes the proof after verification. Both newly created credentials
are isolated, synthetic, and persisted in mode-0600 files; save them only in
this ignored private directory.

When registration mail proof requires unavailable human input, use an explicitly
authorized application-only fixture instead. `$python "$driver" prepare-fixtures`
generates two genuine resident ES256 Chromium credentials for the deployed
**staging** Login relying party, plus local SQL artifacts for operator review.
The provisioning file exclusively inserts two new private principals, usernames,
public passkeys, and audit records. It creates no email identifiers, signed
Identity sessions, or verification facts. An operator applies the reviewed SQL
to **`moesegfault-identity-staging` only** after checking the exact D1 identity.
Record this as administratively provisioned fixtures, not completed registration
or OTP verification. The subsequent passkey challenge, assertion, signed OAuth
flow, and reviewer authorization are still exercised against the hosted Identity.

Once the Ops callback works, use `$python "$driver" reviewer-subject`. Provision
only the returned pairwise Ops subject from the private `reviewer.subject.json`
into the agreed staging operator roster. Keep the existing roles intact. These
virtual authenticators are test credentials, not a way to enroll ordinary operators.

## Submit, receive, approve

```bash
$python "$driver" run --plan agents-go
```

After `application.submitted.json` appears, locate the exact newly received review
mail in the configured administrator inbox using sender and application ID.
Save only its actual HTTPS link to `application.review-link` (owner-only). The
driver verifies the exact staging origin and request path, opens that URL, checks
anonymous read protection and the unchanged pending state, then signs in through
the reviewer passkey and clicks the live approval action. It checks an identical
approval replay and the applicant's exact committed grant, plus old code entry
access through `/#activate`. `application.result.json` records those outcomes.

When resuming a privately recorded pending application, add `--resume` rather
than sending a replacement request. If the configured inbox is unavailable, an
operator may read the matching Billing `application_notification_outbox` row and
Notifications provider state using authorized staging access. Save a private
`application.provider-sent.json` containing `application_id` and `state: "sent"`,
and run with `--verified-provider-only` (add `--resume` if the request was already
created). This proves native provider acceptance and a real deterministic review
URL round trip, **not** inbox placement or opening a received link. Record that
distinction in release evidence; the driver does not claim delivery for this mode.

For an Agents plan, run `$python "$driver" verify-agents --tier go` after grant
approval. This signs the same applicant in to the real Agents dashboard, checks
its entitlement, then follows **Manage subscription** and the exact registered
return link to verify the account and committed tier remain the same.

After approved acceptance, remove only the temporary reviewer subject from the
staging roster. For administratively provisioned fixtures, the generated suspension
SQL identifies the two exact test principal IDs and usernames, records an audit
event, and suspends the two fixtures without removing audit history. Never put
the private workspace contents into source, CI artifacts, screenshots, or reports.

## Hosted acceptance, 2026-12-11

The staged Workers serving the application feature were delivered from `5373325`.
The original deploy job uploaded the Workers and ran the older smoke successfully;
its newly added plan endpoint check hit an edge still serving the previous route
and returned 401. The bounded readiness repair subsequently passed in
[staging release 48784136396](https://github.com/kleedaisuki/moesegfault-subscriptions/actions/runs/48784136396).

Two operator-approved synthetic principals with locally generated ES256 passkeys
were provisioned only in the Identity staging D1. No mailbox became an Identity
identifier and no synthetic authenticated session was inserted. Both principals
performed real Chromium passkey assertions and hosted OIDC sign-in. Only the
reviewer subject was temporarily rostered in the dedicated Ops application.

One browser application for `agents-go` was created. Before approval, the
application was pending and Billing showed no matching active subscription.
Billing persisted one accepted notification handoff; Notifications recorded
native provider `sent` on attempt 1. The connected mailboxes did not expose the
exact received message, so the browser resumed the same application with the
provider-confirmed deterministic link. Anonymous access to application details
was denied and visiting that URL left the application pending.

At 20:39 Singapore time the reviewer approved from the real Ops page. Repeating
the same approval returned the identical grant receipt. The applicant saw the
approved request and exactly one active Billing subscription matching the grant
ID and end date. The legacy `/#activate` browser entry still displayed its code
form. The same applicant subsequently opened the actual Agents dashboard, saw
`go`, followed Manage subscription into Subscribe, and returned through the
registered product route; Agents again read `go` on the same account. This is
hosted application, provider acceptance, review, grant, and downstream entitlement
evidence; it does not certify administrator inbox placement or a click from a
received email.

A follow-up Cloudflare Email Sending `emailSendingAdaptive` query used the exact
provider message ID and submission-time window. Its `delivered` event at 20:36:45
Singapore time confirms acceptance by the configured recipient's mail server.
The paired inbound `emailRoutingAdaptive` event showed `dropped`, action `worker`,
and an empty error detail. An exact recipient/application-ID read-only index count
in the deployed amail D1 returned one persisted message at 20:36:45.672 Singapore
time. Thus this instance of the provider routing label did not mean the message was
discarded from amail. Only receipt metadata was read; the browser acceptance still
used the deterministic review URL rather than opening the mailbox message.

At 21:58:05 Singapore time a separate read-only follow-up retrieved the exact
received RFC 5322 object from amail, checked its sender, recipient and application
reference, and rendered its original HTML MIME part. Chromium clicked the actual
「审核申请」 anchor, followed the browser navigation, signed in with the scoped
staging reviewer passkey, and returned to the same link. The live review API
returned the original application ID, `agents-go`, `approved`, and its committed
grant; the review UI rendered Approved. The follow-up made no new business
decision and its temporary reviewer role was removed and the fixture suspended
again. Reproduce this with `verify-review-email <received-html-part>` in the
browser driver, after preparing the same reader and approved-application receipt.
