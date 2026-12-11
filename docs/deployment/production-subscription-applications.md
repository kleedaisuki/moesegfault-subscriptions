# Production subscription applications

The administrator reviews a single application from a private email sent by
Decisions through Notifications. Billing applies the grant over an internal
service binding. There is no standalone public approval console or reviewer
sign-in. See [the design](../subscription-applications.md).

## Preflight

- Verify the production Billing `ADMIN_EMAIL` from an authoritative private
  source; preserve it for both Decisions invitations and legacy code issuance.
  On 2026-12-11 a short-lived, authenticated zero-traffic version override
  verified the existing recipient. The original Billing version was checked at
  100% afterward and the probe sent no mail. The address stays in private
  environment configuration.
- Provision the independent 32-byte `APPLICATION_MAIL_OUTBOX_KEY` as a
  create-only production secret. Keep the existing Billing admin key, legacy
  sender, amail, and Subscribe client credentials.
- The old staging and production Ops custom domains were detached and the
  corresponding Identity clients disabled on 2026-12-11. The audited disable
  overlays retain the previous registration history.

## Promotion

Promote the immutable artifact that passed the live [staging email journey](staging-application-journey.md).
First deploy Billing and Subscribe in paused mode:

```bash
gh workflow run ci.yml --ref main -f delivery=production-only \
  -f artifact_run_id=ACCEPTED_STAGING_RUN -f production_application_mode=paused
```

Paused mode keeps the existing customer homepage and activates Billing's named
`SubscriptionDecisions` callback while blocking new applications. Configure the
paired production Decisions registry and named binding to Billing. Verify the
exact binding using provider readback; public callback requests must return 404.

If the latest uploaded Worker version is an undeployed diagnostic, account-level
`secret put` refuses to update it. Upload the checksum-verified paused Billing
artifact first, attach the create-only key with `versions secret put`, and inspect
that exact new version's production bindings before explicitly deploying it.
Apply the Billing migrations first. Never promote the old diagnostic version.

Then promote the **same artifact** with `production_application_mode=enabled`.
The production smoke checks the public homepage, catalog, and authorization
boundaries while keeping production codes and entitlements unchanged. Observe
real deliveries by application/decision/event ID without logging the email link.
Reapplying paused mode stops new applications while preserving previously
created applications and their valid approval links.

## Release record — 2026-12-11 UTC

[Subscription PR #4](https://github.com/kleedaisuki/moesegfault-subscriptions/pull/4)
and [Decisions configuration PR #37](https://github.com/kleedaisuki/moesegfault-indentity/pull/37)
were merged. The checked [staging artifact](https://github.com/kleedaisuki/moesegfault-subscriptions/actions/runs/48802220014)
was staged first with production Billing intake paused, then enabled by
[production promotion 48803759526](https://github.com/kleedaisuki/moesegfault-subscriptions/actions/runs/48803759526)
after readback of production Decisions version `9dbb6052-bb2e-400d-b7b7-f3bd30301a11`.
Final production Billing version `584616f1-2b24-48f2-8788-d36e26c36ea9` and
Subscribe version `45d14b30-abed-47c9-945d-1472b7e5c64f` passed production smoke.
The private callback returned 404 over public HTTP, and the original activation
authorization boundaries were preserved. In production Chromium selected a
public plan and reached confirmation; both the activation button and the old
`/#activate` link carried activation intent into actual hosted sign-in. The real
mail and entitlement write were exercised in staging; production promotion sent
no test invitations and made no test entitlement writes.
