# Staging application browser journey

Use this acceptance driver after enabling [staging deployment](staging-subscription-applications.md).
It uses the hosted Subscribe, OIDC, Billing, and Decisions services. A Chromium
virtual WebAuthn authenticator signs in the staging applicant. The configured
administrator inbox supplies the actual Decisions button; the reviewer uses that
button from a separate signed-out browser context. The driver uses neither a
reviewer account nor a generated review URL.

## Prepare a staging applicant

The driver needs Python 3.11+ with Playwright, plus Chromium on `PATH` or
`PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

```bash
uv venv .temp/staging-applications-venv
uv pip install --python .temp/staging-applications-venv/bin/python playwright==1.56.0
python=.temp/staging-applications-venv/bin/python
driver=scripts/tests/staging-application-journey.py
private=.temp/staging-application-decisions/private
```

Set `applicant.email` in the owner-only private directory for real registration and
run `$python "$driver" enroll applicant`. After the driver requests the challenge,
save the controlled mailbox's exact eight-digit code to `applicant.verification-code`.
The driver removes the code after verification and saves its isolated passkey there.

For an authorized application-only fixture, run `$python "$driver" prepare-fixtures`.
This generates a resident ES256 Chromium passkey and local provisioning and
suspension SQL for one synthetic applicant. Applying provisioning SQL to
`moesegfault-identity-staging` creates a synthetic account, public authenticator,
and audit trail. The hosted login still requires a genuine passkey assertion and
OIDC exchange. Record this as fixture provisioning; actual mailbox enrollment is
the test above. The existing `--private-dir` option supports separate runs. Use
a fresh test applicant or a plan for which the fixture has no active grant.

## Submit, open the received email, and approve

```bash
$python "$driver" run --plan agents-go
```

Once `application.submitted.json` appears, match its application ID with the
newly received email in the administrator inbox. Extract the **actual HTML MIME
part** of that received message into `$private/application.review-email.html`.
Write a temporary file in the same private directory and rename it into place.
This is the actual inbox-receipt evidence: a Decisions API link, status lookup,
or provider `sent` event proves a different milestone.

The driver clicks the real **查看并回复** button and checks that the open form
identifies the same request as the applicant. It selects approval and verifies
the Billing application remains pending until **确认并提交**. After submitting,
it checks one matching active grant, clicks the original email button again in
a fresh context, observes the completed Decisions page, confirms the grant
remains the same, and opens `/#activate`. The output is
`$private/application.result.json`. To verify the original button again for a
completed application, run `$python "$driver" verify-review-email <received-html-part>`.

Use `run --resume` for a privately recorded request that remains pending, so the
same email and application can be used after timeouts. For an Agents plan, run
`$python "$driver" verify-agents --tier go` after approval. This verifies the actual
Agents dashboard recognizes the grant, then exercises the exact registered
Manage subscription and return path for the same account.

After acceptance, suspend the synthetic applicant with the generated SQL in
staging Identity D1. Keep test credentials and received MIME, including the
capability URL, in the owner-only directory and out of logs, artifacts and
screenshots. An operator can report timestamps and approved/granted state from
the result file without publishing capability data.

## Hosted Decisions acceptance — 2026-12-11 UTC

[Staging release 48802220014](https://github.com/kleedaisuki/moesegfault-subscriptions/actions/runs/48802220014)
served immutable application artifact `c75a40f9b32c4517bca385a9fa54ed53f5d005aa`.
The existing synthetic applicant signed in with its hosted Identity passkey and
submitted `platform-monthly` at 14:28:56 UTC. The controlled administrator inbox
received the exact message at 14:29:04.893 UTC. Its stored original MIME, sender,
recipient, and application reference matched.

Chromium clicked **查看并回复** in the actual received HTML, with a fresh browser
context and no reviewer Identity session. Decisions displayed the exact request
ID; opening the form and selecting approval left the application pending.
After confirmation, Billing showed the same request approved with one active,
matching subscription. A second click on the original email button in another
fresh context opened the submitted state; the grant ID and validity period
stayed the same. The existing `/#activate` form was still visible.

Read-only checks confirmed Billing accepted one Decisions handoff, Decisions
completed email delivery and the private callback on their first attempts,
Notifications recorded provider acceptance on its first attempt, and Billing
held one matching redemption receipt. The synthetic applicant was suspended
again with an audit event. Evidence retains the immutable release and outcomes;
actual MIME, passkeys, capability links, and application identifiers stay private.

## Historical Ops acceptance — 2026-12-11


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
again.
