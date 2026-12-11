# Staging subscription applications

Subscribe is the customer application entry point. Billing saves the request
and registers a private email Decision. Decisions queues the email through
Notifications, renders its single-request form, and delivers the response through
the private Billing entrypoint. The existing activation code entry and APIs
remain available in both application deployment modes.

| Resource | Staging identity |
| --- | --- |
| Customer | `subscribe-staging.moesegfault.dev`; existing `subscribe-staging` OIDC client |
| Billing | Existing staging Worker and D1; `DECISIONS` binds staging `DecisionsApi` |
| Decisions | `decisions-staging.moesegfault.dev`; registry for `subscribe` binds `SUBSCRIBE_CALLBACK` to Billing's named `SubscriptionDecisions` entrypoint |
| Notifications | Existing staging Notifications service; Decisions sends as `subscribe` |

## Provision and deploy

1. Preserve the existing Billing `ADMIN_EMAIL`, `BILLING_ADMIN_KEY` and
   `APPLICATION_MAIL_OUTBOX_KEY`, and the customer BFF's `CLIENT_PRIVATE_KEY_JWK`.
   Billing's legacy Notifications and email bindings remain in place.
2. On initial rollout, publish the Billing callback before binding it in Decisions:
   `gh workflow run ci.yml --ref <candidate> -f delivery=staging-only -f staging_application_mode=paused`.
   The workflow preflights secret names, applies additive migrations, then
   releases Billing and Subscribe. Paused keeps the legacy homepage and closes
   customer intake; callbacks and existing application history remain available.
3. Register `subscribe` in staging Decisions with binding `SUBSCRIBE_CALLBACK`
   and exact path `/v1/subscription-application-decisions`. Confirm the staging
   service binding targets the `SubscriptionDecisions` named Billing entrypoint.
   Notifications authorizes sender `subscribe` for the producing service.
   The browser uses only the Decisions invitation in the configured mailbox.
4. Re-run staging delivery with `staging_application_mode=enabled`. The workflow
   verifies immutable artifacts, capture metadata, public health, the private
   callback boundary and legacy API authorization.

## Verify and roll back

Use the [staging browser journey](staging-application-journey.md) to submit,
retrieve the exact administrator email, click its actual button, and verify
pending before confirmation and the matching entitlement after approval. A healthy
Decisions worker, a queued invitation, provider acceptance, and the received
message are separate milestones. Record which were observed.

To pause new applications, use `staging_application_mode=paused` with the accepted
implementation. It preserves current application history, both legacy activation
entry points, and already-issued Decisions links. Keep the private bindings
available while existing requests settle.

The [hosted Decisions acceptance](staging-application-journey.md#hosted-decisions-acceptance--2026-12-11-utc)
follows the exact received link through confirmation, the private callback, and
the single committed Billing grant.

## Historical Ops release — 2026-12-11 Asia/Singapore


[Staging run 48784136396](https://github.com/kleedaisuki/moesegfault-subscriptions/actions/runs/48784136396)
passed packaging, version/capture readback and public smoke at 20:39 Singapore
time. It served source `f9f076448212f2fa0676da012e75c725e7997270` and selected only
staging Workers. The [first run](https://github.com/kleedaisuki/moesegfault-subscriptions/actions/runs/48783038772)
finished uploading the same application runtime but failed smoke on an old edge
returning 401 for a then-unknown public plans route. Its successor adds a bounded
readiness retry for that old edge response and still requires the live catalog.

One owned, administratively provisioned staging applicant and a separate temporary
reviewer signed in to the real Identity over passkeys. The new Agents Go application
first appeared as pending with no active grant. Billing handed off its notification
on attempt 1; the staging Notifications data independently recorded native provider
acceptance (`sent`) on attempt 1. A subsequent read-only Cloudflare Email Sending
lookup for that exact provider message ID recorded `delivered` at 20:36:45
Singapore time. The corresponding inbound routing event reported `dropped` with
action `worker`, while a read-only count against amail's mailbox index confirmed
one persisted receipt for the exact application ID and configured address at
20:36:45.672. For this message, the routing status did not describe the mailbox
write. The reviewer used the exact expected authenticated deep link; guest
navigation left the application pending.

The reviewer approved in the live Ops UI. A repeated approval returned the same
receipt. The applicant read one active 30-day Agents Go grant from the real Billing
account, matching the approval receipt. The same applicant then followed the
actual Agents Manage subscription and return actions and saw the same account on
Go. The existing `/#activate` UI was still reachable; the compiled local Billing
runtime separately redeemed an old code against the same subscription and preserved
its immutable receipts. Synthetic passkeys cover actual hosted login, not actual
staging account registration or inbox verification. The two test principals were
suspended and the temporary reviewer was removed from the staging roster. Evidence
excludes test credentials and principal identifiers. See the [earlier browser journey](staging-application-journey.md#historical-ops-acceptance--2026-12-11).

A read-only follow-up at 21:58 Singapore time clicked the review button from the
actual received HTML part. Passkey sign-in returned to the original request, and
both the live UI and API showed the same already-approved Agents Go application.
See the [email-button acceptance](staging-application-journey.md#historical-ops-acceptance--2026-12-11).
