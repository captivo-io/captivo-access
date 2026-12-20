# Platform console (Cloud operators)

The operator-only console at `https://platform.<CONSOLE_DOMAIN>/platform`. It
exists only when `MULTI_TENANT` is on; on a self-hosted install every route
answers 404. Customers never see it.

## Who can use it

Users with the `PLATFORM` role in the reserved `platform` workspace. Every page
and API route runs `requirePlatformAdmin()`, which checks both the role and that
the request is scoped to the platform workspace; anyone else gets a plain 404
from every page and route, with nothing that says the route exists.

Every state-changing route (`/api/platform/**`, POST/PATCH/DELETE) also refuses
a request that did not come from the console's own origin (403 `cross_site`):
the browser's `Sec-Fetch-Site` must say `same-origin`, or, without it, `Origin`
must name the platform host. Session cookies are `SameSite=Lax`, and Lax does
not stop a form post from a sibling host such as a tenant console or a proxied
vendor app, which is why this check exists (`src/lib/http/same-origin.ts`).

Every change is written to the platform workspace's admin audit chain and,
when it touches a tenant, to that tenant's own chain as `[Captivo platform] …`.

## Pages

| Page | Address | What it shows |
|---|---|---|
| Overview | `/platform` | Status sentence (green / amber / red) with five checks, the numbers, sign-ins per hour, alerts, the admin-activity and access-decision feeds |
| Tenants | `/platform/tenants?status=&q=&page=` | All tenants (25 per page), status chips, search, Find a user |
| Tenant drawer | any page `?drawer=<slug>` | Address, numbers, health, recent activity, plan / suspend / resume / delete / restore |
| New tenant | any page `?new=1` (`/platform/new` redirects there) | The New tenant dialog |
| Full tenant page | `/platform/tenants/<id>` | Users, resources, connectors, audit, limits and capabilities, support access, export, purge. Linked from the drawer as "Full details" |
| Activity | `/platform/activity?kind=&tenant=&q=&rows=` | Admin actions or access decisions, text search, 50/100/250 rows, CSV |
| Platform admins | `/platform/admins` | Operators, passkeys, sessions; invites |
| Jobs & provisioning | `/platform/jobs` | Scheduler heartbeat, DNS/TLS per namespace with certificate lifetime, job runs, custom domains |
| Platform settings | `/platform/settings` | Announcement, new tenant defaults, ops e-mail, SMTP fallback, signup |

`⌘K` / `Ctrl K` focuses the jump box (pages and tenants). Below 1040 px the
sidebar becomes a row of page pills.

The **Captivo Platform** lockup at the top of the sidebar is the platform
consoles switcher, built like the tenant console's product switcher (same
button, same popover). It opens **Platform consoles**, the four products'
operator panels in the same order as the tenant switcher: Captivo Portal
(Admin console), Captivo Access (Platform console, this one, marked Current),
Captivo Trust (Platform console) and Captivo ID (Operator console). Every entry
but Access links, in the same tab, to Captivo ID's operator-only redirect
`<CAPTIVO_ID_ISSUER>/platform/go/<portal|trust|id>`, so Captivo ID owns the real
addresses and Access holds no other product's host. The base is the Captivo ID
sign-in issuer (`CAPTIVO_ID_ISSUER`, with `CAPTIVO_ID_CLIENT_ID`,
`CAPTIVO_ID_CLIENT_SECRET` and `CAPTIVO_DEPLOYMENT=saas`); without that
configuration the lockup is a plain header. Below 1040 px the sidebar (and so
the switcher) gives way to the page pills; use Captivo ID's operator panel to
move between consoles there.

The top bar's right-hand side has the same order as every Captivo console: the
**?** help menu (Documentation, which opens this guide; there is no support
entry here), the theme toggle, then the alerts bell.

Every page ends with the line every Captivo console shares:
`© <year> Captivo Technologies Ltd · Privacy · Terms` (captivo.io's English
pages). An address under `/platform` that has no page, or a tenant that does
not exist, shows **Page not found** inside the console (status 404) with a way
back to `/platform` and a link to this guide; an unexpected error shows
**Something went wrong** with **Try again**, never the error itself (that is
in the manager log). Signed out, or signed in as anyone but an operator, every
`/platform` address is the plain 404 described above. Dates and times read
like `3 Dec 2026, 10:06 GMT+3` (en-GB, 24-hour, with the zone's offset), in
the operator's display timezone (**Preferences**), or the browser's when none
is set.

Every page of the manager, this console and its sign-in page included, is
served with a Content-Security-Policy that carries a fresh script nonce per
response (`src/lib/security/csp.ts`, set in `src/middleware.ts`): scripts
only from the manager's own origin or with that nonce, no plugins, no framing
except the live viewer by the console itself. The manager does not send
`X-Powered-By`.

## Plans and Captivo ID

Plans are named Free, Pro and Enterprise everywhere in the console (tags,
drawer, sidebar shortcuts, the settings form). When an operator moves a tenant
to another plan (drawer) or saves the tenant's settings (full tenant page), the
change is made locally first and then reported to Captivo ID with
`PUT <CAPTIVO_ID_ISSUER>/api/entitlement` (header `X-Captivo-Service:
<CAPTIVO_ID_SERVICE_SECRET>`; body `product: "ACCESS"`, the tenant's Captivo ID
organisation (`Tenant.captivoOrgId`), the tier, the caps from `limits`, or
null when uncapped, and `expiresAt: null`). The call is fire-and-forget with a
5 second timeout: it never blocks or fails the change, and a failure is logged
as `plan report to Captivo ID failed: …`. The plan and caps sent are read back
from the stored row. Nothing is sent on a self-hosted install, without
`CAPTIVO_ID_ISSUER` and `CAPTIVO_ID_SERVICE_SECRET`, or for a tenant an
operator created by hand (no organisation). A workspace created for a Captivo
ID organisation (self-service sign-up) reports its plan right after creation.

### Plan report reconcile

A report sent only at the moment of a change is lost when it fails, and never
happens for a workspace whose plan was set before reports existed. So the
state of each linked workspace's report is kept on its `Tenant` row
(`planReportGeneration`, `planReportSentGeneration`, `planReportState`
(`queued` / `sent` / `failed`, null when never queued), `planReportAttempts`,
`planReportNextAt`, `planReportSentAt`, `planReportError`), and:

- A trigger (`trg_tenant_plan_report_queue`, `prisma/rls/bootstrap.sql` §9)
  queues the report and raises the generation whenever `plan`, `limits` or
  `captivoOrgId` actually change on a linked workspace, including its creation.
- `POST /api/cron/plan-reports` (Bearer `CRON_SECRET`, hourly on the hosted
  service) sends, at most 200 per pass and for at most 8 minutes, every linked
  workspace that is not deleted and whose report was never queued, is queued
  or failed and due, or was last sent more than 24 hours ago
  (`platform_plan_report_due`). A success is recorded only for the generation
  that was sent (`platform_plan_report_sent`); if a newer change raised it in
  the meantime, the row is queued again. A failure backs off 5 minutes,
  doubling, capped at one day, and is never given up
  (`platform_plan_report_failed`); the stored reason is `http-<status>` or
  `unreachable`, never a response body. Each pass logs one line,
  `plan reports to Captivo ID reconciled: candidates=… sent=… failed=… deferred=…`.
  The service secret is never logged.
- The PUT replaces the entitlement, so a repeated report is harmless; the job
  is a no-op on a self-hosted install (`skipped: single_tenant`) and without
  Captivo ID configured (`skipped: not_configured`). Its heartbeat is the
  platform workspace's `plan-reports` `CronRun`.

The hosted stack's scheduler (`deploy-saas/cron/scheduler.sh`, kept on the host)
must call it hourly, inside the existing hourly branch:

```sh
  if [ $((i % 12)) -eq 0 ]; then
    hit access-reviews
    hit plan-reports
  fi
```

## Where the numbers come from

- **Scheduler heartbeat**: the newest `site-health` `CronRun` in any workspace.
  Stale after 20 minutes (the job runs every 5). A dead scheduler is one red
  platform alert, not one per tenant.
- **Platform ops job**: the platform workspace's `platform-ops` run; amber after 26 hours.
- **Sessions chart**: `platform_sign_ins_hourly()`, the `auth.sign_in` admin
  events per hour over the last 24 hours (every sign-in path writes one, and the
  row outlives the session). The summary cell "Sessions · 24h" is still the
  number of sign-ins that are still open and were used in the last 24 hours (`Session.lastSeenAt`).
- **Alerts** (`deriveAlerts` in `src/lib/platform/overview.ts`): scheduler down,
  platform ops late, DNS/TLS problems and certificates under 14 days, a tenant's
  jobs stale or a daily job past its window, connectors offline (named, with
  how long, from `platform_offline_connectors()`), suspended and deleted tenants.
  The status is red when any alert is an action alert, amber when any alert
  other than a deletion notice is open, green otherwise.
- **DNS / TLS**: probed live from the manager (DNS lookup, then a TLS handshake
  with SNI), cached a minute per tenant. Pages probe between two short database
  scopes, never inside one. "Probe now" clears the cache and probes every active
  tenant again; it can be pressed once every 15 seconds. The certificate bar is
  the share of the served certificate's own lifetime still ahead (amber under
  30 days, red under 7).
- **NO PASSKEY**: the operator has no row in `Passkey`.
- **Live feed and heartbeat**: the console polls `GET /api/platform/live` every
  20 seconds while the tab is visible (no DNS/TLS probing there).

## Confirmations

Suspend, Delete, End sessions (tenant and operator), Revoke invite and Remove
operator ask first in the console, and the server refuses the request without
the confirmation too: `confirm: true` in the body (400 `confirm_required`), and
for Delete the slug typed exactly (`confirmSlug`, 400 `confirm_mismatch`).
"End sessions" on your own row keeps the sign-in you are using.

## Invites

Invite tokens are stored hashed, so an existing invite's link cannot be shown
again. "Copy new link" replaces the invite with a new one for the same person
and copies its link; the old link stops working. Both that and Revoke leave an
invite that was accepted meanwhile alone (409).

## Limits

- Find a user: at least 2 characters, at most 30 searches a minute per
  operator, 100 results, the text matched literally.
- Activity: 50, 100 or 250 rows; the CSV holds up to 5,000 rows with the same
  filters, every cell formula-guarded (`csvEscape`), at most 10 exports a
  minute per operator, and each export is audited (`platform.activity.export`).
- The sidebar lists the 8 most recently active tenants and links to Tenants.

## Not shown

Background jobs record when they last ran, not whether they failed, so a job is
shown on time, late (amber) or never; there is no "failed" state.
