# Subscription applications

Decision recorded 2026-12-11. Subscribe owns the applicant experience, Decisions
owns the inbox approval, and Billing owns the grant. See the [staging journey](deployment/staging-application-journey.md)
and [production runbook](deployment/production-subscription-applications.md).

## Customer experience

The public Subscribe home starts with **Apply for a subscription**. A customer
selects a plan, signs in through the existing Identity client, confirms the
account and plan, and explicitly submits. **My subscriptions** shows the
customer's own active subscriptions and the separate application history.
An application neither authorizes payment nor creates a recurring charge.

| Entry | Contract |
| --- | --- |
| `/` and `/products` | Browse the catalog, select an eligible plan, and apply. Retain the existing product hints and validated continuation. |
| `/account` | Read subscriptions and application outcomes, withdraw a pending request, manage the billing profile, or redeem a code. `?embedded=1` remains read-only. |
| `/#activate` and `/account#activate` | Keep old activation links, including the bounded continuation across sign-in. |
| `/amail/authorize/{id}` and `/claim/{id}` | Preserve their existing authentication and semantics. Paid-plan eligibility and payer/budget consent remain separate. |

The deployment's requestable plan list is independent of the public active plan
catalog. A matching active subscription can be renewed through the same form.
An active incompatible tier remains on its current plan through its term.
One pending application per account and product is enforced in D1; a customer
can withdraw and apply for a different plan. Retrying submission with the same
idempotency key returns its original record, including after a decision.

## Approval from the administrator inbox

1. Billing commits the application and its mail outbox row together. The
   environment's existing `ADMIN_EMAIL` supplies the exact recipient. Neither
   the applicant nor the browser supplies an approval destination.
2. Billing calls the environment-paired `DecisionsApi` named service binding
   with the `subscribe` service, application reference, plan and terms, and
   approve/deny choices. Decisions sends its own invitation through Notifications.
   The invitation contains a private, opaque, scoped link with a seven-day expiry.
3. Opening the link shows that one application. An explicit confirmation POST
   records the choice; a preview or email scanner's GET leaves it pending.
   The inbox link is the authorization: a holder of a forwarded link can submit
   the decision while it is valid. There is no Subscribe Ops hostname, queue,
   reviewer roster, or reviewer Identity sign-in in this design.
4. Decisions calls Billing's named `SubscriptionDecisions` entrypoint through a
   [Worker service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/).
   The public Billing handler returns 404 for this path. Billing matches the
   decision ID, application ID, event ID, choice and invitation deadline, then
   records the event and settles the application in a single D1 transaction.

Approval reuses the activation grant machinery and existing renewal anchor.
The applicant sees an approved application with the committed grant; consumers
read the same entitlement through their existing Billing integration. Denial,
withdrawal, expired invitations, retired plans, changed terms, and incompatible
active tiers create no grant. A delayed replay of the exact accepted callback
returns the existing outcome. A callback racing the invitation receipt is
retryable; a competing withdrawal leaves the application withdrawn.

## Delivery and tracing

A post-commit attempt plus a scheduled drain covers lost acknowledgements
and short outages. Before sending, Billing durably freezes the invitation payload
and recipient under the per-environment `APPLICATION_MAIL_OUTBOX_KEY`. It reuses
`subscribe:application:{id}:decision` across retries, including a recipient change.
A successful Decisions handoff stores only the decision ID and deadline and
clears the encrypted payload. Handoff, actual inbox delivery, response, and
committed Billing receipt are separately observable. Correlate by application ID,
Decisions ID and callback event ID. Keep raw email and bearer URLs private.

Migration 0008 requeues pending invitations issued by the retired review UI.
Closed applications, activation codes, grant snapshots, and existing issuance,
lookup, redemption, profile and product API contracts stay in place.
