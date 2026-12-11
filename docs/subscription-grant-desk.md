# Subscription grant desk

Status: archived proposal, 2026-12-11. The [application-first workflow](subscription-applications.md)
uses Decisions email links for customer applications in place of a separate grant
desk. The existing CLI, issued links, and redemption flow remain supported. The
remainder records the original operator-desk proposal rather than the deployed
approval procedure.

## Decision

Move routine subscription issuance to a browser-only Subscribe Ops desk. An operator
grants directly to a known Billing account, or creates one claim link when the account
is unknown. Billing's durable receipt tells the operator whether the action succeeded.
Email is a sharing channel, not a dependency, credential, or success signal.

The deployed [CLI](admin-operations.md) correctly preserves a stable issuance intent,
but it makes a workstation secret, terminal access, an administrator mailbox, and a
manual copy necessary for every grant. The email provider cannot share the D1 write
transaction. Consequently a delivery marked `unknown` is real coordination work even
when Billing has already created a usable grant. A web wrapper around legacy issuance
would retain those problems. A direct-email form would also require a verified address
contract: Subscribe's current `openid profile` login and self-declared Billing email
provide no recipient authority. GitHub's [organization invitation](https://docs.github.com/en/organizations/managing-membership-in-your-organization/inviting-users-to-join-your-organization)
illustrates the distinction between a verified-email invitation, pending cancellation,
and actual membership. The local Decisions app is precedent for inert links and explicit
confirmation; it is not the Billing write authority.

## Operator and recipient flows

| Situation | Operator | Recipient |
| --- | --- | --- |
| Known account | Paste the environment-tagged Billing account number, or open it from an authenticated support case. Select a plan; review the masked account number, current plan, and before/after date; confirm **Grant**. | Opens the product with the existing account; no separate claim step. |
| Unknown account / not yet registered | Select a plan and create a single-use link. Default claim deadline: seven days; selectable one, seven, or 30 days. Copy it into the existing chat or email conversation. | Opens Subscribe, signs in or registers, reviews the signed-in account and plan, then explicitly claims. The subscription period starts only on confirmation, subject to the existing renewal rules. |

Give authenticated users a **Copy account number** action in Subscribe. Canonicalize
its presentation prefix for the selected environment; the value maps to the existing
opaque `billing_accounts.id`, not a new account join or a bearer credential. Lookup
requires an exact ID and an operator role; return masked context and only subscription
fields relevant to the action. Keep free-text profile details out of the results. A
support case can carry the ID only when derived from a verified customer session. A
targeted link, if needed, uses the same ID binding as direct grant; an unbound link
explicitly says the first signed-in account to confirm receives the grant. An operator
chooses that distribution mode explicitly; a missing account number never falls back
to an unbound link.

The desk opens on **New grant** and **History**, with the environment in the header.
One confirmation shows the exact plan, duration and recipient (or bearer-link mode).
If the selected product already has an active different plan, show the current plan
and end date before confirm. Identical-tier renewal extends the current end without
changing the subscription identifier or the start of the active period. No plan is
converted in place. A concurrent change makes a stale preview return a fresh review
state instead of blindly extending an unexpected date.

History uses a stable receipt ID. Filter by receipt/account/plan/status, with
`Granted`, `Pending`, `Claimed`, `Withdrawn`, or `Expired`; `Granted` is the direct
outcome, `Claimed` the link outcome. An unclaimed link supports **Copy link** and
**Withdraw link**. On a lost response, retry or open history using the same operation
ID. The receipt shows actor, reason, recipient where known, plan snapshot, and actual
effect on the subscription. Sharing is outside the completion status. Billing and
the product readback, not a user-facing return URL, establish entitlement.

## Boundaries

- **Subscribe Ops** uses a separate environment-paired host and confidential OIDC
  client (`subscribe-ops` / `subscribe-ops-staging`), a host-only session, and the
  existing Subscribe login building blocks. The normal Subscribe cookies and clients
  retain their existing purpose. Bootstrap a small Billing-owned operator roster keyed
  by verified `(issuer, sub)` in the Ops client's sector. Review roster changes as
  deployment configuration; the desk cannot appoint operators. Billing checks the
  current roster for each management operation. An authentic consumer token alone
  never gains an operations role. The IdP establishes identity, not business roles:
  see [Identity integration](https://github.com/kleedaisuki/moesegfault-indentity/blob/c374356/docs/integrating-app.md).
- **Operator authentication:** run Identity `prompt=login` when a new write session is
  required and validate the signed ID token's nonce, real `auth_time`, and
  `acr=urn:moesegfault:acr:passkey-uv`. Identity already exposes this signed assurance;
  its login supports passkeys and passwords rather than an upstream `acr_values`
  selector. The desk explains the passkey requirement and retains the review draft
  through reauthentication. Use one fresh write session rather than prompting again
  for each grant. Session lifetime is bounded by the chosen freshness window and the
  actual access-token expiry. Exact Origin and session-bound CSRF apply to browser
  mutations. Billing validates the dedicated Ops access audience independently of
  `BILLING_AUDIENCES`, and checks signed assurance (matching issuer, audience, subject,
  expiry, and fresh `auth_time`/ACR) on writes. The Ops BFF holds both tokens, checks
  OAuth transaction binding, and forwards them only over the explicit Billing binding.
  Billing treats the ID token as assurance evidence alongside the access token, not
  standalone authorization. Ordinary caller headers supply neither role nor actor.
- **Public Subscribe** owns the claim page and keeps SSO continuity. The share URL
  carries a receipt handle in the path and the proof in the fragment. The claim shell
  moves the fragment once to a same-origin POST, strips it from browser history, and
  holds the pending intent server-side behind a short-lived HttpOnly browser handoff.
  The existing 30-minute sign-in/registration window can be used for that handoff;
  the original link can restart it until the offer deadline. OAuth state refers to
  the handoff and carries no proof in redirect URLs. Preview and link scanners never
  apply a grant. The user sees the current account and confirms with an authenticated
  CSRF-protected POST. Billing obtains the account from the verified Subscribe token;
  the request cannot choose the account that claims. Wrong-account and active-plan
  conflicts leave a pending offer usable; a second visit by its successful claimant
  shows the original receipt.

## Billing write path

Use an additive `activation_offers` table tied to `activation_codes` by a unique
`code_hash`. A row holds the operation/receipt ID, operator identity, channel, optional
target account, reason, canonical request hash, and withdrawal metadata. Link rows
also hold a proof digest and key revision. A direct row requires an account and is
created together with its redemption. Receipt state derives from the redemption,
withdrawal and code expiry, avoiding independent status copies. Index history by
creation/receipt ID and target account. Read the committed result from the write
transaction or a primary-consistent read; UI success never depends on a replica
being caught up.

All three paths write the existing `activation_redemptions` record and use its
subscription trigger. Direct and link operations use unexported internal activation
records. The legacy `domain::hash` returns bare base64url SHA-256. Use a reserved
storage-key namespace containing a separator outside that alphabet (for example,
`ops:v1:<digest>`) for internal `code_hash` values. Keep the public share proof and
its digest in the offer, separate from the internal key. Even a prior runtime can
only look up bare hashes via `/v1/activations`; hashing either a public claim proof
or a serialized internal key does not yield an Ops key. This segregation does not
require a join or any extra round trip on the legacy endpoint.
Give new redemption keys their own namespace too (`ops:v1:<digest>`), using the
stable offer ID rather than the browser's raw `Idempotency-Key`. Otherwise legacy
replay, keyed by `(account_id, idempotency_key_hash)`, could see an Ops receipt for
the same account. The separate actor-scoped Ops operation key still governs creation
replay and request fingerprint equality.
Keep `activation_source: activation_code` truthful for v1 by using these real internal
one-use activation records. The existing [OpenAPI](../openapi/billing.yaml) permits only
that enum value. Expose delivery provenance in the Ops receipt, where `direct` and
`link` are first-class. Existing clients, consumed receipts, mailed codes, and
subscription IDs remain unchanged.

Billing captures the active catalog plan once at issuance. With [D1 transaction
batches](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch), direct
issuance and redemption commit together or roll back together. The guarded write
rechecks the expected subscription state, matching plan, ownership and expiry where
they apply. Claim and withdrawal compete on the same row: claim requires no withdrawal
and a valid deadline; withdrawal requires no redemption and a valid deadline. A
uniqueness conflict returns the durable receipt for the winning request. Store the
canonical request fingerprint with the actor-scoped operation ID: equal retry returns
the original status/result; a changed payload yields `409`. A same-account claim can
recover its original receipt by offer ID even after the initial response is lost.
This follows the production [Stripe idempotency](https://docs.stripe.com/api/idempotent_requests)
pattern and Helland's [durable identity for repeated operations](https://doi.org/10.1145/3012426.3025012).

Derive the share proof on demand using a dedicated, versioned Billing-side HMAC key
over the immutable offer ID in a claim-specific domain. Persist a digest, not a
plaintext bearer secret. An authorized operator can recover the same live link on
retry or from history; the key revision remains usable for a pending link's lifetime.
Production and staging use independent derivation keys. Disable capture of fragments,
authorization material, claim bodies and copied links; preserve diagnostic signal via
receipt ID, result, actor ID in the access-controlled audit record, and correlation ID.

### Proposed routes

| Surface | Routes |
| --- | --- |
| Ops through its dedicated BFF | `GET /api/ops/accounts/{account_id}`; `POST /api/ops/grants/preview`; `POST /api/ops/grants`; `GET /api/ops/grants` and `/{id}`; `POST /api/ops/grants/{id}/share-link` and `/{id}/withdraw` |
| Recipient through Subscribe | `GET /claim/{id}` shell; `POST /api/claims/{id}/prepare`; authenticated `GET /api/claims/{id}` preview and `POST /api/claims/{id}/confirm` |
| Billing | Separate operator and claim routes under `/v1`; exact audience by route. Keep `/v1/me`, `/v1/activations`, and legacy issuance/resume behavior. |

Preview is informative. The creation request uses the previewed account/product
period version and a browser-generated operation ID, retained across retries and
reauthentication; Billing remains authoritative in the write transaction. History
and exact receipt lookup are separately useful if the browser's draft is lost.

### Compatibility contract

| Existing surface | Contract retained |
| --- | --- |
| Billing `GET /v1/me`, Subscribe `GET /api/billing` | Identical account envelope, subscription fields, stable IDs, `active`/`expired`, and `activation_code`. Direct and claimed grants appear as ordinary committed entitlements; pending links never appear. The identity mapping, issuer, and accepted consumer audiences stay unchanged. |
| Billing `POST /v1/activations`, Subscribe `POST /api/activate` | Same JSON, header, error codes, expiry, original plan snapshot, and one-use semantics. Same account/code/key still returns the stored original subscription snapshot plus `replayed:true`, even after subsequent renewal by either channel. Keep an existing-code entry on the user screen. |
| Billing `POST /v1/admin/activation-codes`, CLI `--resume` | Same administrator secret, UUID, request and receipt, recovery behavior and configured mail recipient. In particular `sent` remains provider acceptance, not `granted`. New actor permissions and new receipt fields are separate; an existing resume keeps its original key/environment semantics. |
| Billing `GET /v1/plans`, `PUT /v1/me/profile`; Subscribe catalog/profile/login/logout; product and amail routes | Preserve paths and current behavior. No Ops issuer or audience is added to the existing consumer allowlist. Agents can read new entitlements using the unchanged `/billing/return` and `/v1/me` path; amail keeps separate payer/budget consent. |

Compatibility acceptance exercises both orders against the same account/product:
legacy redemption then direct renewal, and direct grant then legacy renewal. A
pre-release-issued unexpired code and its stored retry receipt must survive deployment;
check that the old receipt remains the old snapshot while `/v1/me` shows the updated
end date and the same active period anchor. Also reuse the same literal idempotency
key across an Ops and a legacy action, and confirm their receipts stay independent.
The legacy code path keeps its existing query shape and lookup indexes.

Design probe (2026-12-11): ran the checked-in migration and repository redemption
queries in SQLite, introducing synthetic prefixed internal keys as test rows. Both
operation orders produced one subscription with the original ID and active-period
start, cumulative duration, independent keys, and immutable earlier receipt JSON.
Hashing a claim proof or an internal key with the legacy function could not select
the internal row. The 22 existing Billing SQL tests and five existing CLI contract
tests also passed. This establishes storage compatibility of the sketch, before
the new Worker routes, migration, and end-to-end rollout exist.

## Product readback and corrections

Withdrawal means stopping a pending claim, not unwinding applied subscription time.
For a completed grant, history surfaces the exact record for support and preserves
the earned/spent state. Even shortening the Billing row cannot recall Agents' valid
cached snapshots or undo spent/reserved credit. Amail binds its own accepted budget
and validity to an explicit human receipt. A completed-grant correction would need
a trusted product invalidation and audited compensation contract; no such current
contract exists. See [Agents Billing](https://github.com/kleedaisuki/moesegfault-agents/blob/da27f02/docs/billing.md) and
[amail approval](amail-hosted-authorization.md). The [Sagas paper](https://www.cs.princeton.edu/techreports/1987/070.pdf)
provides the right mental model: compensating work is a new transaction, not removal
of already observed effects.

Grant success links the user to the existing product entry point where available.
Agents uses the existing exact `/billing/return` flow to refresh Billing in the
authenticated product dashboard; SDK-only readers retain their current snapshot
contract. Amail receives eligibility for the paid plan; consent to bind a payer or
approve a usage budget stays on its existing separate screen. Do not market grant
application as payment, automatic renewal, or an immediate global cache update.

## Release and acceptance

Apply the additive Billing migration first, then pair the Ops client/origin/roster and
deploy the new routes in staging. Exercise the journeys on real staged Identity,
D1, Subscribe, and an owned Agents account before immutable production promotion:

1. A passkey-authenticated operator directly grants a known account, with receipt and
   exact date; renewal preserves the period anchor and leaves existing allocation intact.
2. A new customer follows a copied link through registration, confirms the correct
   account, and lands in the product. A scanner/open/preview alone leaves it pending.
3. Operator withdrawal wins a staged claim race in one run and claim wins another;
   each yields one authoritative state and shows the right UI actions.
4. Lost response, same-action replay and two stale previews result in no duplicate
   grant; an active plan conflict keeps a link claimable after the conflict ends.
5. Wrong account, wrong environment, ordinary user token, removed operator and a claim
   proof passed to the legacy redemption API cannot apply a grant.
6. Previously issued CLI codes still redeem; same-environment Agents reads the new
   entitlement on return, and amail's user consent and budgets remain unchanged.

After the desk is accepted, move daily issuers to it. Keep the existing issuance/resume
endpoint and matching key for an explicit CLI deprecation transition rather than
deleting a working recovery path. The default operational rollback disables new Ops
issuance at Billing while keeping claim, receipt lookup and withdrawal paths serving
existing links, and retaining the forward schema. An old build that lacks claim
routes is not a transparent binary rollback once live links have been shared; those
links need a compatible serving version until they are claimed, expire, or are
explicitly withdrawn. Legacy redeemers keep their existing public contract.
