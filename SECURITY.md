# Security

## Reporting

Report vulnerabilities privately to the maintainer of your fork. Do not open a public issue with
exploit details. This document describes the controls implemented in this release and the risks
that remain.

## Threat model

| Asset | Threat | Control |
| --- | --- | --- |
| Provider API keys | Theft from disk or logs | AES-256-GCM at rest (`SecretBox`), never returned by the API, masked in the UI, excluded from logs |
| User accounts | Credential stuffing, session theft | Argon2id hashing, HttpOnly SameSite=Lax cookies, 14-day rotation-free sessions, login rate limiting, origin + CSRF checks |
| Project workspaces | Cross-tenant access, path traversal | Ownership checks on every route, `resolveInside()` confinement, 404/403 on foreign projects |
| Preview capability | Unauthorized access to a project preview or HMR socket | Per-project random capability token, running-only, revoked on stop and rotated on restart; loopback-only upstream |
| Host | Destructive commands, escape | Command policy (block/approve), project-scoped cwd, scrubbed env, `prlimit` caps, optional Docker sandbox |
| Code and secrets | Leakage into files or ads | Secret pattern detection blocks writes of credential-looking content; ads never receive project data |
| Spend | Runaway paid inference | Paid models refused while `ADNOVA_SPEND_LIMIT_USD=0`; per-model pricing; per-user daily token limits |
| Audit | Unattributed actions | `audit_logs` for auth, project, file, git, provider, approval and admin events |

## Implemented controls

**Authentication and sessions**
- Argon2id (`memoryCost 19456`, `timeCost 2`) via `Bun.password`.
- Passwords require ≥ 10 characters with letters and digits; maximum 200.
- Session tokens are 32 random bytes; only `sha256(token)` is stored, in `auth_sessions`.
- Cookies: `HttpOnly`, `SameSite=Lax`, `Secure` when the public URL is https, `Path=/`.
- API tokens are `adnova_<random>`; only their hash is stored, a prefix is shown for management,
  and revocation is immediate.

**CSRF and origin**
- Cookie-authenticated mutations require a double-submit token (`adnova_csrf` cookie must equal
  the `x-adnova-csrf` header) **and** an allowed `Origin`.
- Login and registration also require the CSRF token, preventing login-CSRF.
- Bearer-token requests skip the CSRF check because browsers cannot attach that header
  cross-site.

**Authorization**
- Projects are visible to their owner, explicit members (`project_members`) and admins.
- Runs can only be read or controlled by the user who started them (or an admin).
- Admin endpoints are gated on `users.role = 'admin'`.
- The first account on a fresh instance becomes admin; the environment can pre-seed one.

**Preview capability**
- Each running preview has a random UUID-derived token (122 random bits) in its `preview.url`. It is
  scoped to that project and preview run; on the HTTP token route, a token from another project is
  rejected with `404`.
- The token is accepted only while the preview is running. Stopping the preview or the dev server
  exiting revokes it; a later start/restart creates a new token. The old HTTP URL returns `404`.
  Without separate session or API-token authentication, the old tokenized HMR path also fails to
  upgrade. A valid app session or API token can still use the authenticated HMR fallback, which
  remains membership-checked.
- The sandboxed preview iframe has an opaque origin, so its module, asset, fetch and HMR requests
  use the path token instead of the app session cookie. No cookie or CSRF header is required for
  the tokenized proxy or tokenized HMR socket; the HMR upgrade falls back to session/API-token
  authentication when the path token does not authorize it.
- Responses relayed from the dev server on either preview proxy route set
  `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`. A valid
  tokenized `OPTIONS` preflight returns `204` with wildcard allowed headers. The wildcard CORS is
  scoped to the preview proxy, which reaches only the registered loopback preview port; it does not
  apply to the application API, which still requires normal authentication and CSRF protection. On
  the authenticated route, the session/API token is still required before a response is relayed.
- The proxy strips the incoming `Cookie` and `Authorization` headers before forwarding and presents
  tokenized requests to the dev server as loopback requests. The token is a bearer capability:
  anyone who obtains a running preview URL can use it until that preview stops or restarts.

**Input handling**
- JSON bodies require `content-type: application/json` and are capped at 2 MB (12 MB request
  limit); uploads are capped at 10 MB and file names are sanitised.
- File writes are capped at 2 MB for the editor and use optimistic concurrency
  (`expectedMtime` → `409 Conflict`) so concurrent edits are never silently lost.
- All SQL is parameterised.
- React escapes rendered text; no `dangerouslySetInnerHTML` is used.

**Execution**
- Commands run as the service user inside the project directory with an environment reduced to
  `PATH`, `HOME`, `LANG`, `TZ`, `SHELL`, `TERM`, `USER`, `TMPDIR`, `NODE_ENV`.
- `prlimit` caps address space at 2 GiB, 512 processes and 600 s CPU; output is truncated at
  512 KB; commands time out (default 120 s, max 600 s).
- Always blocked: `mkfs`, raw device writes, fork bombs, shutdown/reboot, `useradd`, `iptables`,
  Docker socket mounting.
- Approval required: recursive deletes, `git push`, hard resets, `git clean -f`, SQL drops and
  deletes, package publishing, container/volume removal, `curl | sh`, `sudo`, `systemctl`,
  package installation/removal, Terraform/Kubernetes apply, deployment CLIs, `chmod 777`.
- File deletion and overwrites always require explicit approval.
- Docker mode (`ADNOVA_SANDBOX=docker`) uses `--network none`, 1 GB memory, 1 CPU, 256 pids and
  mounts only the workspace. A Docker socket is never exposed to a session.

**Secrets hygiene**
- Secret patterns (OpenAI/Anthropic/GitHub/AWS/private keys/generic API secrets) are detected
  before writing files and the write is refused.
- Provider keys are decrypted only when constructing an adapter, never serialised to clients.
- `.env`, `.adnova/` and the secret key file are excluded from version control.

**Dependencies**
- Runtime dependencies are only Bun built-ins, React, Monaco and xterm; the server has no
  third-party runtime dependencies. Upstream's large dependency tree is not linked into the
  product tree.
- Run `bun audit` (or your registry's audit tool) as part of your release process.

## Verification performed

- 189 automated tests, including traversal, CSRF, authorization isolation, secret refusal,
  command policy, approval denial, spend-cap refusal, cross-user project access and preview-token
  revocation, rotation and cross-project rejection.
- Manual browser run of the built client against the real server: login, project open, Monaco,
  terminal, agent run, live preview.

## Known gaps and residual risk

1. **No multi-tenant container isolation verified.** `ADNOVA_SANDBOX=docker` is implemented but
   was not exercised in this environment (no Docker daemon). Until you test it on your host,
   treat the local mode as suitable for single-user or trusted-team use only.
2. **SQLite is single-node.** No replicated storage or distributed locks; two server processes
   must not share one database file.
3. **No MFA, SSO or password reset.** Accounts are created by an admin or self-registration;
   password recovery is manual.
4. **No built-in TLS.** Terminate TLS at a reverse proxy and set `ADNOVA_PUBLIC_URL` to https.
5. **Agent output is untrusted.** A model can propose harmful edits; approvals and policy checks
   reduce but do not eliminate this. Review diffs before committing or pushing.
6. **Preview capability tokens are bearer credentials in URLs.** A running preview's tokenized
   HTTP and HMR routes work without a session cookie, so anyone with that URL can reach the
   project's preview until the preview is stopped or restarted. Keep preview URLs private and do
   not paste them into public pages or logs. The token is project-scoped and reaches only the
   loopback dev-server port, not the application API. The older authenticated preview route still
   requires project membership or an administrator; tokenized responses deliberately use CORS
   `*` because the sandboxed frame has an opaque origin.
7. **Rate limiting is in-process** and resets on restart; a shared store is needed for
   multi-node deployments.
8. **No third-party penetration test.** A review against the OWASP Top 10 was performed during
   development, not an external audit.

## Hardening checklist for a public instance

- [ ] TLS everywhere; HTTP redirects to HTTPS
- [ ] `ADNOVA_PUBLIC_URL` set to the exact https origin; extra origins only if needed
- [ ] Registration disabled or domain-restricted (`ADNOVA_REQUIRE_EMAIL_DOMAIN`)
- [ ] `ADNOVA_SECRET_KEY` set, stored outside the repository, backed up
- [ ] `ADNOVA_SANDBOX=docker` tested on the host for untrusted users
- [ ] Data directory `0700`, owned by the service user
- [ ] Spending limit deliberate; providers limited to what you intend to pay for
- [ ] Backups encrypted and restore rehearsed
- [ ] Logs reviewed for repeated 401/403/429 responses
