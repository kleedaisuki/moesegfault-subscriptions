# Production subscription applications

Production uses a dedicated `moesegfault-subscribe-ops` Worker, session D1, and
the `subscribe-ops` confidential Identity client. Its exact callback and public
key live in [the public registration](../../infra/subscribe-ops-production-client.json).
The [audited production overlay](../../infra/identity-production) is scoped to
the production Identity D1. The setup reuses neither staging principals nor keys.
Only public registration material is checked in.

## Preflight

1. Register the isolated Ops client and deploy the Ops shell from an accepted
   immutable staging artifact. Configure its independent `CLIENT_PRIVATE_KEY_JWK`.
   This is independent of Billing's applicant entry point. Production users can
   continue using existing Subscribe and activation surfaces during onboarding.
2. Verify the exact production Billing `ADMIN_EMAIL` separately from the reviewer
   identity. Keep the existing binding for legacy issuance and the app notification
   outbox. Worker secret listings confirm presence, not the recipient's value.
   Use an authoritative private configuration source or verified runtime readback.
   Keep the address out of source, GitHub logs, and diagnostics.
3. Enroll the explicitly designated production reviewer. Verify a fresh authentic
   passkey session on the dedicated Ops client; capture only the approved pairwise
   `sub`. Provision the production Billing `OPS_OPERATOR_SUBJECTS` secret and a
   separate create-only 32-byte `APPLICATION_MAIL_OUTBOX_KEY`, using protected input.
   Email addressing, GitHub identity and staging role occupancy are not reviewer
   authentication. Keep the Ops audience separate from the legacy Billing allowlist.

## Promotion and readback

Merge the checked implementation and promote its successful staging artifact using
the existing main-only release workflow. The `paused` release mode publishes the
approval surfaces and compatibility changes with new applications paused and the
old customer homepage intact:

```bash
gh workflow run ci.yml --ref main -f delivery=production-only \
  -f artifact_run_id=ACCEPTED_STAGING_RUN -f production_application_mode=paused
```

Confirm the designated production session can load the Ops approval queue, and
that the public and nonoperator paths retain their existing auth boundaries.
Once the reviewer and mailbox are verified, promote the **same artifact** with
`production_application_mode=enabled`. Deploy Billing, Ops, and the customer BFF
in that order. The production smoke reads plan availability and auth boundaries;
it does not issue, consume or approve a production grant. Legacy `BILLING_ADMIN_KEY`,
email binding, activation hashes, existing data, plan catalog and consumer
audiences stay in place. Pause again using the same mode if onboarding or review
needs intervention; already-created applications stay reviewable.
