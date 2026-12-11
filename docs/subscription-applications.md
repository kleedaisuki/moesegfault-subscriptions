# Subscription applications

Status: implemented and deployed to staging on 2026-12-11. Supersedes the grant
desk's manual-first workflow while retaining its fulfillment and compatibility
contracts. See [Subscribe UI integration](subscribe-ui.md) and the
[staging acceptance record](deployment/staging-subscription-applications.md).

## Decision

Make Subscribe's front door **Apply for a subscription**. The customer picks a plan,
signs in, and submits an account-bound application. Subscribe Ops opens on its
**Review queue**. Approval directly applies the entitlement to that Billing account
and exposes the receipt to the customer. Request, fulfillment, and active subscription
remain distinct records: a submitted request confers no entitlement, whereas an
approved request always has a committed grant. The application is neither payment
authorization nor a recurring billing agreement.

This solves the account discovery problem of operator-initiated direct grants: the
customer has authenticated before creating the request, so the operator opens the
right account from the queue rather than exchanging an account ID or choosing a
recipient. [GitLab's access requests](https://docs.gitlab.com/api/access_requests/)
and [GitHub's approval queue](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/managing-requests-for-personal-access-tokens-in-your-organization)
provide product precedents for separate applicant and reviewer actions. Send each new
application directly to the configured administrator inbox with a deep link to its
review; the page and queue remain the durable status readback.

## Account and navigation

| Surface | Behavior |
| --- | --- |
| `/` | Public, application-first catalog. Use requested product/plan hints to focus the relevant choice. Make **My subscriptions** and **I have an activation code** visible. Guests can browse; selecting **Sign in and apply** starts the current Identity SSO with the chosen local context. After sign-in, show the selected plan and account for confirmation; require an explicit submit. |
| `/products` | Retain the public catalog and supported hints. Its application action enters the same form; the existing-code action remains available. |
| `/account` | Authenticated **My subscriptions**: actual owned and expired subscriptions, separate **My applications** history, existing code redemption, and one account-wide billing profile. `/account?embedded=1` keeps the existing read-only Account widget. The widget's management link changes to the full `/account` view instead of the application homepage. |
| `/#activate` and `/account#activate` | Keep both landing paths. The SPA routes the old root fragment to the existing code form and preserves the exact allowed continuation and UI hints; carry an explicit bounded local activation intent across SSO because URI fragments never reach the Worker. Keep the old login path and callback registration. |
| `/amail/authorize/{id}` and issued `/claim/{id}` links | Retain their own entry points, authentication, and semantics. A grant supplies amail paid-plan eligibility; the separate hosted consent governs payer association and usage budget. |

Keep the current allowlist for application return targets and `app`/`plan` UI hints.
Agents can keep sending its existing root URL and exact `/billing/return` target.
An ordinary guest entry stays public; a paired management handoff can reuse the
existing once-per-tab SSO behavior after the BFF validates its destination. SSO
only restores the form context; the user explicitly submits the application.
Persist at most a validated continuation with the application, not an arbitrary
redirect. Show **Return to Agents** on the status view for a valid origin, including
while pending, with accurate copy about whether a new grant has taken effect. The
product still refreshes the authoritative grant through its current return route.

Display the plan, period, and authenticated account before submit. Derive a free
or self-service CTA from product policy; for example, retain amail's existing Free
entry rather than making it await human approval. Maintain a deployment-owned
requestable plan list distinct from the existing catalog's `active` flag: an active
plan may be sold or granted through another flow. An authenticated applicant with
an active same-plan subscription sees **Request renewal**, including the current
end date. Other active tiers display the current plan and next eligible date; an
application does not silently schedule an upgrade or convert its remaining time.
The user can submit with zero billing-profile fields; invoice data, payment and
contact verification have separate purposes. No free-text reason is required to
apply.

## Review and fulfillment

Policy: one pending application per `(account_id, product_id)`. If the customer
repeats the same request, bring them back to its record. To pick a different plan,
withdraw the pending application and submit a new one. History stays intact. A
pending application stays actionable until a reviewer decides or its owner withdraws;
its displayed age helps reviewers prioritize, and the UI promises no approval SLA.

```text
pending ── approve + redeem in one D1 transaction ──> approved (grant receipt)
        ├─ decline with user-visible reason ──────> declined
        └─ withdraw by the owner ─────────────────> withdrawn
```

The queue lists oldest pending requests first, with plan/product filters and exact
receipt lookup. A reviewer sees the request, the authenticated account, current
subscription and before/after period, then approves or declines. The account and
plan come from the request, not the review form. The reviewer can decline with an
appropriate explanation or leave it pending, but cannot approve a different plan
under the applicant's existing confirmation. **Manual grant** remains a separate
Ops action. If there is a matching pending application, direct the reviewer to it
before offering a separate extension. Concurrent legacy redemption or a manual
grant can change a reviewed subscription's period; require a fresh review rather
than silently extending a different period or treating it as fulfillment.

Persist a fingerprint of the material terms shown at submission: plan/product ID,
duration, entitlement set, and any explicitly versioned product policy that the
application represents. Locale copy edits alone do not invalidate a request. A
retired plan or changed terms require a new customer confirmation; show that outcome
on the request without granting changed terms. Billing checks the current subscription
version and compatible tier in the actual approval write; the preview is advisory.
The grant snapshot is recorded on approval under the existing fulfillment rules.

Use the [grant desk](subscription-grant-desk.md) direct operation, with an additive
unique application-to-receipt mapping. Approval transaction: conditionally claim the
pending request, create/redeem the internal activation record, and set `approved`
with actor and receipt. Failure of any step rolls the transaction back. A competing
review or withdrawal sees the committed terminal state, and an approval retry sees
the same receipt. An identical create retry resolves the same record even if it is
now terminal; a deliberately new application uses a new operation key. This maps
directly to [D1's batch transaction semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

## Administrator email

Use the existing [NotificationsApi contract](https://github.com/kleedaisuki/moesegfault-indentity/blob/c374356/apps/notifications/README.md)
for mail delivery, not the existing [Decisions bearer-link flow](https://github.com/kleedaisuki/moesegfault-indentity/blob/c374356/apps/decisions/README.md)
for approval. Decisions collects a response from the link holder and sends it via
an allowlisted service callback. That event attests to a response to the invitation,
not an authenticated Billing operator. Turning it into a grant would change the
reviewer's identity and assurance contract. An existing Notifications message
already supports a labeled HTTPS action URL, so this route requires neither a
Decisions callback registration nor a platform template/schema change.

Billing uses the environment's fixed `ADMIN_EMAIL` secret and the `subscribe`
sender. Route `POST /v1/messages` through an environment-paired `NOTIFICATIONS`
service binding to the named `NotificationsApi` entrypoint. Use `service=subscribe`,
`template=notification`, and an `action` labeled **Review application**. Include
the application reference, plan, duration and submission time. The review page
shows applicant identity and the underlying subscription; the email needs neither
their contact details nor a token. Generate the action URL from the configured Ops
origin and canonical application ID (`/applications/{id}`), not request-supplied
origins or links. Preview requests and email scanners can only GET a read-only
page. A fresh authorized Ops session can review immediately; anyone else must
authenticate and satisfy the operator roster and write-assurance policy before the
existing approval/decline POST. Forwarding conveys navigation, not authority. If
the application has already been resolved, the same link shows the current result.

Write one notification outbox event in the same Billing D1 transaction as the
new application. A durable event plus a post-commit background attempt and a
scheduled drain covers failures between application commit and notification
acceptance ([transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)).
Submission retries recover the original application/event; they never synthesize
a replacement email on a lost HTTP response. Before the first binding call, freeze
the validated recipient and full notification payload, including any delivery
expiry, in an encrypted retry snapshot. Persist the original
`Idempotency-Key: subscribe:application:{id}:review` with it; later dispatch
attempts use the identical destination and payload across configuration changes.
Keep `APPLICATION_MAIL_OUTBOX_KEY` independent per environment and drain its
retained snapshots before rotation.
An invalid/missing mailbox configuration can surface as a blocked delivery while
the committed application remains visible in the Ops queue. The successfully
accepted notification owns its own provider retry policy. Keep its `message_id`
for operational lookup, then discard the Billing-side mail payload. Record
handoff acceptance, provider acceptance, and the business review as separate
facts. Delivery expiry bounds mail retries only, not the lifetime of the pending
application or the authenticated review URL. Outbox and Notifications diagnostics
correlate by application/event and `message_id`, without exposing recipient values.

Contract check (2026-12-11): the checked-in Notifications schema accepted a
synthetic Subscribe review payload, and its actual renderer emitted the expected
sender, subject and HTTPS action in both HTML and plain text. Production and
staging public health endpoints for Decisions and Notifications returned 200.
After building the Billing Worker, `node scripts/tests/application-notifications-runtime.mjs`
exercises the compiled Billing WASM, actual D1 migration and named workerd service
binding with a local Notifications fixture. Concurrent drains claim once; a lost
acknowledgement survives restart and a changed configured mailbox with an identical
payload and key; acceptance records the stable receipt and clears the encrypted
snapshot. The fixture never contacts a live mailbox. Real admin delivery and
authenticated review remain separate hosted release acceptance.

## Proposed additions

| Owner | Routes and records |
| --- | --- |
| Subscribe BFF, authenticated customer | `GET /api/applications`; `POST /api/applications` with `{plan_id}` and `Idempotency-Key`; `GET /api/applications/{id}`; `POST /api/applications/{id}/withdraw`. Account comes from the current verified session. The list excludes other accounts and the embedded viewer remains read-only. |
| Subscribe Ops BFF, dedicated staff session | `GET /api/ops/applications` and `/{id}`, plus `POST .../{id}/approve` and `.../{id}/decline`. Only the existing proposed operator role authorizes review. Approved receipts join the same grant history as manual actions. |
| Billing | Separate request and reviewer routes under `/v1`, distinct audience checks. Add `subscription_applications` with account/product/plan, terms digest, create intent, timestamps, state, outcome and receipt reference. A partial unique index covers pending `(account_id, product_id)`; queue and owner history use matching indexes. Keep `/v1/me` and legacy issuance, redemption and response enums unchanged. |
| Notifications | Existing named `NotificationsApi` and general notification template; add an environment-paired caller binding and Billing application outbox, using the existing administrator address and sender. |

## Release

Serve the full loop in staging before switching the public homepage: user applies
from an actual Agents button, the configured staging mailbox receives the message,
and a signed-in reviewer approves from its actual link. The user sees the receipt
and returns to freshly read Agents entitlement. Verify that link scanning and a
forwarded click by an ordinary user cannot approve; an old email for a withdrawn
application shows the committed state. Simulate a lost notification acknowledgement,
replay with the identical message key, and confirm the application remains reviewable
through a transient mail failure. Exercise withdrawal versus approval, repeated
staff action, changed plan terms and legacy `/#activate` through SSO. Include an
owned active-plan renewal to verify the existing period anchor and product allowances
survive. Validate that an amail approval still needs its separate consent to spend.
Enable new submissions only after the review queue and administrator delivery are
ready. Rollback pauses new submissions while keeping queued notifications and
existing applications readable/actionable, along with codes and issued claim links.
