# PONTE Stage A — Manual Render Deployment Runbook

> **Status:** operational preparation only. This document does not create a
> Render service, PostgreSQL database, domain, OAuth App, KMS key, wallet, or
> blockchain transaction. Follow it only after an operator approves a real
> deployment.

Stage A is a public PONTE web application with PostgreSQL and GitHub OAuth. It
is **not** a real payment, KMS-backed evidence, registry, or blockchain
anchoring deployment.

## 1. Scope and runtime

The committed runtime pin is [`.node-version`](../.node-version): **Node
24.22.1**. `package.json` and `package-lock.json` require `>=24.22.1 <25`.
That exact release was clean-installed and validated with the application in
this repository before the pin was added.

Render's current native-runtime selection must still show an available Node
24.22.1-compatible runtime when an operator creates the service. Do not assume
that a newer major is compatible just because it is installed by a host.

### Deliberate runtime updates

A runtime update is a code-change review, not a dashboard-only switch:

1. Review the upstream Node security release and Render's currently available
   Node runtimes.
2. Update `.node-version`, the root `engines.node` range, and the root package
   metadata in `package-lock.json` together.
3. Run a clean install and the full validation suite with the exact candidate
   runtime.
4. Review production dependency compatibility and deployment memory results.
5. Commit the pin and validation evidence before changing the Render service.

## 2. Minimum plan and capacity decision

Create both resources in **Frankfurt** so web-to-database traffic uses Render's
private same-region network.

| Resource    | Minimum realistic Stage A plan                | Current planning cost |
| ----------- | --------------------------------------------- | --------------------: |
| Web service | `1c-2g` paid web service, one instance        |             $25/month |
| PostgreSQL  | smallest paid managed PostgreSQL plan, 256 MB |              $6/month |

### Why the 512 MB entry plan is not the recommendation

**Render runs builds on separate compute from deployed service instances**
(verified against Render's official build-pipeline documentation). The Hobby
**Starter pipeline tier** provides **2 CPU / 8 GB RAM** and **500 pipeline
minutes per month**; a Free web service instance is separately limited to
**0.1 CPU / 512 MB RAM**. Build and runtime resource limits are therefore
independent: a build's memory use is bounded by the pipeline tier, **not** by
the service instance's RAM, so a build's RSS cannot be compared against the
512 MB instance limit to judge build reliability. The local figures below are
historical local evidence of build resource usage on the validation host —
**not** a prediction of Render build behaviour, and **not** a hosted
performance claim.

- **Historical local measurement:** two clean Node 24.22.1 production builds
  of this repository peaked at **754,404 KiB and 760,956 KiB** child RSS
  (about 737–743 MiB) on the validation host, with no cgroup limit. This
  describes the local build only; it does not indicate whether the 2 CPU /
  8 GB Starter pipeline would succeed or fail.
- **Historical local measurement:** rebuilding an already-populated `.next`
  directory used about 531 MiB on the same host.
- **Historical local measurement, and the actual remaining runtime risk:** a
  local production `next-server` used about **118 MiB** RSS after both health
  probes were requested. That is a single idle process, **not a traffic or
  load benchmark**, so it does not prove runtime headroom on a 0.1 CPU /
  512 MB instance. The real capacity question for a 512 MB-class runtime is
  the running server's memory and CPU use under real traffic, which **remains
  unverified** on hosted Render.
- **Estimate, not measurement:** a 512 MB-RAM / 0.1 CPU runtime could
  plausibly serve a lightly used deployment, but that has not been verified on
  Render.
- **Not measured:** the 256 MB PostgreSQL plan's behaviour under this schema's
  migrations, `pg` pool of five connections, and realistic concurrent traffic.

The minimum realistic starting budget is therefore **about $31/month before
taxes, transfer, storage, backups/retention changes, domain registration, or
later workers**. The formerly estimated $13/month stack remains a theoretical
entry-plan price, not this application's safe capacity recommendation. Recheck
the Render pricing page and plan names immediately before purchase; provider
pricing and plan entitlements change.

The memory figures are observations from this repository, not a claim of a
Render-capped build or a production traffic benchmark. The 512 MB entry plan is
not recommended on **runtime** grounds — 0.1 CPU and 512 MB RAM with
unverified hosted performance under load — not on build grounds. Do **not**
reduce application security checks to fit an entry plan. Increase the web plan
if Render reports sustained memory pressure, health-check timeouts, slow
starts, or the service gains a worker, additional instances, or production
KMS/chain dependencies.

Relevant Render documentation: [pricing](https://render.com/pricing),
[build pipeline](https://render.com/docs/build-pipeline),
[compute plans](https://render.com/docs/compute-plans),
[health checks](https://render.com/docs/health-checks), and
[managed PostgreSQL](https://render.com/docs/postgresql-creating-connecting).

## 3. Create the database first

1. Sign in to the approved Render workspace with MFA enabled.
2. Select **New → PostgreSQL**.
3. Choose **Frankfurt** and a paid plan. Do not select a free database for a
   persistent judge/demo deployment.
4. Wait for the database to become available.
5. Retain its **Internal Database URL** only for the web service's
   server-side `DATABASE_URL` secret. Do not put it in the repository, a
   browser bundle, issue, screenshot, or public documentation.
6. Keep database access limited to the approved operators. Record the backup,
   point-in-time recovery, and restore procedure supplied by the selected plan.

### 3a. Two connections, two roles (Neon)

On the Neon path this deployment uses two distinct database roles, one per
connection class. The roles are created by the role-provisioning operations
described in §20, not by the provider console:

| Connection | Role | Endpoint | Consumer |
| --- | --- | --- | --- |
| Administrative | `neondb_owner` (Neon's default superuser) | Neon **direct** (`-pooler` suffix absent) | The database workflow only (`PONTE_DATABASE_URL_DIRECT`) |
| Application runtime | `ponte_app_login` | Neon **pooled** (`-pooler` suffix present) | The Render web service (`DATABASE_URL`) |

Both URLs require `sslmode=verify-full`. The administrative connection runs
`CREATE ROLE`, migrations and object privilege grants; the application
connection carries only the exact privileges Phase 2 grants (see
`src/server/database-provisioning.ts`).

**Never use `neondb_owner` as the Render application login.** The runtime pool
would then hold a superuser connection, and any application defect would
bypass the privilege boundary the provisioning phases establish. The
application connects exclusively as `ponte_app_login`.

## 4. Create the Render web service

1. Select **New → Web Service** and connect the approved repository and branch.
2. Select **Frankfurt**, the native Node runtime, one paid `1c-2g` instance,
   and the repository root as the working directory. Do not select the 512 MB
   entry plan on build grounds — Render runs builds on separate pipeline
   compute (§2) — and note the runtime itself is limited to 0.1 CPU / 512 MB
   RAM with unverified hosted performance under load.
3. Confirm Node **24.22.1** is selected from `.node-version`. If Render needs
   an explicit dashboard/runtime setting, set its Node version to the same
   exact value.
4. Configure these commands exactly:

   ```text
   Build Command:      npm ci && npm run build
   Pre-deploy Command: npm run db:migrate
   Start Command:      npm start
   Health Check Path:  /api/health/ready
   ```

   The migration command is forward-only, repeatable, and serializes through a
   PostgreSQL advisory lock. Never substitute `db:seed`, `db:fixtures`, or
   `db:reset` in a production service.

5. Do not add a `render.yaml`/Blueprint in this phase. Keep provisioning manual
   until the account, region, billing, and secret owners are approved.

Render treats a 2xx/3xx HTTP response as healthy. The configured readiness
endpoint returns `200` only after a minimal PostgreSQL query succeeds; it
returns generic `503` when PostgreSQL is unavailable. A failed readiness check
can block a bad deploy or cause Render to restart an unhealthy instance, which
is preferable to routing traffic to an instance that cannot use its required
database.

## 5. Health endpoints

| Path                | Purpose               | Database/provider behavior                                                              | Response                                                        |
| ------------------- | --------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `/api/health/live`  | Process liveness      | Does not query PostgreSQL or any external provider                                      | generic `200` JSON                                              |
| `/api/health/ready` | Application readiness | Executes only `SELECT 1` using the existing PostgreSQL pool; no transaction or mutation | generic `200` JSON when available, generic `503` JSON otherwise |

Both paths run in the Node.js runtime, are dynamic, and send `Cache-Control:
no-store`. They intentionally reveal no connection strings, exception text,
SQL diagnostics, tenant IDs, or provider configuration.

Use `/api/health/ready` for Render's HTTP health-check path. Use the liveness
path only for a separate process-level probe when database readiness is not the
question being tested.

## 6. Production environment variables

Set these in Render's server-side environment/secret settings. Use real values
only in Render; all examples below are placeholders.

| Variable                        |                      Required | Purpose                                                                                                                                                          |
| ------------------------------- | ----------------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                      |                           yes | Production runtime marker. It disables development authentication.                                                                                               |
| `DATABASE_URL`                  |                           yes | Render **internal** PostgreSQL connection URL. Treat it as a secret.                                                                                             |
| `NODE_VERSION`                  | hosting setting when required | Must match the committed tested runtime: `<NODE_24_22_1>`.                                                                                                       |
| `AUTH_SECRET`                   |                           yes | Auth.js server-only encrypted JWT/cookie secret. Generate and retain it in the approved secret manager only.                                                     |
| `AUTH_GITHUB_ID`                |                           yes | Production GitHub OAuth App client ID.                                                                                                                           |
| `AUTH_GITHUB_SECRET`            |                           yes | Production GitHub OAuth App client secret.                                                                                                                       |
| `NEXTAUTH_URL`                  |                           yes | Canonical HTTPS root origin, represented as `<CANONICAL_HTTPS_ORIGIN>`. It cannot include a path, query, fragment, or credentials.                               |
| `PONTE_AUTH_BUSINESS_ID`        |                           yes | Existing private-business UUID created by the bootstrap step below.                                                                                              |
| `PONTE_AUTH_ADMIN_GITHUB_IDS`   |                           yes | Comma-separated, canonical decimal GitHub numeric account IDs for intended first administrators. GitHub usernames and email addresses are not valid substitutes. |
| `AUTH_URL`                      |                      optional | Auth.js alias; if set, it must be exactly equal to `NEXTAUTH_URL`.                                                                                               |
| `NEXTAUTH_SECRET`               |                      optional | Compatibility alias; if set, it must be exactly equal to `AUTH_SECRET`.                                                                                          |
| `PONTE_PUBLIC_DEMO_READ_ONLY`   |                   conditional | Must stay unset or `0` while demo content is provisioned. Set exactly `1` only after §7a completes and the operator approves public viewer access.               |
| `PONTE_PUBLIC_DEMO_BUSINESS_ID` |                   conditional | Required together with the flag above; must be the UUID provisioned in §7a and must differ from `PONTE_AUTH_BUSINESS_ID`.                                        |

Never set any `PONTE_DEV_*`, `PONTE_LOCAL_EVIDENCE_TEST_*`, local token, or
local registry setting in Render production. Never expose any secret through a
`NEXT_PUBLIC_*` variable.

## 7. Migrate, then bootstrap exactly one private business

The initial service deployment runs `npm run db:migrate` before start. After
migrations succeed, open a paid Render Shell for the web service and execute
this one-time command with operator-supplied placeholders:

```bash
npm run db:bootstrap-business -- \
  --confirm-production \
  --business-id "<PRIVATE_BUSINESS_UUID>" \
  --business-name "<PRIVATE_BUSINESS_NAME>"
```

The command is deliberately narrow:

- it requires `NODE_ENV=production`, `--confirm-production`, a non-loopback
  PostgreSQL URL, and no local-development/evidence variables;
- it creates only one `businesses` row in a transaction;
- it is idempotent only for the same UUID and normalized matching name;
- it refuses a conflicting existing UUID without updating it;
- it creates no user, membership, OAuth identity, admin role, invoice, fixture,
  demo record, KMS record, or evidence record;
- its own success/failure output never prints database credentials or database error details. (The operator shell or npm may still echo the supplied non-secret command arguments.)

If the command reports that it was refused or failed, do not paste command
output or database URLs into a ticket. Verify the listed prerequisites and use
an approved operator channel. Never replace it with the local seed command.

## 7a. Provision the synthetic public demo tenant

Stage A can optionally expose a **read-only synthetic demo** to any authenticated
GitHub account. It is a separate tenant with fabricated sample invoices; it is
never the private administrator business and never contains real activity.

Complete this section only after §7 succeeds. The exact order matters:

1. **Migrations complete** (`npm run db:migrate` finished successfully).
2. **Private administrator business bootstrapped** (§7) with exactly the UUID in
   `PONTE_AUTH_BUSINESS_ID`.
3. **Synthetic demo content provisioned** with the command below, while
   `PONTE_PUBLIC_DEMO_READ_ONLY` is still unset or `0`.
4. **Demo records verified.** Either the read-only `--verify` form below, or the
   `demo-verify` operation of the manual workflow when the paid shell is not
   available (Part 2, §20 step 6). Both check the same rows through the same
   function.
5. **`PONTE_PUBLIC_DEMO_READ_ONLY=1`** set in Render.
6. **`PONTE_PUBLIC_DEMO_BUSINESS_ID`** set to the same demo UUID.
7. **Confirm the demo UUID differs from `PONTE_AUTH_BUSINESS_ID`.** The
   application refuses a configuration where they are equal.
8. **Deploy/restart** the web service so the new environment is loaded.
9. **Re-run the read-only verification** (`demo-verify`, or the `--verify` form
   below) against the enabled service configuration. It is designed to work after
   the flag is on.
10. **Test with an unprivileged GitHub account** that has never signed in.
11. **Confirm the viewer can read demo content but cannot mutate it or reach the
    private business.** That first sign-in legitimately creates one membership in
    the demo tenant; a membership count of one per viewer is expected.

### Provision

In a Render Shell for the web service, with operator-supplied placeholders:

```bash
npm run db:bootstrap-public-demo -- \
  --confirm-production \
  --business-id "<DEMO_BUSINESS_UUID>" \
  --business-name "<DEMO_BUSINESS_NAME>"
```

This is a different command from `db:bootstrap-business` and deliberately
shares no code path with the local seed/fixture scripts. It:

- requires `NODE_ENV=production`, `--confirm-production`, a non-loopback
  PostgreSQL URL, and no `PONTE_DEV_*`/`PONTE_LOCAL_EVIDENCE_TEST_*` setting;
- refuses a demo UUID equal to `PONTE_AUTH_BUSINESS_ID`;
- refuses to run while `PONTE_PUBLIC_DEMO_READ_ONLY=1`, so population always
  precedes enablement;
- writes **only** `businesses`, `invoices`, `payments`, `quotes` and
  `settlements` in a single transaction;
- uses fixed UUIDv5 identifiers derived from a repository namespace, so a
  repeat run addresses the same rows and verifies them instead of duplicating;
- refuses (and rolls back) any existing row whose contents differ, and never
  updates, deletes, or resets data;
- creates **no** users, memberships, external identities, admin elevation, KMS
  metadata, evidence records, outbox jobs, or registry data;
- prints only short reason codes, never a connection string, row content, or
  database exception.

Optional read-only verification, safe to run at any time (including after the
demo is enabled):

```bash
npm run db:bootstrap-public-demo -- \
  --confirm-production --verify \
  --business-id "<DEMO_BUSINESS_UUID>" \
  --business-name "<DEMO_BUSINESS_NAME>"
```

On the free path there is no shell, so the equivalent is the `demo-verify`
operation of the manual workflow. It is read-only, needs no confirmation phrase,
refuses a demo UUID equal to `PONTE_AUTH_BUSINESS_ID`, refuses a UUID that
disagrees with a configured `PONTE_PUBLIC_DEMO_BUSINESS_ID`, and also asserts
that no simulated settlement has a transaction hash and that no demo tenant owns
an evidence or outbox record. It reports a membership count only for the demo
UUID it was given.

### What the demo contains

Six fabricated invoices covering the lifecycle the current UI renders
truthfully: `Draft`, `Pending payment`, `Funded`, `Routing` (recorded simulated
route decision), `Settled` (simulated receipt) and `Failed`. References start
with `DEMO-SYN-`; suppliers and descriptions state that they are synthetic;
wallet fields are repeating placeholder patterns. Every quote is the
application's fixed simulation pricing model.

Deliberately **not** created: settlement transaction hashes (the schema
constrains the column to `NULL`), evidence rows, KMS envelopes, outbox jobs,
registry events, and payment events. Those require a genuine external
integration or a real acting user.

### Demo safety properties

- `PONTE_PUBLIC_DEMO_READ_ONLY=1` grants a first-time GitHub sign-in exactly one
  `viewer` membership in the demo tenant — never `admin`/`operator`, and never a
  membership in the private business.
- A viewer can read demo invoices, quotes, payments, settlements and activity.
  Every write (`POST`/`PATCH`) is refused with `403 FORBIDDEN` before any body
  is parsed, and no cross-tenant read returns `200`.
- No anonymous access exists: the demo still requires a valid GitHub session.
- Configuring a GitHub subject in `PONTE_AUTH_ADMIN_GITHUB_IDS` always resolves
  to the private business with `admin`, even when the demo is enabled.

### Ordering hazard: sign-in before the demo exists

An OAuth callback creates an **immutable** external-identity mapping exactly
once. If a person signs in while `PONTE_PUBLIC_DEMO_READ_ONLY` is not `1`, they
receive no membership; a later login does not retroactively grant one, and the
application does not upgrade existing mappings. Such an account will keep
seeing "Workspace access denied" until a separate, reviewed membership
operation is built. This is why the demo flag must be enabled **before**
inviting any unprivileged tester to sign in, and why a controlled test account
that has never signed in should be used for step 9.

## 8. Domain and GitHub OAuth

1. Add and verify the canonical custom domain in Render before production OAuth
   testing. Render supplies TLS after domain verification.
2. Create a **separate production GitHub OAuth App**. Do not reuse local client
   secrets.
3. Set its homepage URL to `<CANONICAL_HTTPS_ORIGIN>`.
4. Set its callback URL exactly to:

   ```text
   https://<canonical-host>/api/auth/callback/github
   ```

5. Place the resulting client ID and client secret only in the Render secret
   fields named above.
6. Confirm `NEXTAUTH_URL` is the same canonical HTTPS root origin.

GitHub OAuth App instructions are available in GitHub's
[official documentation](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app).

## 9. First administrator sign-in

Perform this only after migration and business bootstrap both completed:

1. Verify the first administrator's decimal GitHub account ID is already in
   `PONTE_AUTH_ADMIN_GITHUB_IDS`.
2. Verify `PONTE_AUTH_BUSINESS_ID` equals the business UUID created by the
   bootstrap command.
3. Sign in with that configured GitHub account.
4. The existing Auth.js callback atomically creates that account's immutable
   external-identity record and its initial active `admin` membership.
5. Verify the workspace loads, then verify `/dev-login` is unavailable in the
   production runtime.

Do not invite an unlisted person to sign in first. A first unlisted callback
can create an immutable external identity without an authorized membership;
changing the allowlist later does not upgrade that mapping during another
login. Additional membership management needs a future reviewed workflow.

## 10. What Stage A does and does not provide

After a correctly configured Stage A deployment, the following are usable:

- public marketing pages;
- GitHub OAuth sign-in with strict configured-admin bootstrap;
- fresh PostgreSQL-backed membership checks and tenant-isolated application
  journeys that do not require real evidence preparation;
- clearly labelled simulated Pix/USDG UI and persisted simulation data.

The following remain unavailable or intentionally blocked:

- real Pix payments, PSP integration, wallet signing, token transfers, custody,
  or USDG settlement;
- real GCP KMS composition: the GCP adapter remains dormant until a separately
  reviewed Stage B composition, IAM, credential, key-version, and audit-log
  design is implemented;
- registry submission, Arbitrum Sepolia RPC/signer use, confirmation handling,
  retries, or independent verification: no worker exists yet for the evidence
  outbox;
- evidence-preparing route transitions in production, because the only current
  application composition selects a guarded local synthetic provider that
  refuses production execution;
- a populated public demo remains **optional**: §7a provisions a distinct
  synthetic tenant with fabricated invoices, and
  `PONTE_PUBLIC_DEMO_READ_ONLY=1` enables read-only viewer access once the
  operator has run §7a and verified the result.

No simulated journey should be represented to a judge as a real payment, KMS
operation, or blockchain anchor. The demo UI states on every workspace view that
the records are synthetic, that no Pix payment or wallet exists, and that no
KMS or blockchain operation occurred. The evidence panel for a demo invoice
shows the explicit "No evidence record" empty state — it never shows a persisted
or anchored claim for synthetic data.

## 11. Recovery and operating basics

- Enable MFA for GitHub, Render, and any domain/DNS account.
- Keep the database URL, Auth.js secret, and OAuth secret in access-controlled
  secret storage; rotate through an approved change procedure.
- Review the selected Render Postgres plan's backup/PITR window before launch
  and test a recovery procedure before relying on it.
- Use `/api/health/ready`, service logs, and Render metrics to investigate
  service/database availability without exposing diagnostics publicly.
- Do not add a worker, KMS credential, RPC endpoint, wallet key, or public demo
  flag under this Stage A runbook. Each requires its own review and acceptance
  criteria.

---

# Part 2 — Zero-cost public demo path (Render Free + Neon Free)

> **Status:** Phase 1.3.9 preparation. Nothing in this part has been executed.
> No Render service, Neon project, GitHub OAuth App, secret, or workflow run
> exists yet. All values below are placeholders in angle brackets; never copy a
> real hostname, account id, or secret into this file.
>
> **Budget:** $0. Every step here uses a free plan. If any step asks for a
> payment method, a plan upgrade, or a paid add-on, **stop and report it** — do
> not continue and do not enter card details.

Parts 1 and 2 are alternatives. Part 1 assumes a paid Render web service with a
Render Postgres database. Part 2 is the free-only path: **Render Free web
service + Neon Free PostgreSQL**. They are not combined, and the free path
never uses Render Postgres (its free tier expires 30 days after creation).

## 12. What the free path is, and what it is not

| Concern | Free path behaviour |
| --- | --- |
| Web compute | Render **Free** instance: 0.1 CPU / 512 MB RAM, one instance |
| Build pipeline | **Separate** compute from the service instance: Hobby **Starter** tier, **2 CPU / 8 GB RAM**, **500 pipeline minutes** per month. Builds never run on the 0.1 CPU / 512 MB instance |
| Sleep | Spins down after 15 minutes with no inbound HTTP/WebSocket traffic |
| Wake | Next HTTP request; the browser shows a loading page for roughly a minute |
| Filesystem | Ephemeral; every redeploy, restart, and spin-down discards local files |
| Shell / SSH | **Not available.** No one-off jobs either. |
| Database | Neon **Free** project; scales to zero after 5 idle minutes |
| Database pooling | Neon PgBouncer, transaction mode, through the `-pooler` hostname |
| Migrations | GitHub Actions, manual dispatch, direct (non-pooled) endpoint |
| Custom domain | **Not on a free budget.** Use the assigned `onrender.com` hostname. |
| Uptime | No SLA. Render may restart a free service at any time. |

Render's documentation says free instances should not host production
applications. This path exists to demonstrate PONTE publicly at zero cost. It is
not a claim of production readiness, availability, or durability.

**Deliberately not done in this path:** no periodic external pings to defeat the
sleep timer; no paid worker; no paid custom domain; no paid database; no plan
upgrade; no payment method on file.

## 13. Verified provider limits (as of 2026-11-30, re-verified in Phase 1.3.11)

Every figure below is from the provider's own documentation. Local measurements
are kept separate in §25.

### Render Free (web service)

- **Compute:** 0.1 CPU, 512 MB RAM, single instance. No scaling.
- **Instance hours:** 750 per workspace per calendar month. Spun-down services
  consume none; unused hours do not roll over.
- **Exhaustion:** all free web services in the workspace are **suspended until
  the next calendar month**. With no payment method, that is the end state.
- **Idle sleep:** after 15 minutes without inbound traffic; wake takes about one
  minute.
- **No shell, no SSH, no one-off jobs.** This is why migrations run in GitHub
  Actions.
- **Build pipeline:** Starter tier, 2 CPU / 8 GB RAM, **500 pipeline minutes**
  per month. Pipeline tasks run on **completely separate compute** from the
  service instance, so build resource limits are independent of the 0.1 CPU /
  512 MB runtime limits
  ([Render build pipeline docs](https://render.com/docs/build-pipeline)).
  Exhaustion disables new builds for the month; services keep serving with
  their existing build artifacts.
- **Outbound bandwidth:** exhaustion suspends all free services for the month.
- **Service-initiated traffic threshold:** Render may suspend a free service
  that starts an uncommonly high volume of outbound traffic. Its own examples
  include *"Accessing an external database"*. Restoration requires moving to a
  **paid** plan.
  - This is the single largest structural risk of this architecture and is
    stated plainly in §21. The design keeps request volume and query count low,
    but no configuration can remove the risk while the database is external.
- **Reserved ports** `18012`, `18013`, `19099` cannot be bound. Outbound SMTP
  ports `25`, `465`, `587` are blocked.
- **`robots.txt`** while asleep returns `Disallow: /` and does not wake the
  service.
- **Free Postgres is not used** (1 per workspace, 1 GB, expires after 30 days).

### Neon Free (project)

- **Compute:** 100 CU-hours per project per month. The minimum 0.25 CU size at
  full utilisation is about **400 compute-hours** — more than a month of
  continuous running, and scale-to-zero reduces it further.
- **Scale to zero:** after 5 minutes idle, and it **cannot be disabled** on Free.
- **Storage:** 1 GB per project, 20 GB per account.
- **Public network transfer:** 5 GB per project included.
- **Autoscaling:** up to 2 CU (8 GB RAM). At 0.25 CU the compute allows 112
  server connections, 105 of them usable by the application.
- **Pooling:** PgBouncer, `pool_mode=transaction`, fixed and not user
  configurable. Pooled hostname = the endpoint id plus `-pooler`.
- **No spending notifications and no SLA** on Free. Exhausting a quota does not
  silently bill: usage simply stops until the next month.

### GitHub Actions

- Standard GitHub-hosted runners in **public** repositories are free, with no
  minute quota. `timmyspurs12/ponte` is public, so the manual database workflow
  costs nothing.
- `workflow_dispatch` **requires the workflow file to exist on the default
  branch** before the "Run workflow" button appears. The default branch here is
  `main`. See §16 for the exact consequence.

## 14. Architecture: two URLs, two secrets

```
Render Free (Next.js)  --TLS, pooled-->  Neon PgBouncer  -->  Neon Postgres
        ^   role: ponte_app_login                       ^
        |                                                |
  DATABASE_URL (pooled)              GitHub Actions only:
                                    PONTE_DATABASE_URL_DIRECT (direct)
                                    role: neondb_owner
```

| Variable | Where it lives | Endpoint | Role | Who may read it |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` | Render environment (secret) | Neon **pooled** (`-pooler`) | `ponte_app_login` | The web service process |
| `PONTE_DATABASE_URL_DIRECT` | GitHub Actions **secret** | Neon **direct** | `neondb_owner` | The database workflow only |

The roles are created by the provisioning operations (§20), not typed into the
console: Phase 1 creates the SQL-managed group roles (`ponte_owner` NOLOGIN,
`ponte_app`, `ponte_routing_lock`, `ponte_dek_rewrap`) and applies hardened
attributes and memberships; the three provider-managed login identities
(`ponte_app_login`, `ponte_migrator`, `ponte_rewrap_operator`) must **already
exist** before Phase 1 runs — Phase 1 verifies them read-only and fails closed
if any are missing. Phase 2 applies the application's exact object privileges
after migrations. `neondb_owner` remains Neon's own superuser and is used
**only** for administrative connections from the workflow.

Rules the code now enforces, not merely documents:

- The runtime refuses a non-pooled host, a loopback or `.internal`/`.local`
  host, any SSL query parameter other than `sslmode=verify-full`, and any URL
  that tries to set `statement_timeout`, `lock_timeout`,
  `idle_in_transaction_session_timeout`, or `options`. See
  `src/server/database-config.ts`.
- The administrative path refuses a `-pooler` host, so DDL cannot accidentally
  run through PgBouncer. See `src/server/admin-database.ts`.
- Both paths pass an explicit `ssl: { rejectUnauthorized: true }`. This matters
  because `pg`'s `ssl: true` requests TLS **without** verifying the chain, and
  because `pg` parses the connection string *over* any options object, so a
  `?sslmode=require` in the URL would otherwise silently weaken the transport.
- **Neither URL is ever prefixed `NEXT_PUBLIC_`**, printed by the application,
  or included in a workflow log.

### Why the pooled endpoint is mandatory at runtime

Neon gives a 0.25 CU compute 112 server connections. A direct-connecting app
pool can exhaust that during a burst or after a restart overlap. The pooler
absorbs client churn, and the application pool is capped at **5** connections.

### Why migrations use the direct endpoint

Neon documents schema migrations and admin tasks as direct-connection use cases.
A migration keeps one session open across many statements, which transaction
pooling does not preserve.

### PgBouncer incompatibilities, checked against this code

| Session feature | Supported by PgBouncer transaction mode? | PONTE usage |
| --- | --- | --- |
| `pg_advisory_xact_lock` (transaction-scoped) | Yes | Used for migrations and idempotency |
| `pg_advisory_lock` / `pg_advisory_unlock` (session) | **No** | Not used anywhere |
| `BEGIN` / `COMMIT` / `ROLLBACK` | Yes | Every write path |
| `SET` / `RESET` session variables | **No** | Not used in application code |
| `LISTEN` / `NOTIFY` | **No** | Not used |
| SQL `PREPARE` / `DEALLOCATE` | **No** | Not used (driver-side only) |
| `WITH HOLD` cursors | **No** | Not used |
| Temporary tables with `ON COMMIT PRESERVE/DELETE ROWS` | **No** | Not used |

The pool sends `statement_timeout` and `idle_in_transaction_session_timeout` in
the startup packet. Neon documents `statement_timeout` as one of the few
settings that **carry over** between clients, so the URL is forbidden from
setting it a second time; the app owns its value.

## 15. Step 1 — Create the Neon Free project

1. Create a Neon account with the **Free** plan. Do not add a payment method.
2. Create **one** project:
   - **Region:** AWS Europe (Frankfurt) — `aws-eu-central-1`. Neon supports
     Frankfurt; if it is unavailable in the console, choose the closest offered
     region and record the choice. The region cannot be changed later.
   - **Postgres version:** the default offered version.
3. From **Connect**, copy **both** connection strings and keep them only in a
   password manager:
   - **Pooled** (`Connection pooling` toggle **on**) — hostname ends in
     `-pooler.<region>.aws.neon.tech`. This becomes the Render `DATABASE_URL`.
   - **Direct** (toggle **off**) — this becomes the GitHub secret.
4. Append or verify `?sslmode=verify-full` on both strings.
   - If the console gives you `sslmode=require`, change only that parameter to
     `verify-full`. The runtime refuses `require` on purpose: current
     `pg-connection-string` treats it as an alias for `verify-full`, but warns
     that this changes in v3.
   - `?channel_binding=require` is accepted and may be kept.
5. Confirm the endpoint ids differ only by the `-pooler` suffix:
   - Pooled: `<endpoint-id>-pooler.<region>.aws.neon.tech`
   - Direct: `<endpoint-id>.<region>.aws.neon.tech`

Do not create a second project, branch, or database for this deployment. The
free allowance is per project and one project is sufficient.

## 16. Step 2 — Confirm the workflow is on `main` and dispatchable

GitHub only offers the **Run workflow** button once the workflow file exists on
the repository's **default branch**, which is `main`. That precondition is now
satisfied: `.github/workflows/manual-database-operations.yml` is committed to
`main`, so **Actions → Manual database operations → Run workflow** is
available. (This was the Phase 1.3.9 triggerability blocker; it is resolved.)

Before the first dispatch, a reviewer should still confirm the workflow and the
modules it calls match the intended policy:

1. Review `.github/workflows/manual-database-operations.yml` and the modules it
   calls (`scripts/manual-database-operations.ts`,
   `scripts/validate-database-operation.ts`,
   `scripts/database-operation-runner.ts`, `scripts/migrate.ts`,
   `src/server/database-provisioning.ts`).
2. Confirm the dispatch guards below are in place; they run before any database
   secret is used.

Every dispatch is then still gated by the enforced guards: the
`PONTE_DB_OPERATORS` allow-list (a dispatch from an account outside the list is
refused in the first workflow step and again inside the CLI), the
`refs/heads/main` check, the closed operation list, and the confirmation
phrases for the mutating operations. Until the §17 variables and secrets are
configured, dispatches are refused with a reason code — that is configuration,
not a code blocker.

## 17. Step 3 — Configure repository variables and secrets

In **Settings → Secrets and variables → Actions**:

**Variables** (not secrets; they are configuration, not credentials):

| Name | Example placeholder | Purpose |
| --- | --- | --- |
| `PONTE_DB_OPERATORS` | `octocat,release-manager` | Comma-separated GitHub logins allowed to dispatch |
| `PONTE_AUTH_BUSINESS_ID` | `<private-business-uuid>` (**may start unset**) | The private administrator tenant. `business-bootstrap` must name exactly this UUID once it is set. |
| `PONTE_PUBLIC_DEMO_BUSINESS_ID` | `<demo-business-uuid>` | The synthetic demo tenant. Both demo operations must name exactly this UUID when it is set. Optional before the demo exists. |
| `PONTE_PUBLIC_DEMO_READ_ONLY` | `0` (leave unset until §21) | **A mirror, not a source of truth.** GitHub cannot read Render's environment. Set it to the same value the service runs with, and change it at the same time you change the service; a drift is refused with `DEMO_CONFIG_MISMATCH`/`DEMO_ALREADY_ENABLED` rather than silently ignored. |
| `PONTE_DATABASE_POOLING` | `neon-pooler` (default) or `aiven-direct` | Provider/pooling selector. Omit for the existing Neon pooled path. Set to `aiven-direct` for the Aiven direct PostgreSQL Service connection (see §28). |
| `PONTE_TEST_DATABASE` | `0` (omit in production) | Declares the CI environment as a recognised test database. Set to `1` only inside GitHub Actions. Required for the CI raw-connection exception. |

**Secrets:**

| Name | Value |
| --- | --- |
| `PONTE_DATABASE_URL` | The deployed runtime connection URL (Neon pooled or Aiven direct). Mapped to `DATABASE_URL` in the workflow operating step. Used for endpoint validation and production preflight only — **never** used as the administrative credential. |
| `PONTE_DATABASE_URL_DIRECT` | The direct (Neon direct or Aiven direct) administrative connection string. Mapped to `PONTE_ADMIN_DATABASE_URL` in the workflow operating step. |
| `AIVEN_CA_CERT` | **(Aiven direct only)** The Aiven project CA PEM file contents. Written to a runner-local temp file before each administrative operation. Not required in neon-pooler mode. |

`PONTE_DB_OPERATORS` is the authorization boundary. A login not on the list
fails the first workflow step, and the same check runs again inside the CLI.
Keep it to the smallest set of people who may change production data.

### 17a. Unset variables arrive as empty strings

GitHub Actions cannot express "this repository variable does not exist". When a
workflow maps one with `${{ vars.NAME }}` and the variable has never been
created, the expression resolves to **the empty string**, so the step receives
`NAME=""` — not a missing variable. The application therefore treats `""`
exactly like an absent value, and only that:

| Value the step receives | Meaning | Treated as |
| --- | --- | --- |
| absent (`undefined`) | never configured | unset |
| `""` | unset repository variable | unset |
| `"0"` / `"1"` (demo flag only) | explicitly disabled / enabled | disabled / enabled |
| `"   "`, `"\t"` | a typo, not an omission | **refused** |
| any other non-empty text | malformed configuration | **refused** |

The distinction matters in both directions. Treating every blank-looking value
as "unset" would let a stray space silently switch off a check the operator
believes is active. Treating `""` as "configured but wrong" — the behaviour
before Phase 1.3.9.2 — makes the first documented dispatch fail for a reason the
operator never typed. `scripts/optional-environment.ts` holds the rule once;
the workflow guard, the demo preflight and both CLI entry points all use it.

| State | `PONTE_AUTH_BUSINESS_ID` | `PONTE_PUBLIC_DEMO_BUSINESS_ID` | `PONTE_PUBLIC_DEMO_READ_ONLY` |
| --- | --- | --- | --- |
| Before the first bootstrap | unset or `""` → allowed, prints a note | unset or `""` → no demo tenant configured yet | unset, `""` or `0` → disabled |
| Configured | must be a UUID; `business-bootstrap` must use exactly it | must be a UUID; both demo operations must use exactly it | `1` blocks `demo-bootstrap`, allows `demo-verify` |
| Wrong | `ADMIN_BUSINESS_INVALID` (malformed) or `BUSINESS_ID_DOES_NOT_MATCH_ADMIN` | `DEMO_BUSINESS_ID_MISMATCH` | `DEMO_CONFIG_MISMATCH` |

**Set before demo provisioning:** `PONTE_AUTH_BUSINESS_ID` (the demo's UUID must
be provably different from it, so the demo preflight refuses without it) and,
once chosen, `PONTE_PUBLIC_DEMO_BUSINESS_ID`. Leave `PONTE_PUBLIC_DEMO_READ_ONLY`
unset or `0` until §21; never set it inside the workflow.

`PONTE_AUTH_BUSINESS_ID` is a *requirement*, not a hint: `business-bootstrap`
refuses any UUID that differs from it, so the tenant the service authenticates
against is always the tenant that exists. The first bootstrap may run before the
variable is set — the operation then prints a note telling you to set it to the
UUID you just created.

The two demo variables describe a flag that lives on the host. Nothing in this
repository reads Render's environment, and nothing here writes it. Keep the
mirror equal to the service configuration; §21 changes both together, by hand.

## 18. Step 4 — Create the Render Free web service

1. Sign up at Render with the **Hobby** workspace. Do not add a payment method.
2. **New → Web Service**, connect the GitHub repository.
3. Settings:

| Field | Value |
| --- | --- |
| Name | `<service-name>` (becomes `<service-name>.onrender.com`) |
| Region | **Frankfurt** (same region as the Neon project) |
| Branch | `main` |
| Runtime | Node |
| Build command | `npm ci && npm run build` |
| Start command | `npm run start` |
| Instance type | **Free** |
| Health check path | `/api/health/ready` |
| Auto-deploy | **On commit** (default), or After CI checks pass |

4. **Leave the pre-deploy command empty.** Render runs a pre-deploy command on
   *every* deploy; using it for migrations would mean an ordinary deploy mutates
   the database. Migrations happen only through the manual workflow.
5. Node version: Render's default Node for services created on or after
   2026-10-21 is `24.22.1`, which matches `.node-version` and
   `package.json#engines`. Set the `NODE_VERSION` environment variable to
   `24.22.1` as well, so a future default change cannot silently move the
   runtime.
6. `next start` reads `PORT`, which Render sets, and the start script already
   binds `0.0.0.0`, which Render requires.

## 19. Step 5 — Runtime environment variables

Set these in **Render → Environment**. Mark every secret as a secret.

| Variable | Value |
| --- | --- |
| `NODE_VERSION` | `24.22.1` |
| `NEXT_TELEMETRY_DISABLED` | `1` |
| `DATABASE_URL` | Neon **pooled** URL, `sslmode=verify-full` (or Aiven direct Service URI with `PONTE_DATABASE_POOLING=aiven-direct`) |
| `PONTE_DATABASE_POOLING` | **omit** (defaults to `neon-pooler`) or `aiven-direct` |
| `PONTE_DATABASE_CA_CERT_PATH` | **omit** on Neon; on Aiven, `/etc/secrets/aiven-ca.pem` |
| `AUTH_SECRET` | 32+ character random secret |
| `NEXTAUTH_URL` | `https://<service-name>.onrender.com` |
| `AUTH_GITHUB_ID` | GitHub OAuth App client id |
| `AUTH_GITHUB_SECRET` | GitHub OAuth App client secret |
| `PONTE_AUTH_BUSINESS_ID` | `<private-business-uuid>` (same as the repo variable) |
| `PONTE_AUTH_ADMIN_GITHUB_IDS` | Comma-separated numeric GitHub **user ids** |
| `PONTE_PUBLIC_DEMO_READ_ONLY` | **omit** until §21 |
| `PONTE_PUBLIC_DEMO_BUSINESS_ID` | **omit** until §21 |

Notes:

- `NEXTAUTH_URL` must be the exact HTTPS origin with no path, query, or
  trailing slash. `AUTH_URL`, if set at all, must be identical.
- `PONTE_AUTH_ADMIN_GITHUB_IDS` takes **numeric account ids**, not logins.
- The runtime fails closed: a malformed production configuration behaves as
  "authentication unavailable" rather than falling back to a development mode.
- If `DATABASE_URL` violates the transport policy, the service starts, and
  `/api/health/ready` returns `503` with no diagnostic detail. The reason code
  appears once in the service log at pool creation.

### 19a. Why the workflow pins its actions

Both external actions in `.github/workflows/manual-database-operations.yml` are
referenced by full 40-character commit SHA, with the release named in a comment:

| Action | Pinned commit | Release |
| --- | --- | --- |
| `actions/checkout` | `fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09` | v5.1.0 |
| `actions/setup-node` | `a0853c24544627f65ddf259abe73b1d18a591444` | v5.0.0 |

A tag such as `@v5` is a mutable pointer: it can be moved to different code
after review, and the workflow would execute the new code without a diff. A
commit SHA cannot be moved. Each SHA was resolved from the official repository
(`actions/checkout`, `actions/setup-node`) and confirmed to be the commit the
intended release tag points at; the same two commits are already pinned by this
repository's `stylus-testnet-artifact.yml`, which is an independent check
against a transcription error.

To move to a newer release, resolve its SHA the same way, change both the SHA
and the comment, and re-review — do not substitute a tag for convenience.

No workflow-dependency lockfile is used. GitHub does not provide one for
`uses:` references, and the repository has no `dependabot.yml`; adding a bot to
manage two pins would be more machinery than the problem needs. `package-lock.json`
already covers the Node dependencies and is unchanged by this phase.

## 20. Step 6 — Seed order: verify, provision roles, migrate, provision roles, verify, private business, demo, demo-verify

Run these in order from **Actions → Manual database operations → Run workflow**
after §17 is complete. Concurrency is locked per repository, so a second run
waits for the first instead of interleaving.

| # | Operation | `business_id` | `business_name` | `confirmation` |
| --- | --- | --- | --- | --- |
| 1 | `verify` | *(empty)* | *(empty)* | *(empty)* |
| 2 | `provision-roles-phase-1` | *(empty)* | *(empty)* | `APPLY provision-roles-phase-1` |
| 3 | `migrate` | *(empty)* | *(empty)* | `APPLY migrate` |
| 4 | `provision-roles-phase-2` | *(empty)* | *(empty)* | `APPLY provision-roles-phase-2` |
| 5 | `verify` | *(empty)* | *(empty)* | *(empty)* |
| 6 | `business-bootstrap` | `<private-business-uuid>` | `<private-business-name>` | `APPLY business-bootstrap` |
| 7 | `demo-bootstrap` | `<demo-business-uuid>` | `<demo-business-name>` | `APPLY demo-bootstrap` |
| 8 | `demo-verify` | `<demo-business-uuid>` | `<demo-business-name>` | *(empty)* |
| 9 | *(manual, not a workflow run)* enable the public demo — see §21 |

What each run does:

1. **`verify` (before provisioning)** — read-only. On a brand-new Neon project
   the `schema_migrations` table does not exist yet. That is a normal state, not
   a failure: the operation reports "this database has never been migrated",
   says that **all** migrations on disk are pending (naming each one), and writes
   nothing. It does not raise `42P01`. A genuine connection failure still fails.
2. **`provision-roles-phase-1`** — the **only** mutating operation allowed to
   run on a database that has not been migrated yet. It is deliberately placed
   before the migration gate: `scripts/migrate.ts` executes
   `SET LOCAL ROLE ponte_owner`, so the role must exist first on a fresh
   database. Phase 1 creates the SQL-managed group roles (`ponte_owner`
   NOLOGIN, `ponte_app`, `ponte_routing_lock`, `ponte_dek_rewrap`), applies
   hardened attributes and memberships, and verifies — read-only — that the
   three provider-managed logins (`ponte_app_login`, `ponte_migrator`,
   `ponte_rewrap_operator`) already exist with safe attributes. If any
   provider-managed login is missing, Phase 1 **fails closed** before any
   mutation; it does **not** create a SQL login fallback. The provider-managed
   logins are created and managed by the database provider's control plane
   (e.g. Aiven, Neon), which also supplies their authentication credentials.
   It is idempotent — re-running it is a no-op. It takes **no** tenant
   inputs; supplying `business_id`/`business_name` is refused with
   `UNEXPECTED_INPUT`.
3. **`migrate`** — applies every migration on disk (`migrations/001…009`)
   forward, inside one transaction,
   under a transaction-scoped advisory lock, as `ponte_owner`. Re-running is a
   no-op. It never seeds, resets, truncates, or drops.
4. **`provision-roles-phase-2`** — runs **after** the migration gate (it is
   refused while migrations are pending or the schema is missing) and applies
   the exact application privileges: drift revocations, the privilege matrix,
   and `EXECUTE` revocations on the lock functions. Like Phase 1 it is
   idempotent and takes no tenant inputs.
5. **`verify` (after `migrate`)** — read-only. Confirms the schema is current and
   reports that no settlement carries a transaction hash and that no evidence or
   outbox record exists. It deliberately makes **no** membership claim: a real
   viewer's first sign-in legitimately creates one, and `verify` has not been
   told which tenant to look at. Membership is checked by `demo-verify`, against
   the tenant named on that dispatch.
6. **`business-bootstrap`** — creates exactly one business row. It creates **no
   user and no membership**. Administrator access is granted later by the first
   GitHub sign-in from an allow-listed account.
   **`business_id` must equal `PONTE_AUTH_BUSINESS_ID`** when that variable is
   set; a different UUID is refused with `BUSINESS_ID_DOES_NOT_MATCH_ADMIN`,
   because the deployed service would otherwise point at a tenant that was never
   created. If the variable is not set yet, the run is allowed and prints a note
   telling you to set it to the UUID you just created.
7. **`demo-bootstrap`** — inserts the deterministic synthetic demo tenant
   (`6` invoices, `2` quotes, `3` payments, `2` settlements). Re-running verifies
   instead of inserting. A drift in any row raises `CONFLICT` and rolls back.
   Its UUID must differ from `PONTE_AUTH_BUSINESS_ID` (refused:
   `BUSINESS_ID_MATCHES_ADMIN`) and, when `PONTE_PUBLIC_DEMO_BUSINESS_ID` is
   set, it must equal it (refused: `DEMO_BUSINESS_ID_MISMATCH`). It refuses to
   run while `PONTE_PUBLIC_DEMO_READ_ONLY=1`.
8. **`demo-verify`** — read-only, and the step that runs *after* the demo is
   enabled as well as before. It re-reads the same six invoices and their quotes,
   payments and settlements exactly, confirms that no simulated settlement has a
   transaction hash, and confirms that no evidence or outbox record is attached
   to that tenant. It writes nothing, never flips the demo flag, and reports a
   membership count **only** for the tenant named on the dispatch. It takes no
   confirmation phrase; supplying one is refused as unexpected input.

### 20a. Setting the `ponte_app_login` password — **BLOCKED: DO NOT EXECUTE**

> **OWNER DECISION (Phase 1.3.15) — STOP.** This section records a
> **blocker**, not a procedure. The `ponte_app_login` first-password path
> investigated below is **NOT APPROVED** and **NOT TO BE EXECUTED**. It is
> documented here only to record the investigation and the reason for the
> stop. No Stage A credential provisioning proceeds until an acceptable,
> compliant alternative is documented and explicitly approved by the owner.

**Current state (Phase 1).** Phase 1 **no longer creates** `ponte_app_login`.
Phase 1 requires the three provider-managed logins (`ponte_app_login`,
`ponte_migrator`, `ponte_rewrap_operator`) to **already exist** before any
provisioning mutation. It verifies their attributes read-only and **fails
closed** if any are missing — it does not create a SQL login fallback, does
not issue a `PASSWORD` clause, and does not create a replacement login. The
provider-managed logins are created and managed by the database provider's
control plane (e.g. Aiven, Neon), which also supplies their authentication
credentials. PONTE never embeds a password in SQL, a log, a workflow argument,
or a commit.

**Separate unresolved blocker (Neon credential provisioning).** The blocker
described in this section is distinct from the Phase 1 provider-login
requirement above. Phase 1's fail-closed preflight ensures PONTE does not
create a passwordless SQL login — but on Neon, the question of how the
provider's control plane creates `ponte_app_login` with a usable first
password remains open. The Console/CLI/API
password-reset operation does **not** support a role whose password is NULL:

- Neon's first-party SDK states it directly — "The API refuses to reset the
  password of a role that has none" — in
  `neondatabase/neon-pkgs`, `packages/sdk/src/neon/resources/role-access.ts`.
- The failure is reproduced in the open provider issues
  [neondatabase/neon#12984](https://github.com/neondatabase/neon/issues/12984)
  and [neondatabase/neon#12986](https://github.com/neondatabase/neon/issues/12986):
  Console **Reset password** returns `cannot update password for role without
  password`, and a plaintext `ALTER ROLE ... WITH PASSWORD` executed on the
  existing role fails at `COMMIT` with SQLSTATE `XX000` (the DDL forwarding
  to the control plane rejects it; the password stays NULL). Neither issue
  has a provider resolution as of this writing.

The previous version of this section assumed Console reset would work for the
SQL-created role. **That assumption is incorrect**; no supported method
initializes the first password of the existing passwordless role in place.

**Rejected alternative — NOT APPROVED, NOT TO BE EXECUTED.** Neon's own SDK
documents a bootstrap-reset-login sequence for a least-privilege login role
(first-party, `roles.ts` / `role-access.ts`): create the role **NOLOGIN**
with a one-time bootstrap password in SQL
(`CREATE ROLE <name> NOLOGIN PASSWORD '<bootstrap>'`, a 32-byte hex value),
reset the password through the API/Console, then run `ALTER ROLE <name> LOGIN`
only after Neon's reset has stored its own value. **This sequence is
described solely to record the investigation. It is NOT APPROVED and NOT TO
BE EXECUTED** — it is not a supported deployment instruction, a safe route,
or a workaround, and it must not be followed as a step-by-step procedure.

**Why it is rejected — the security boundary.** The bootstrap value is sent
as a SQL literal (`CREATE ROLE` cannot take a bind parameter), and **that
value may be recorded by Neon statement logging**. That is a password value in
SQL/logs, which violates the owner's standing security boundary that
prohibits passwords in SQL and logs. The owner does **not** treat a
temporary NOLOGIN bootstrap password as an acceptable exception, and this
section does not relax that boundary.

**No compliant alternative is currently available.** Every alternative
considered is either unsupported or non-compliant:

- Console/API reset on the existing passwordless role — refused (above).
- SQL `ALTER ROLE ... PASSWORD` — requires a plaintext password in SQL and
  fails `XX000` on the passwordless role (issue #12986).
- Creating the role through the Neon Console/CLI/API — those roles join
  `neon_superuser` (CREATEDB, CREATEROLE, BYPASSRLS, REPLICATION). Do **not**
  substitute a Console/API-created role.
- Passwordless browser-only auth — unusable for an application connection
  string.

No sufficiently documented, compliant alternative is currently available.

**Consequences.**

- **FINDING 1 remains blocked by FINDING 2.** Phase 1 now requires
  `ponte_app_login` to exist as a provider-managed login and fails closed if
  it is absent — it no longer creates a passwordless SQL login. The remaining
  blocker is the separate Neon credential-provisioning question: how the
  provider's control plane creates `ponte_app_login` with a usable first
  password. The only supported mechanism described here carries the rejected
  statement-logging exposure, so no compliant first-password mechanism is
  available and Stage A credential provisioning cannot proceed.
- **Stage A credential provisioning must not proceed** until an acceptable
  alternative is documented and explicitly approved. Until then, the
  provider-managed `ponte_app_login` role has no usable password on Neon and
  the application cannot authenticate; treat this as an open deployment
  blocker, not a step to work around.

**What this section does not do.** It does not implement, recommend, or
operationalize the bootstrap-password design, and it does not present the
rejected sequence as an approved, supported, or safe route. Any future edit
that re-presents the bootstrap sequence as an approved route must reverse
this STOP decision explicitly.

Roles created through the Neon console/CLI/API are granted `neon_superuser`
membership; roles created with **SQL** (which is how Phase 1 creates the
SQL-managed group roles) receive only basic public schema privileges. The
provider-managed logins (`ponte_app_login`, `ponte_migrator`,
`ponte_rewrap_operator`) are created by the provider's control plane, not by
Phase 1 SQL. That is intentional: `ponte_app_login` is deliberately **not** a
superuser — Phase 2 grants it the exact application privileges, and nothing
more. `neondb_owner` remains the workflow-only administrative connection and is
never the Render application login (§3a).

Inputs are validated before the database secret is placed in the job
environment: a wrong actor, a non-`main` ref, a malformed UUID, a name with
shell metacharacters, or a missing confirmation phrase fails in seconds. The
operating step then re-applies the provisioning modules' own production
preflights — `NODE_ENV=production`, a non-loopback URL, verified TLS, no
local-only development or evidence settings, private/demo UUID consistency —
before any database connection is opened.

**The demo flag is mirrored, not read.** The workflow reads
`PONTE_PUBLIC_DEMO_READ_ONLY` and `PONTE_PUBLIC_DEMO_BUSINESS_ID` from
repository **variables**. GitHub cannot read the host's environment, so those
variables are an operator-maintained copy: keep them equal to what the service
is actually running with. A drift shows up as a `DEMO_CONFIG_MISMATCH` or
`DEMO_ALREADY_ENABLED` refusal rather than a silent difference. Leave
`PONTE_PUBLIC_DEMO_READ_ONLY` unset (or `0`) while provisioning.

## 21. Step 7 — Enable the public demo, then deploy

Only after §20 step 5 succeeds **and** §20 step 6 (`demo-verify`) passes:

1. In Render → Environment, set:
   - `PONTE_PUBLIC_DEMO_READ_ONLY=1`
   - `PONTE_PUBLIC_DEMO_BUSINESS_ID=<demo-business-uuid>`
   - `<demo-business-uuid>` **must differ** from `PONTE_AUTH_BUSINESS_ID`;
     configuration parsing rejects a collision.
2. Save. Render redeploys with the new environment.
3. Confirm `https://<service-name>.onrender.com/api/health/ready` returns
   `{"status":"ready"}`.
4. Confirm `https://<service-name>.onrender.com/api/health/live` returns
   `{"status":"ok"}`.

The demo flag is an operator action in the dashboard, never a side effect of a
migration or a workflow run.

## 22. Step 8 — GitHub OAuth callback and first sign-ins

1. Create **one** GitHub OAuth App (not a GitHub App).
2. **Authorization callback URL:**
   `https://<service-name>.onrender.com/api/auth/callback/github`
3. Put its client id and secret in the Render environment from §19.
4. **First administrator sign-in:** sign in with an account whose **numeric id**
   is listed in `PONTE_AUTH_ADMIN_GITHUB_IDS`. That first sign-in binds the
   identity to the private business and creates the membership.
5. **First viewer sign-in:** any other GitHub account signs in and receives the
   read-only viewer role against the demo tenant. Viewer writes are refused by
   the server, not merely hidden in the UI.
6. If you later change the `onrender.com` hostname, the OAuth callback URL and
   `NEXTAUTH_URL` must both change with it.

## 23. Step 9 — Testing after an idle wake

1. Leave the service alone for at least 15 minutes.
2. Open the site in a private window. A Render loading page appears for about a
   minute while the instance starts.
3. The first page may take longer than usual: Neon scales to zero after 5 idle
   minutes, so the first query also wakes the compute.
4. Confirm a normal page load, one API call, and the demo disclosure banner.
5. Confirm `/api/health/ready` returns `200` afterwards.

This is expected behaviour, not a fault. Do not add an external pinger to avoid
it: that consumes instance hours, defeats scale-to-zero, and is out of scope for
this phase.

## 24. Charge protection and quota exhaustion

**Rules for this deployment**

- No payment method on either account.
- No plan upgrade. Render's own documentation states that upgrading the
  *workspace* plan does not remove Free *instance* limits; only upgrading the
  instance does, and that is out of scope.
- No paid custom domain. Use the assigned `onrender.com` hostname.
- No paid worker, cron, or one-off job.
- No external uptime pinger.

**What happens when each quota is exhausted** (with no payment method, there is
nothing to bill, so the service stops instead):

| Quota | Exhausted behaviour |
| --- | --- |
| Render 750 instance hours | All free web services suspended until the next calendar month |
| Render build minutes (500) | New builds disabled for the month; services keep serving with their existing build artifacts |
| Render outbound bandwidth | All free services suspended for the month |
| Render service-initiated traffic | Service may be suspended; restoration requires a **paid** plan |
| Neon 100 CU-hours | Compute stops until the next month |
| Neon 1 GB storage | Writes fail until storage is freed |

The free-tier design keeps a single always-awake service near 744 of 750
instance hours, so a second free web service would overrun the allowance.

**Monitoring:** check Render → Billing → Monthly Included Usage and Neon →
Billing weekly. Both providers email before a limit is reached.

**Stop-and-report triggers:** any prompt for a card, any upgrade screen, any
"restore your service" message that requires payment, or a suspension for
service-initiated traffic. Report the situation rather than paying.

**The structural risk, restated:** Render names *"Accessing an external
database"* as an example of service-initiated traffic that can trigger
suspension, and restoration requires a paid plan. Running the database on Neon
is therefore not risk-free even at idle. The mitigation is low traffic and
few queries per request — not a guarantee.

## 25. Verification performed for this phase

All checks below ran **locally against a disposable PostgreSQL 18.6** and the
repository's own test servers. **No Render or Neon service was created, and no
provider performance claim is made.**

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| `npx eslint .` | clean |
| Prettier (`src`, `tests`, `playwright.config.ts`) | clean |
| Production build | exit 0, all routes dynamic |
| Backend suite (`npm run test:backend`) | 318 pass, 0 fail |
| Evidence suite (`npm run test:evidence`) | 317 pass, 2 fail (2 pre-existing on baseline `ffa26a6`, unrelated to this phase) |
| Migration integration (`npm run test:migrations`) | pass |
| Browser suite (`npm test`) | 22 pass, 0 fail |

New automated coverage in this phase:

- `tests-backend/runtime-database-config.test.ts` — 13 cases: pooled/direct
  selection, TLS modes, forbidden query parameters, loopback/internal hosts,
  secret-free failure text, pool option budgets.
- `tests-backend/manual-database-workflow.test.ts` — 26 cases: dispatch policy,
  operator allow-list, confirmation phrases, tenant input validation, the
  ordered provisioning/migrate/provision/verify prefix, and structural
  assertions on the workflow YAML (dispatch-only trigger, least privilege,
  serialization, secret scoping, and absence of `db:seed`,
  `db:reset`, `db:fixtures`, `TRUNCATE`, and `DROP TABLE`).
- `tests-backend/manual-database-operations.test.ts` — 35 cases: migration
  ordering and lock scope, rollback on failure, idempotent replay, read-only
  verify, schema-before-tenant ordering, the unreachability of the local seed
  path on a hosted runtime, both role-provisioning phases (phase 1 running
  before the migration gate, phase 2 refused while migrations are pending,
  phase 2 applying after the schema is current), and secret-safe provisioning
  output.

- `tests-backend/pool-reconnect.test.ts` — 2 cases, opt-in with
  `PONTE_RECONNECT_TEST=1`: an idle pooled connection whose backend is
  terminated is reported as a pool `error` event, discarded, and transparently
  replaced; a transaction still rolls back cleanly afterwards. This reproduces
  the Neon-suspend and Render-restart condition locally.

Case counts above reflect the current `main`; the files have grown since
Phase 1.3.9.

**Phase 1.3.13 (Neon role password investigation).** Source-grounded
verification of the `ponte_app_login` first-password question against the
official Neon role-management documentation, Neon's first-party SDK
(`neondatabase/neon-pkgs`, `role-access.ts` / `roles.ts`), and the open
provider issues neondatabase/neon#12984 and #12986. No Neon project was
touched: no reset, no `ALTER ROLE`, no role creation, no workflow dispatch.
The finding — the Console/CLI/API reset refuses a SQL-created role with a
NULL password, and the SDK's NOLOGIN + bootstrap-password → API reset →
`LOGIN` sequence is the only supported least-privilege login-role pattern —
is documented in §20a, which supersedes the earlier Console-reset assumption.
(That sequence was subsequently rejected as a blocker in Phase 1.3.15 — see
the next entry.) New automated coverage:
`tests-backend/runbook-neon-role-password.test.ts`.

**Phase 1.3.15 (owner STOP on the Neon bootstrap-password design).** The
owner decided that the SDK bootstrap-password pattern is **NOT APPROVED**
and **NOT TO BE EXECUTED**: its `CREATE ROLE ... NOLOGIN PASSWORD` bootstrap
statement may be recorded by Neon statement logging, which violates the
no-password-in-SQL/logs security boundary, and no sufficiently documented,
compliant alternative is currently available. §20a was rewritten from a
supported procedure into an explicit **BLOCKED / DO NOT EXECUTE** decision
that records the owner's STOP, the statement-logging exposure, the
credential-provisioning blocker, and the dependency of FINDING 1 on
FINDING 2. The bootstrap sequence is retained in §20a only as a clearly
labelled rejected alternative, never as an approved route. No source,
database, Neon, workflow, or infrastructure change was made.
`tests-backend/runbook-neon-role-password.test.ts` was updated to assert the
STOP decision, the exposure, the blocker, and the absence of any
operational instruction recommending the rejected design.

Local measurements taken against the disposable PostgreSQL 18.6 instance (these
are **local** measurements, not provider measurements):

| Measurement | Result |
| --- | --- |
| TLS with `ssl: { rejectUnauthorized: true }` against a self-signed cert | Rejected: `DEPTH_ZERO_SELF_SIGNED_CERT` |
| TLS with `?sslmode=verify-full` in the URL | Rejected: same error — the URL does not weaken the object |
| TLS with `?sslmode=require` (pg 8.23 aliases it to verify-full) | Rejected: same error, with a deprecation warning |
| TLS trusting the throwaway CA | Connected; `pg_stat_ssl.ssl = true` |
| Backend terminated while idle in the pool | 1 pool `error` event, process alive, next query reconnected with a new backend pid |
| Hosted-runtime configuration guard | All four invalid shapes refused with a reason code and no URL in the message |

Deliberately **not** claimed: actual Render memory/CPU behaviour, actual Neon
wake latency, actual PgBouncer behaviour, and Render build duration. Those
require running the services, which this phase does not do.

## 26. Known blockers to a fully free public deployment

The former **workflow-triggerability** blocker is resolved: the manual
database workflow is committed to `main` and the **Run workflow** button is
available (see §16). The remaining blockers are:

1. **Service-initiated traffic suspension.** A Render free service may be
   suspended for outbound traffic to an external database, and restoration
   requires a paid plan. This is a provider policy risk with no free mitigation;
   the only fully compliant alternative is a Render-hosted database, whose free
   tier expires after 30 days.
2. **Sleep and cold start.** 15-minute sleep plus roughly one minute of wake,
   compounded by Neon's 5-minute scale-to-zero, means the first visit after
   idleness is slow. This is accepted behaviour for a demo, not a defect.
3. **No SLA or backup.** Neon Free provides no SLA; Render Free provides no
   uptime guarantee and an ephemeral filesystem. The synthetic demo data is
   reproducible from `npm run db:bootstrap-public-demo`, so its loss is
   recoverable; a real tenant would not be.
4. **Instance-hour headroom.** One always-awake service uses about 744 of 750
   monthly hours. Any additional free service in the workspace risks suspending
   both.
5. **OAuth App creation.** The callback URL depends on the final
   `onrender.com` hostname, which does not exist until the service is created.
   Create the OAuth App after step §18.

## 27. Hosting reassessment: Render Free vs Vercel Hobby (research only)

This section records a comparison performed in Phase 1.3.9.1. **Nothing here is
implemented.** No Vercel-specific code exists, no project was created, and no
deployment was attempted. Treat the choice as open until the operator records a
decision.

### 27.1 The question that decides it: is PONTE's hosting commercial?

Vercel's Terms of Service §4 says: *"You shall only use the Services under a
Hobby plan for your personal or non-commercial use."* The Fair Use Guidelines
state that *"Hobby teams are restricted to non-commercial personal use only"*
and define commercial as *"any Deployment that is used for the purpose of
financial gain of anyone involved in any part of the production of the
project"*, including a paid developer writing the code. Vercel may *"disable or
remove any Project or website deployment on the Hobby plan with or without
notice at our sole discretion."*

Render's Terms of Service contain no equivalent restriction.

PONTE as it stands is a personal hackathon/demonstration project with a
**fabricated** demo tenant: no payments are taken, no product is sold, no ads or
affiliate links exist, and no one is paid to build it. On that reading it is
plausibly personal and non-commercial. Two caveats must be stated rather than
resolved here:

- If PONTE is presented as a company, a commercial product, or a startup seeking
  customers, it is commercial and Hobby is not available at $0.
- Vercel, not the operator, decides borderline cases. This document does not
  assert that Hobby use is permitted; it records the text and the risk.

**This restriction is the decisive difference.** Render is $0 with no
commercial-use condition; Vercel Hobby is $0 only while the project stays
personal and non-commercial.

### 27.2 Render Free + Neon Free: reviewed limits

Already recorded in §13. The two facts that matter for this decision:

- **Service-initiated traffic.** Render may suspend a free service that starts
  an uncommonly high volume of outbound traffic, and its own examples include
  *accessing an external database*. Restoration requires a paid plan. PONTE fits
  the shape that could trigger it (an external Neon database on every request),
  so this is **neither guaranteed nor impossible**: it is an unspecified
  threshold, not a quota. No configuration removes it while the database is
  external, and it cannot be metered in advance. Keeping request volume and
  query count low reduces exposure but does not eliminate it.
- **750 instance-hours.** One always-awake service is ~744 hours. The service
  sleeps after 15 idle minutes, which is what keeps it under the ceiling, and
  that sleep also costs a ~1-minute wake on the first visit.

### 27.3 Vercel Hobby + Neon Free: reviewed limits

| Dimension | What the provider documents | Consequence for PONTE |
| --- | --- | --- |
| Commercial use | Personal, non-commercial only (ToS §4, Fair Use) | Blocks any commercial use at $0 |
| Function invocations | 1,000,000 / month | Far above a demo |
| Active CPU | 4 CPU-hours / month | Idle-in-I/O pages cost little; a demo fits |
| Provisioned memory | 360 GB-hours / month | Generous for a small app |
| Function duration | 300 s max (Hobby), memory 2 GB | PONTE's slowest route is a DB query, not a 300 s job |
| Function regions | **Single region** on Hobby | Must equal the Neon region to avoid cross-Atlantic latency |
| Builds | Basic machine, 2 vCPU / 8 GB, **1 concurrent** deployment | Adequate; serialised builds |
| Framework | Next.js App Router is first-class; PONTE is App Router | No framework work |
| Node.js | 24.x and 26.x available; 26.x is default | PONTE pins 24.22.1 locally; set `engines` or project setting to 24.x |
| Overages | Hobby is **paused**; no pay-as-you-go | A cap stops the site instead of billing |

**Region.** Neon Frankfurt is `aws-eu-central-1`. Vercel's matching compute
region is `fra1`. Left at the default `iad1` (Washington D.C.), every database
round trip crosses the Atlantic twice. A Vercel deployment would therefore pin
`regions: ["fra1"]`. This is a configuration change, not code.

**Node 24.22.1.** Vercel exposes only major versions and rolls minor/patch
updates itself. 24.x is available, so `24.x` (via `engines`) or the project
Node setting reproduces the local runtime's major version; the exact patch
`24.22.1` cannot be pinned on Vercel, unlike Render's `NODE_VERSION`.

**Connections and pooling.** Vercel Functions use Fluid compute by default,
which reuses a warm instance for concurrent invocations. Vercel's own guidance
is to create the `pg` pool at module scope and register it with
`attachDatabasePool` from `@vercel/functions`, which keeps the instance alive
just long enough to close idle connections before suspension — without it,
suspended instances hold sockets open ("phantom pool usage"). Vercel advises
*against* a pool maximum of 1 on Fluid compute because one instance serves
several invocations. Neon's guidance for elastic platforms is a local pool of
1–2 per instance behind its PgBouncer `-pooler` endpoint, which accepts up to
10,000 client connections and multiplexes them. The **smallest safe pool** for
PONTE is therefore `max: 2` with a short `idleTimeoutMillis` (≈5 s) plus
`attachDatabasePool`, on the pooled endpoint — not `max: 1`.

A Vercel-specific database runtime mode is **not required**: PONTE's runtime
policy already demands the `-pooler` hostname and `sslmode=verify-full`, which is
exactly Neon's recommended shape. What would be Vercel-specific is the single
`attachDatabasePool(pool)` call and the extra dependency; that is the code this
phase deliberately does not write.

**Migrations.** Unchanged and host-independent. GitHub Actions would keep using
the direct Neon endpoint from the `PONTE_DATABASE_URL_DIRECT` secret; Vercel
never receives that secret, and the deployed service never runs DDL. The whole
§20 sequence works as-is.

### 27.4 A third option, considered and not recommended

Cloudflare Workers/Pages (free tier, no non-commercial clause) would require
adopting a Workers-compatible Next.js adapter and Hyperdrive, i.e. materially
more change than either option above for no benefit a demo needs. Not adopted.

### 27.5 Recommendation

**Recommended: Render Free web service + Neon Free PostgreSQL (Option A),** on
these grounds:

1. It is $0 with **no commercial-use restriction**, so the hosting choice does
   not constrain what PONTE may become.
2. It needs **no new runtime code**: the pooled-endpoint policy, the direct
   administrative endpoint, and the single shared pool already exist and are
   tested. Vercel would need `attachDatabasePool`, an extra dependency, and a
   region pin.
3. The migration path (§20) already assumes it and is fully tested.
4. Its structural risk — the unspecified service-initiated-traffic threshold —
   is a **risk of suspension at an unknown threshold**, not a licence problem,
   and a small demo plausibly stays under it while remaining explicitly
   unguaranteed.

**Fallback: Vercel Hobby + Neon Free (Option B),** only if the operator is
satisfied that PONTE is and will remain personal and non-commercial. It removes
the Render traffic-threshold risk and the 15-minute idle sleep, at the cost of
the commercial-use restriction and a small amount of Vercel-specific code
(`attachDatabasePool`, `regions: ["fra1"]`, Node 24 pinning). Should the project
ever become commercial, this option's $0 availability ends and the host must
change or move to a paid plan — which the zero-cost constraint forbids.

**No provider was contacted, no account was created, and no deployment was
attempted for this comparison.** Every figure above is quoted from provider
documentation dated 2026-11; none is a measurement of PONTE on either host.

## 28. Aiven direct PostgreSQL Service deployment

This section documents the **Aiven direct** connection path, an alternative to
the Neon pooled deployment described in §3–§27. It is opt-in and preserves the
Neon path unchanged.

### 28a. When to use Aiven direct

Use the Aiven direct path when the database provider is an Aiven PostgreSQL
Service that **does not offer PgBouncer** (all Aiven plans, including the
current 1 CPU / 1 GB / 15 max-connections plan). The Aiven direct Service URI
connects directly with full TLS verification — no pooler is involved.

### 28b. Provider selector

The `PONTE_DATABASE_POOLING` environment variable selects the provider/pooling
mode:

| Value | Behaviour |
| --- | --- |
| *(omit)* or `neon-pooler` | Existing Neon pooled path. The `-pooler.` hostname suffix is required. |
| `aiven-direct` | Aiven direct path. The `.aivencloud.com` hostname is required. The Pool is built from explicit parameters with no `connectionString` key. |

Any other value fails closed at startup.

### 28c. Runtime environment variables (Aiven)

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Aiven direct Service URI: `postgres://ponte_app_login:password@pg-<project>.aivencloud.com:<port>/<database>?sslmode=verify-full` |
| `PONTE_DATABASE_POOLING` | `aiven-direct` |
| `PONTE_DATABASE_CA_CERT_PATH` | `/etc/secrets/aiven-ca.pem` |

### 28d. CA certificate deployment

The Aiven project CA certificate must be available as a PEM file at the path
specified by `PONTE_DATABASE_CA_CERT_PATH`.

**Render web service:** Upload the CA PEM as a **Render secret file** named
`aiven-ca.pem` in the web service's Environment → Secret Files. Render mounts
it at **`/etc/secrets/aiven-ca.pem`** at runtime. The file is re-mounted on
every deploy/restart, so it survives the ephemeral filesystem. Set
`PONTE_DATABASE_CA_CERT_PATH=/etc/secrets/aiven-ca.pem`.

**GitHub Actions administrative operations:** Store the CA PEM as a GitHub
Actions secret named `AIVEN_CA_CERT`. The workflow writes it to a temporary
file under `$RUNNER_TEMP` **only when `PONTE_DATABASE_POOLING` is set to
`aiven-direct`**. In the default `neon-pooler` mode, this step is skipped
entirely because Neon uses system roots and no Aiven project CA is required.
The CA-writing step is conditional on the provider mode:

```yaml
- name: Write CA certificate for administrative operation
  if: ${{ vars.PONTE_DATABASE_POOLING == 'aiven-direct' }}
  env:
    AIVEN_CA_CERT: ${{ secrets.AIVEN_CA_CERT }}
  run: |
    set -euo pipefail
    if [ -z "${AIVEN_CA_CERT:-}" ]; then
      echo "::error::AIVEN_CA_CERT secret is not set."
      exit 1
    fi
    CA_FILE="${RUNNER_TEMP}/aiven-ca.pem"
    umask 077
    printf '%s' "$AIVEN_CA_CERT" > "$CA_FILE"
    echo "PONTE_DATABASE_CA_CERT_PATH=${CA_FILE}" >> "$GITHUB_ENV"
```

The `printf '%s'` form prevents shell history expansion. `umask 077` ensures
the file is readable only by the owner. `$RUNNER_TEMP` is ephemeral and
destroyed when the job finishes. The PEM contents are never printed to logs.

**CA rotation:** Replace the CA PEM in all environments, restart the
application, verify the readiness probe, then remove the old CA.
`rejectUnauthorized: true` and `sslmode=verify-full` are always maintained.

### 28e. Administrative connection

Production administrative operations (migrations, provisioning, bootstrap)
use the explicit `PONTE_ADMIN_DATABASE_URL` variable. The GitHub Actions
manual workflow maps the `PONTE_DATABASE_URL_DIRECT` secret to
`PONTE_ADMIN_DATABASE_URL` in the operating step. Administrative scripts
never fall back to `DATABASE_URL` for remote endpoints — a missing
`PONTE_ADMIN_DATABASE_URL` fails closed.

The workflow also supplies the deployed runtime connection URL via the
`PONTE_DATABASE_URL` secret (mapped to `DATABASE_URL`). This is used for
runtime production preflights in both provider modes and, in `aiven-direct`
mode, feeds the endpoint-matching check that validates the administrative
connection targets the same Aiven service as the runtime connection. It is
**never** used as an administrative credential.

The workflow selects the provider mode from the repository variable
`vars.PONTE_DATABASE_POOLING`, defaulting to `neon-pooler` when unset:

| `PONTE_DATABASE_POOLING` value | Endpoint policy |
| --- | --- |
| *(unset)* or `neon-pooler` | Pooled runtime endpoint + direct admin endpoint. No hostname-equality requirement. No Aiven CA. |
| `aiven-direct` | Same service hostname, port, and database with distinct canonicalised usernames. Mandatory Aiven CA. |

### 28f. Connection budget

| Connection | Maximum |
| --- | --- |
| Runtime application pool | 5 (`RUNTIME_POOL_MAX`) |
| Administrative pool | 1 |
| Rewrap worker (dormant) | 1 |
| **Total (one instance)** | **5** (or 6 with an admin operation, 7 with worker) |

Aiven's `max_connections` is 15 on the current plan, with up to 6 reserved
for service management. The conservative application budget is 9 concurrent
connections.

**Single-instance constraint:** The deployment must remain at **one
application instance**. Adding a second instance would require 10 runtime
connections (2 × 5), exceeding the 9-connection budget. Do not add replicas
or additional workers without recalculating the connection budget against the
Aiven service's `max_connections` minus the reserved allowance.

**Post-deployment checks:** Verify actual connection usage (`pg_stat_activity`),
RAM, CPU, query latency, and connection exhaustion. Static pool sizing does
not prove performance safety.

### 28g. Credential separation

| Variable | Consumer | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Runtime application only | Application login (`ponte_app_login`) |
| `PONTE_ADMIN_DATABASE_URL` | Administrative scripts only | Bootstrap superuser / schema owner |
| `PONTE_REWRAP_DATABASE_URL` | Rewrap worker only (dormant) | Background worker login |

The runtime application never reads `PONTE_ADMIN_DATABASE_URL` or
`PONTE_REWRAP_DATABASE_URL`. Administrative scripts read
`PONTE_ADMIN_DATABASE_URL` first and never silently fall back to
`DATABASE_URL` for remote endpoints.

### 28h. Provider-specific endpoint matching

In `aiven-direct` mode, the runtime and administrative URLs must point at the
**same Aiven service** — matching hostname, port, and database name — with
**distinct usernames**. The runtime uses `ponte_app_login`; the
administrative connection uses the provider-managed administrator or
`ponte_migrator`.

In `neon-pooler` mode, the existing pooled-runtime/direct-admin relationship
is preserved. The runtime uses the `-pooler` endpoint and the admin uses the
direct endpoint — these have different hostnames, which is expected and
valid. No exact hostname or port equality is required.

### 28i. Local and CI exceptions

The administrative transport helper classifies endpoints by shape:

- **Local development** (`localhost:54329/ponte` with `NODE_ENV=development`
  and `PONTE_DEV_AUTH=1`): raw Pool permitted.
- **CI test** (`localhost:5432/ponte_test` or `localhost:5433/ponte_isolated`
  with `GITHUB_ACTIONS=true` and `PONTE_TEST_DATABASE=1`): raw Pool permitted.
  All three conditions must hold.
- **Remote**: strict `adminDatabaseTransport` validation always. A production
  Aiven URL can never reach a raw Pool through an omitted environment
  variable, regardless of `NODE_ENV` or other flags.

Arbitrary loopback URLs do NOT match the local-dev profile and fail closed
through strict validation.

### 28j. Aiven provider-managed login membership model

**Observed Aiven membership pattern.** The Aiven provider control plane
grants the service administrator (`avnadmin`) an ADMIN OPTION membership on
every service user it creates. This was confirmed on the actual
`ponte-aiven-test` service: `avnadmin` is a member of `ponte_app_login`
with `grantor=postgres`, `admin_option=true`, `inherit_option=true`,
`set_option=true`. The grantor is always the provider's internal bootstrap
superuser (`postgres` on Aiven).

**Provisioning identity.** Phase 1 provisioning connects using the Aiven
service administrator credential — the intended `avnadmin` identity — not
an arbitrary `current_user`. The administrative credential used for
bootstrap/provisioning must be the Aiven `avnadmin` service account (or a
superuser on non-Aiven providers). `ponte_migrator` is a migrator login
with no CREATEROLE authority; it is NOT a CREATEROLE administrator and
must not be used as the provisioning credential. On Neon, provisioning
connects as a superuser and the Aiven administrator membership path is
not required.

**Policy for `ponte_rewrap_operator`.** The rewrap operator's membership
policy allows exactly one member — the Aiven service administrator,
explicitly identified as `avnadmin` (constant `AIVEN_ADMIN_ROLE`) — with
the observed Aiven ADMIN OPTION membership options (ADMIN=true,
INHERIT=true, SET=true). The grantor must be the provider's internal
bootstrap superuser, explicitly identified as `postgres` (constant
`AIVEN_GRANTOR_ROLE`) with `rolsuper=true`. Every other member is
rejected. Every membership row for `avnadmin` must match all of:
`admin_option=true`, `inherit_option=true`, `set_option=true`,
`grantor=postgres`, `grantor.rolsuper=true`. Multiple conflicting rows
for the permitted administrator fail closed. The operator must have no
parent memberships (`am.member = ponte_rewrap_operator` must be empty).
The `avnadmin` membership does not widen application privilege isolation:

- The `avnadmin` membership is in the reverse direction (`avnadmin` is a
  member of the operator, not the operator being a member of `avnadmin`).
- The reachability closure checks in Phase 2 start from the application
  identities (`ponte_app_login`, `ponte_app`) and verify that neither
  `ponte_dek_rewrap` nor `ponte_rewrap_operator` is reachable through
  inheritance or SET ROLE. The `avnadmin` membership is not on any
  application identity's membership path.
- `avnadmin` is the trusted provider administrator, not an application
  identity. Its existing privileges (CREATEROLE, CREATEDB, REPLICATION)
  already exceed the operator's EXECUTE grants on three public functions.

**Grantor policy deliberate strictness.** The grantor check requires the
membership grantor to be a role literally named `postgres` with
`rolsuper=true`. This is deliberately Aiven-specific and strict: it does
not silently accept arbitrary superuser grantors. On Aiven, the provider
control plane always grants service-user memberships via the internal
`postgres` superuser, so this constraint is safe. On Neon, the `avnadmin`
membership is absent, so the grantor check never fires and the Neon path
works without any Aiven administrator membership.

**NOINHERIT reconciliation.** The `ponte_rewrap_operator` role must have
NOINHERIT (`rolinherit=false`). The provider may create the rewrap login
with the PostgreSQL default `INHERIT=true` (as observed for
`ponte_app_login`). Phase 1 includes a dedicated reconciliation step
(`establish-role:rewrap-operator-noinherit`) that:

1. Confirms `ponte_rewrap_operator` exists (fails closed if missing).
2. Confirms it is not SUPERUSER or REPLICATION.
3. For non-superuser provisioners, confirms CREATEROLE and ADMIN OPTION
   on the role; superuser provisioners bypass both checks.
4. Executes `ALTER ROLE ponte_rewrap_operator NOINHERIT`.
5. Reads the catalog back and verifies `rolinherit=false` (fail-closed).

Only NOINHERIT is altered. Passwords, LOGIN, SUPERUSER, CREATEDB,
CREATEROLE, REPLICATION, and BYPASSRLS are never changed by this step.
This is the single approved exception to read-only verification of
provider-managed logins; its limits are recorded in
`docs/PHASE2C2B_PRIVILEGE_MODEL.md`.

**Membership verification failures.** Both phases stop before changing
anything when a managed role has an unapproved membership, option or
grantor (step `preflight:managed-role-memberships`). The error names the
row. Nothing is revoked automatically; follow the reconciliation steps in
`docs/PHASE2C2B_PRIVILEGE_MODEL.md` and re-run the phase.

**Backward compatibility.** When the Aiven administrator membership is
absent (e.g. Neon, or an Aiven service where the control plane has not
yet granted the membership), provisioning still succeeds with zero members
on `ponte_rewrap_operator`. The membership is allowed if present, not
required.
