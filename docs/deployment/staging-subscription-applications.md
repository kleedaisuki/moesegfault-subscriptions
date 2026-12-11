# Staging subscription applications

This delivery adds the customer application home, the dedicated Ops approval host,
and the Notifications binding to staging. The existing production configs and
approval-client roster remain isolated. Existing mailed codes and legacy
redemption endpoints continue to use their existing paths and persistence.

| Resource | Staging identity |
| --- | --- |
| Customer | `subscribe-staging.moesegfault.dev`; `subscribe-staging` OIDC client |
| Ops | `subscribe-ops-staging.moesegfault.dev`; `subscribe-ops-staging` OIDC client; independent Ops Worker and session D1 |
| Billing | Existing staging Worker and D1; `NOTIFICATIONS` binds the staging `NotificationsApi` named entrypoint |

## Provision and deploy

1. Register only the public keys and exact callback in the [Ops manifest](../../infra/subscribe-ops-staging-client.json).
   This repository owns the app-specific [audited staging overlay](../../infra/identity-staging), generated with
   the Identity OAuth migration renderer. The separate Wrangler file addresses the
   staging Identity D1 only; it is for `d1 migrations list/apply`, not a Worker
   deployment. Verify the migration is the only pending file and read back the
   client registration using the fixed client ID. Its private key belongs only to
   the Ops BFF `CLIENT_PRIVATE_KEY_JWK` secret, passed on stdin.
2. Billing uses the existing `ADMIN_EMAIL`. Provision a create-only, base64url
   32-byte `APPLICATION_MAIL_OUTBOX_KEY` and a JSON `OPS_OPERATOR_SUBJECTS` secret
   in staging Billing. The list contains only separately approved pairwise Ops
   subjects; the ID is visible to the holder via their authenticated Ops session
   after a verified passkey login. Use the existing staging roster as the source
   for later changes and retain existing approved reviewers. An empty list
   initializes an inert review role; it grants no review rights. Retain the mail
   key until queued encrypted snapshots have settled. Never copy credentials
   from one environment to the other.
3. Use a candidate branch and `gh workflow run ci.yml --ref <candidate> -f delivery=staging-only`.
   Staging release preflights the required binding names, applies additive
   migrations, then deploys Billing, Ops, and the customer BFF in that order. Ops
   and Subscribe share the immutable Wasm/frontend artifact. The deployment smoke
   covers the applicant and review boundaries in addition to prior checks.

## Verify and roll back

In an authorized staging browser, apply as a known test customer, inspect the
actual email in the configured administrator inbox, and open the review link as
a different approved passkey reviewer. Verify that pending means no grant, and
approval produces the same subscription in both the customer's status and Billing
`/v1/me`. Repeat the request/approval to check the original receipt and period.
Distinguish Billing outbox handoff, Notifications provider acceptance, and actual
inbox receipt in the deployment record.

To pause new applications, set Billing `APPLICATION_SUBMISSIONS_ENABLED=false` in
the staging binding config while keeping the route variables and Ops deployment.
Set Subscribe `APPLICATIONS_ENABLED=false` to restore the previous homepage. The
queue, existing application history, and legacy activation remain available; keep
the new runtime through settlement of already-created applications and mail events.

## Accepted staging release — 2026-12-11 Asia/Singapore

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
excludes test credentials and principal identifiers. See the
[browser driver](staging-application-journey.md) for the two-person acceptance path.

A read-only follow-up at 21:58 Singapore time clicked the review button from the
actual received HTML part. Passkey sign-in returned to the original request, and
both the live UI and API showed the same already-approved Agents Go application.
See the [email-button acceptance](staging-application-journey.md#hosted-acceptance-2026-12-11).
