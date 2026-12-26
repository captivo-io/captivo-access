# Install Captivo Access — a complete, worked walkthrough

> **Documentation has moved to captivo.io.** This file stays for readers on GitHub, but [the maintained version of this walkthrough](https://captivo.io/en/docs/access-self-hosted) is the one that is kept current, in English and Turkish, for both Cloud and self-hosted installs.  
> **Türkçe:** [bu rehberin güncel sürümü](https://captivo.io/dokumanlar/access-kendi-sunucunuzda).

This guide takes you from a **bare server** to a **working deployment with your
first vendor connected to an internal app**, step by step, with a single running
example you can follow line by line.

It's the long-form companion to [`deploy/README.md`](../deploy/README.md) (the
production reference) — this file is the linear "do these things in order"
version. If you just want a 5-minute local taste with no DNS, see
[`docs/quickstart.md`](quickstart.md) instead.

> **In a hurry?** Once DNS points `manager.<domain>`, `connect.<domain>`, and
> `*.<domain>` at your host, the whole stack is one command:
> `cd deploy && ./setup.sh <your-domain>` (it generates `.env` + secrets and runs
> `docker compose up -d`). This walkthrough explains every piece that command sets up.

> **The example used throughout.** Substitute your own values everywhere you see
> these:
>
> | Thing | Example value |
> |---|---|
> | Registered domain | `acme.com` |
> | Access subdomain (where everything lives) | `access.acme.com` |
> | Server public IP | `203.0.113.10` |
> | An internal app to publish | a wiki at `http://10.0.5.20:8080` |
> | Its public hostname | `wiki.access.acme.com` |
> | The vendor you'll invite | Dana (`dana@contractor.example`) |
>
> Your internal network (where the connector runs) is `10.0.5.0/24` in the example.

At the end, Dana opens `https://wiki.access.acme.com` in a browser, signs in with
a passkey, and reaches your internal wiki — **without a VPN and without any
inbound port open on your network.**

---

## What you'll set up (the whole picture in one breath)

Four containers on one public server (the **Manager** console, a Go **data-plane**,
**Postgres**, and **Caddy** for automatic HTTPS), plus a small **connector** you
run *inside* your own network. The connector dials **out** to the data-plane, so
your network needs no inbound firewall hole. Vendors hit
`https://<app>.access.acme.com`, authenticate with a passkey at the Manager, and
the data-plane streams allowed requests through the tunnel to the connector,
which reaches the internal app.

---

## Step 1 — Get a server and open the right ports

You need a Linux host (Ubuntu 22.04+ in this guide) with a **public IP** and
**ports 80 and 443 reachable from the internet** (Let's Encrypt validates certs
over these).

```bash
# On the server, as root or with sudo:
apt update && apt -y upgrade

# Allow SSH + HTTP + HTTPS through the firewall (if you use ufw):
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
ufw status
```

Nothing else needs to be open inbound. (The connector, later, runs elsewhere and
needs only outbound access.)

## Step 2 — Install Docker + Docker Compose v2

```bash
curl -fsSL https://get.docker.com | sh
docker version          # confirm the engine is running
docker compose version  # must be v2 (the "compose" subcommand, not docker-compose)
```

## Step 3 — Point DNS at the server

Add **three records** in your DNS provider, all pointing at the server's public
IP. The third is a **wildcard** — one record that covers every current and future
vendor app, so you never touch DNS again per app.

| Type | Name | Value |
|---|---|---|
| A | `manager.access` | `203.0.113.10` |
| A | `connect.access` | `203.0.113.10` |
| A | `*.access` | `203.0.113.10` |

(Most providers let you enter the name relative to the zone. If yours wants the
full name, use `manager.access.acme.com`, `connect.access.acme.com`,
`*.access.acme.com`.)

**No certificate/API token is needed for DNS.** A wildcard *DNS record* is not the
same as a wildcard *certificate* — the record just says "where," and Caddy issues
each app's certificate automatically later (see Step 8). Any DNS provider works,
including registrars whose certificate API is locked down.

> Wait a few minutes and confirm the records resolve before continuing:
> ```bash
> dig +short manager.access.acme.com     # → 203.0.113.10
> dig +short anything.access.acme.com     # → 203.0.113.10  (proves the wildcard)
> ```

## Step 4 — Get the deploy files and fill in `.env`

On the server:

```bash
git clone https://github.com/captivo-io/captivo-access.git
cd captivo-access/deploy
cp .env.prod.example .env
```

Generate five secrets — run this once per secret and paste each into `.env`:

```bash
openssl rand -hex 32
```

Now edit `.env`. Every variable, with an example value:

| Variable | Example | What it is |
|---|---|---|
| `ACCESS_DOMAIN` | `access.acme.com` | The base domain everything is served under. |
| `COOKIE_DOMAIN` | `.access.acme.com` | **Leading dot** — lets the login cookie from the Manager also work on every `<app>.access.acme.com`. Get this wrong and vendors log in but bounce back to login on the app. |
| `MANAGER_PUBLIC_URL` | `https://manager.access.acme.com` | The Manager's public URL: the exact address (scheme, host and port) people open the console at. Sign-in, saving and browser sessions are accepted from this address only, also behind your own reverse proxy. |
| `WEBAUTHN_RP_ID` | `access.acme.com` | Passkey Relying-Party ID. Use the **bare** `ACCESS_DOMAIN` (not `manager.`), so passkeys are valid across the whole domain. Must match the host the browser uses, or passkey setup/login fails. |
| `POSTGRES_PASSWORD` | `<openssl rand -hex 32>` | Database password. |
| `SESSION_SECRET` | `<openssl rand -hex 32>` | Signs session tokens. |
| `ENCRYPTION_KEY` | `<openssl rand -hex 32>` | Encrypts TOTP recovery secrets (AES-256-GCM). |
| `DATAPLANE_SECRET` | `<openssl rand -hex 32>` | Shared secret between Manager and data-plane. |
| `CRON_SECRET` | `<openssl rand -hex 32>` | Authorizes the cron endpoints (Step 12). |
| `AUDIT_RETENTION_DAYS` | `730` | Initial audit-log retention (days). Also editable later on the **Policy** page. |

> **Most operational settings are now managed from the console** (Policy page),
> not the environment: audit-log retention, session-recording retention, the
> recording-consent gate, the notification webhook, invitation-link lifetime,
> the source-IP allowlist, the maximum grant duration, and session limits. The
> matching env vars (`AUDIT_RETENTION_DAYS`, `INVITE_TTL_HOURS`,
> `NOTIFICATION_WEBHOOK_URL`, `RECORDING_CONSENT_REQUIRED`, `SESSION_TTL_HOURS`)
> still work as the initial default, but the value set in the UI always wins —
> so you don't need to set them here.

Leave the optional/commented ones (`DNS_API_TOKEN`, `CADDY_DNS_MODULE`,
`RECORDING_ENABLED` (Pro session recording — gates the per-Resource "Record
sessions" toggle), `NATIVE_GATEWAY` (Pro remote-desktop gateway — gates the
"Remote session" (RDP/SSH/VNC) Resource type; `captivo-guacd` is bundled with
every connector, this makes it usable), `VAULT_ENABLED` (Pro credential vault —
stores per-Resource RDP/SSH/VNC logins, injected server-side; required for
remote-session logins), `ISOLATED_ENABLED` (Pro isolated browser — gates the
"Isolated browser" Resource type; the `captivo-kasm` (KasmVNC) container is bundled
with every gateway connector and reverse-proxied at `/kasm-tunnel`, so host-nginx
deployments must route `/kasm-tunnel` (and `/kasm-tunnel/`) and `/kasm-view` (and
`/kasm-view/`, the admin live-watch relay) to the data-plane like `/guac-tunnel`
(and `/remoteDesktopGateway/`, the RD Gateway for native RDP clients, with WebSocket
upgrades and a long read timeout; and `/k8s/`, the Kubernetes API for the user's own
kubectl, with upgrades, response buffering off and no request body limit),
and if you set the connector's `ALLOWED_TARGETS` it must include
`captivo-kasm:6901` and `captivo-kasm:7900`; from 2.111.0 it must also hold the
RDP/SSH/VNC servers people open in the browser, and `captivo-guacd:4822` is no
longer needed in it),
`ISOLATED_VIEWER_HOST` (off by default; `1` serves the isolated browser on
`view.<ACCESS_DOMAIN>` instead of the console's host, see
[deploy/README.md](../deploy/README.md#isolated-browser-on-its-own-host-name)),
`CONNECTOR_TUNNEL_URL` (overrides the default
`wss://connect.<ACCESS_DOMAIN>` endpoint)) alone unless you know you need them. `DNS_API_TOKEN` is **only** for the large-scale wildcard-certificate escape
hatch — you do not need it for a normal install.

The four Pro capability flags (`RECORDING_ENABLED`, `NATIVE_GATEWAY`,
`VAULT_ENABLED`, `ISOLATED_ENABLED`) are **on by default** — leaving them
commented keeps the features enabled; set one to `0` only to disable it.

**Never commit `.env`.** It holds every secret.


## Where session recordings are stored

Recordings — screen streams, keystroke logs, isolated-browser video — are written to
the **connector's own disk**, on the machine inside your network, encrypted with a key
the connector generates on first start. The control plane never receives the content
and cannot decrypt it. Search runs on the connector too, so nothing has to leave to
find a command.

Four consequences, and none of them are optional reading:

1. **Back up the connector's volume.** Nobody else has a copy — not us — unless the
   connector's group keeps copies of recordings on its other members (see *Keeping
   copies of recordings* in `how-it-works.md`), which protects against a member going
   down, not against losing the site. If the volume
   is lost and no copy exists, the recordings are gone permanently.
2. **Back up `/data/recording.key` with it.** The recordings cannot be read without
   that file, and it cannot be reissued or recovered. See
   [backing up a connector](#backing-up-a-connector).
3. **A recording is searchable and playable only while its connector is online** (or,
   when its group keeps copies, while a member holding a copy is). When
   a connector is offline the console says an answer is incomplete rather than
   pretending nothing matched.
4. **An erasure completes when the connector next connects** (with copies, when every
   connector holding one has). Asking the console to
   delete a recording records the request immediately; the content goes when the
   connector confirms, and the recording stays marked pending until then.

The connector warns in its log at start-up if the recording directory is not on a
mounted volume, because that means a `docker rm` would destroy every recording.

### What the connector does with a recording after the session

As soon as a session ends, the connector works on its recording (the service tells
it the recording is complete; if that word is lost, it starts once the recording has
been quiet for five minutes), one at a time and at low CPU priority:

- **RDP and VNC sessions become video.** The screen stream is turned into a VP9 WebM,
  which starts at once and seeks anywhere in the console, and takes a fraction of the
  disk (measured on real sessions: 169 MB to 1.4 MB for 12 minutes, 28 MB to 1.4 MB
  for a dense minute). Until the video is in, the console says it is being prepared
  and plays the recording as it is, then switches over. The original stream is removed
  an hour after the console has recorded that the video is there; the keystroke
  timeline is kept. A video that is
  not as long as the recording, or not smaller, is discarded and the stream kept.
  Converting takes one CPU core for roughly a sixth of the session's length
  (measured: 105 s for a 12-minute session) and about 300 MB of memory while it runs.
- **SSH and telnet sessions stay as they are**, compressed: they are small, and a video
  of a terminal would be larger.
- **Everything else is compressed** (web-app recordings, keystrokes, recordings made
  before this existed).
- **An isolated-browser video cut off before its session closed** (a restart in the
  middle of a session) is rewritten with its length and seek index, so it can be
  seeked like any other.

The working copy of a recording lives briefly in the connector container's `/tmp`
and is deleted as soon as the result is stored. The recording's age is not changed,
so the retention window still counts from the session.

### Backing up a connector

The console has the same commands under **Connectors → Backup & restore**. Run them
on each connector's host.

The connector's data volume, `access_connector_data`, holds:

| File | What it opens | If it is lost |
|---|---|---|
| `recording.key` | every recording on this connector | its recordings can never be played again |
| `vault.key` | the remote-desktop passwords saved for its resources (sealed to this connector) | each of those passwords has to be entered again |
| `vault-mlkem.key` | the same passwords, with `vault.key` (the post-quantum half of the seal, from 2.97.0) | each of those passwords has to be entered again |
| `recordings/` | — (the recordings themselves, encrypted) | they are gone |
| `token` | the connector's sign-in to the service | nothing: **Re-pair** issues a new one |

None of the keys exists anywhere else — not with the service either. That is what keeps
the service from reading your recordings and passwords, and it is why the backup is
yours to make.

**1. The keys** (once, and again after replacing a connector):

```bash
mkdir -p captivo-connector-keys && chmod 700 captivo-connector-keys \
  && docker cp access-connector:/data/recording.key captivo-connector-keys/ \
  && { docker cp access-connector:/data/vault.key captivo-connector-keys/ 2>/dev/null \
       || echo "no vault.key yet: update the connector, then back up again"; } \
  && { docker cp access-connector:/data/vault-mlkem.key captivo-connector-keys/ 2>/dev/null \
       || echo "no vault-mlkem.key yet: update the connector to 2.97.0, then back up again"; } \
  && chmod 600 captivo-connector-keys/*.key && ls -l captivo-connector-keys
```

Keep `captivo-connector-keys/` away from the host — a password manager or an
encrypted vault. Treat it like the recordings themselves: whoever holds both can
read them.

**2. The recordings** (optional, on your usual backup schedule) — one archive of the
volume without the token:

```bash
docker run --rm --user 0 --entrypoint tar \
  -v access_connector_data:/data:ro ghcr.io/captivo-io/captivo-access-connector:latest \
  -czf - -C /data --exclude=./token . > captivo-connector-$(date +%F).tar.gz
```

**Restoring.** On a new host, restore **before** the first install or re-pair: a
connector that starts without its keys generates new ones, and anything it records
with those cannot be read once the old keys are back. From the folder holding the
backup:

```bash
# keys only
docker stop access-connector >/dev/null 2>&1
docker run --rm --user 0 --entrypoint sh \
  -v access_connector_data:/data -v "$PWD/captivo-connector-keys":/backup:ro \
  ghcr.io/captivo-io/captivo-access-connector:latest \
  -c 'cp /backup/*.key /data/ && chown 10001:10001 /data/*.key && chmod 600 /data/*.key'
docker start access-connector >/dev/null 2>&1 || true

# or keys and recordings
docker stop access-connector >/dev/null 2>&1
docker run --rm --user 0 --entrypoint sh \
  -v access_connector_data:/data -v "$PWD":/backup:ro \
  ghcr.io/captivo-io/captivo-access-connector:latest \
  -c 'tar -xzf /backup/captivo-connector-YYYY-MM-DD.tar.gz -C /data && chown -R 10001:10001 /data'
docker start access-connector >/dev/null 2>&1 || true
```

Then use **Re-pair** on the Connectors page to sign the connector in (the token was
not in the backup). Re-pair keeps the volume: it deletes only the token.

## Step 5 — Bring the stack up

```bash
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps      # all services "running"/"healthy"
docker compose -f docker-compose.prod.yml logs -f caddy   # watch the first cert issue
```

Caddy fetches the `manager.access.acme.com` and `connect.access.acme.com`
certificates automatically over HTTP-01 (that's why ports 80/443 must be open).
Give it a minute; `Ctrl-C` out of the logs once you see certificates obtained.

## Step 6 — Schema migration (automatic)

You don't run anything here. The stack includes a one-shot `access-migrate`
service that pushes the Prisma schema to Postgres automatically every time you
`up -d` (Step 5), before the Manager starts. It's idempotent — a no-op when the
schema is already in sync — and refuses any destructive change, so it can't
silently drop data. If it ever fails, the Manager won't start; check
`docker compose -f docker-compose.prod.yml logs access-migrate`.

## Step 7 — Create the first admin

Open **`https://manager.access.acme.com/setup`**, enter the **set-up code** and
register the first account with a **passkey** (Touch ID / Windows Hello / a
security key). This account becomes the `ADMIN`. There is no default/seed account.

The set-up code shows that you are the person who runs the server, so nobody who
finds the address first can take the installation. `setup.sh` prints it at the end.
It is also written to the manager's log each time the page is opened:
`docker logs access-manager | grep set-up`. It is asked for only until the first
account exists.

> Passkey fails with "Something went wrong"? See
> [Troubleshooting](#troubleshooting) — it's almost always `WEBAUTHN_RP_ID` not
> matching the host in your browser's address bar.

## Step 8 — Verify DNS + TLS from the console

In the console, open **Custom domain** (under Infrastructure). It shows the exact
wildcard record for your domain and your server's IP, and a **Verify DNS** button.
Click it — a green result means the wildcard record is live and new apps will get
HTTPS automatically. (If it's red, fix the `*.access.acme.com` record from Step 3
and retry; DNS can take a few minutes.)

There's nothing to configure for per-app TLS: the shipped Caddy uses **On-Demand
TLS** — the first time a browser hits `wiki.access.acme.com`, Caddy asks the
Manager "is this a real Resource?" and, if yes, issues that app's certificate over
HTTP-01 and caches it. No token, no per-app setup.

## Step 9 — Enroll a connector (inside your network)

The connector is the piece that runs **inside** your network and reaches the
internal app. It only dials outward — no inbound port.

1. In the console: **Connectors → Add connector**. The Manager shows a ready-to-run
   command with your `MANAGER_URL`, `DATAPLANE_URL`, and a one-time `PAIR_CODE`
   already filled in. **Copy it.**
2. On a machine inside `10.0.5.0/24` that can reach the wiki, run that command.

   The console's command is a single line that installs three containers on a
   private Docker network — one command, nothing else to install:

   - **`access-connector`** — the outbound connector agent. Its token lives in the
     `access_connector_data` volume, so it reconnects after restarts without the
     pairing code.
   - **`captivo-guacd`** — the session engine for recorded remote-desktop
     resources (RDP/SSH/VNC).
   - **`captivo-kasm`** — the isolated-browser engine (KasmVNC) for isolated-browser
     resources.
   - **`captivo-updater`** — lets the console update the connector and remove it
     from the host (see [Updating a connector from the console](#updating-a-connector-from-the-console)).
     Untick **Allow updates and removal from this console** above the command to
     leave it out.

   Every connector is gateway- and isolated-capable out of the box — there is no
   separate mode to toggle. A simplified view of the connector container itself
   (the console's real command is longer and also starts the two engines above):

   ```bash
   docker run -d \
     --name access-connector --restart unless-stopped \
     --hostname "$(hostname)" \
     -e HOST_IP="$(hostname -I 2>/dev/null)" \
     -e HOST_OS="$(sed -n s/^PRETTY_NAME=//p /etc/os-release 2>/dev/null)" \
     -e MANAGER_URL=https://manager.access.acme.com \
     -e DATAPLANE_URL=wss://connect.access.acme.com \
     -e PAIR_CODE=<one-time code from the console> \
     -v access_connector_data:/data \
     ghcr.io/captivo-io/captivo-access-connector:latest
   ```

   The `--hostname`, `HOST_IP` and `HOST_OS` lines are optional: they let the
   Connectors page show the host's name, address and operating system, which a
   container cannot see for itself.

   > **Always copy the full command from the console** rather than hand-writing it
   > — it comes pre-filled with your URLs and pairing code and also starts the
   > guacd + KasmVNC engines. Optionally add `-e ALLOWED_TARGETS=10.0.5.0/24` to
   > the connector to hard-limit what it may ever reach: web apps, databases,
   > clusters, and from 2.111.0 also the servers opened as a remote desktop or
   > SSH session in the browser. For more on recorded
   > remote-desktop sessions, see
   > [remote-desktop gateway](../deploy/README.md#recorded-rdpsshvnc-native-remote-desktop-gateway).
   **No Docker on the host?** The same dialog has **Linux service** and **Windows
   service** tabs: a command that downloads the connector for this release from the
   project's GitHub release, checks it against the release's `SHA256SUMS` and
   installs it as a systemd unit or a Windows service (details in
   [Connectors without Docker](how-it-works.md#connectors-without-docker-windows-and-linux-services)).
   Such a connector serves web apps, databases, Kubernetes clusters and TCP
   tunnels; remote desktops, SSH in the browser and isolated browsers need the
   Docker install above, which brings their engines.
3. Back in the console, the connector flips to **Online** within a few seconds.

## Step 10 — Publish your first app as a Resource

In the console: **Resources → Add resource**.

- **Name:** `Internal Wiki`
- **Hostname:** `wiki.access.acme.com` (a subdomain under your wildcard — no new
  DNS needed)
- **Internal address:** `http://10.0.5.20:8080` (the address the *connector*
  reaches, not the browser)
- **Connector:** the one you enrolled in Step 9

Save. That's the entire per-app setup — no DNS record, no certificate, no Caddy
edit. The first visit to `wiki.access.acme.com` self-provisions its TLS cert.

## Step 11 — Give a vendor access

1. **Invite the vendor.** People → Invites → invite `dana@contractor.example` with
   role **Vendor** (external supplier) or **Staff** (your own employee — same
   access, different label; see [Roles](#roles)). If SMTP is configured
   (**Email** page), Dana gets the invite by mail; otherwise copy the one-time
   invite link and send it yourself.
2. **Grant access.** Grants → New grant → user Dana, resource `Internal Wiki`.
   Optionally time-box it (start/end), require approval, or attach a weekly
   schedule. Leave the window empty for permanent access.
3. **Dana enrolls + connects.** Dana opens the invite link, registers a passkey,
   then opens `https://wiki.access.acme.com` — signs in once at the Manager and
   lands on your internal wiki. Every request is checked against the grant and
   recorded in the audit log.

Done — your first vendor is reaching an internal app with no VPN and no inbound
port on your network.

## Roles

Assign the least privilege that fits. Roles govern the **admin console** only —
reaching an app is always controlled by grants, independent of role (any role,
including Admin, connects only where it's been granted).

| Role | Can do | Typical use |
|---|---|---|
| **Admin** | Everything: connectors, resources, users, invites, email, sessions, grants, audit | The operator(s) running the deployment |
| **Operator** | Approve/deny/revoke/create grants + view the console | Day-to-day access approvers, help desk |
| **Auditor** | Read-only console: audit log (+ CSV), resources, grants — no changes | Compliance / security reviewers |
| **Staff** | Connect-only (like Vendor), internal identity | Your own employees needing app access |
| **Vendor** | Connect-only | External suppliers |

Staff vs Vendor is the same access with a distinct identity — the difference shows
up in the audit log (alongside the Company column) so you can tell internal from
external access at a glance.

## Step 12 — Schedule the maintenance jobs (cron)

Scheduling is **automatic**: the `access-cron` container in the Compose stack POSTs
the four cron endpoints on the internal network with the `CRON_SECRET` bearer
token (`site-health` every 5 minutes; `audit-retention`, `recording-retention`,
and `audit-anchor` once a day). `./setup.sh` and `docker compose … up -d` start it
for you — no host crontab required. Watch it with `docker logs access-cron`.

If you run the Manager outside the provided `docker-compose.prod.yml`, trigger the
same endpoints yourself from the host's cron, POSTing
`https://manager.<your-domain>/api/cron/<name>` with the `CRON_SECRET` bearer token.

Resource-health records reachability and raises an in-console notification (and an
optional `NOTIFICATION_WEBHOOK_URL` alert) when a Resource goes up or down.
Audit-retention deletes rows older than `AUDIT_RETENTION_DAYS` while preserving
the tamper-evident hash chain. Both fail closed without a valid `CRON_SECRET`.

## Updating

```bash
cd captivo-access/deploy
git pull
# setup.sh pinned CAPTIVO_VERSION in .env, and that beats the compose default, so `git pull`
# alone stays on your current release. Move it to the release you want (see the release page):
sed -i 's/^CAPTIVO_VERSION=.*/CAPTIVO_VERSION=<release>/' .env   # or add the line if .env has none
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d

# Reclaim the disk the replaced images were using. AFTER `up -d`, and `-a` is not
# optional: the compose file pins `:<version>`, so a replaced image keeps its tag
# and is never "dangling" -- a plain `docker image prune` reclaims nothing here.
# The label filter keeps this to Captivo Access images; the version you are running
# is never removed, the previous one is, so going back means pulling it again.
docker image prune -a -f --filter label=org.opencontainers.image.title=captivo-access
```

The schema is migrated automatically on `up -d` (the `access-migrate` service) —
nothing to run by hand. A migration that removes an old table first copies what
the current release still needs from it, and drops it only in the same
transaction as that copy. Example: the single-directory settings from before
2.92.0 become an entry under **Settings › Directory** (see *Directories* in
[how-it-works.md](how-it-works.md)). Take a database backup before updating
anyway. Going back to 2.92.0 or later afterwards keeps the directories (those
releases read the same tables). Going back to a release before 2.92.0 is not
supported: it would find no directory settings. Restore the backup instead. Connectors run on their own hosts and are **not** touched
by this command. Once the manager runs the new version, update each connector
from **Connectors → Update now** (below), or run the command the console shows on
the connector's host (the token in `/data` persists, so no re-enrollment). The
console's **Updates** page shows the exact commands when an update is available.

### Updating a connector from the console

A connector installed (or updated once) with the console's command since 2.41.0
has a small `captivo-updater` container beside it. It is the only container on the
host with access to Docker (`/var/run/docker.sock`), and it is built so that this
matters as little as possible:

- **It takes nothing from the network.** Its container has no network at all. The
  connector writes a request into a shared volume (`captivo_hostctl`); the most a
  request can say is "update to version X.Y.Z" or "remove the connector". Image
  names and the commands it runs are fixed in the updater image itself, and its
  script is generated from the same code as the install command. Besides reading
  release signatures (below), the one other thing it does is read the host's own address every ten minutes, from a short-lived
  container on the host network that only asks the kernel which address it would use
  to reach the network and sends nothing, so the connector page shows the address the
  machine has now.
- **Nothing changes until everything is downloaded and its signature checked.**
  Every image must carry Captivo's release signature for that image and version,
  checked against the key built into the updater
  ([RELEASE-SIGNING.md](RELEASE-SIGNING.md)); the containers are then started from
  exactly the signed images. If an image can't be pulled, or its signature can't be
  read or doesn't match, the host is left as it was and the console says why.
  Signatures are read from `ghcr.io` by a short-lived container on the host network
  that has no access to Docker or to any volume, through the proxy set for the
  host's Docker. A proxy that needs a password can't be used for this, and images
  loaded by hand (`docker load`) have no signature to read: update such a host with
  the console's command, and check the images first with
  `scripts/release/verify-image.sh`. An updater checks signatures from 2.109.0 on, so
  the update that brings 2.109.0 is still made by the older one.
- **Your own settings stay.** Every setting you added to the connector container
  (`ALLOWED_TARGETS`, a proxy, `LOG_LEVEL`) is carried over to the new one. If
  they can't be read, the update stops and the running connector is left alone.
  Updates before 2.111.0 dropped them: if you ever set `ALLOWED_TARGETS`, check that
  it is still there (`docker exec access-connector printenv ALLOWED_TARGETS`).
- **It never installs an older version** than the one that runs.
- **It goes back by itself.** The images the host ran before are kept as
  `:rollback`. If the new connector has not connected within 4 minutes, the updater
  recreates the containers from them and the console shows *Rolled back*.
- **You choose when.** *Now* ends the sessions running through the connector for
  about a minute; *When nobody is connected* waits until no tunnel has been open
  for 30 seconds, and can be cancelled until then.

**Remove from host** (the connector's menu, or its Settings tab) uses the same
updater to remove the connector, guacd, KasmVNC, their networks and volumes and
the updater itself, then revokes the connector. The recordings and the keys that
open them stay on the host (in `access_connector_data`) unless you tick the box
to delete them too.

If your policy forbids a container with Docker access, untick **Allow updates and
removal from this console** when you copy the install, re-pair or update command:
the command then removes an updater a previous command installed, and you run each
update on the host yourself. A rootless Docker (or one whose socket is elsewhere)
shows *The updater can't reach Docker*; use the command there too.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Passkey setup/login fails ("Something went wrong") at `/setup` | `WEBAUTHN_RP_ID` doesn't match the host in the browser | Set `WEBAUTHN_RP_ID=access.acme.com` (the bare access domain), restart the manager, retry. It must be equal to, or a parent of, the host you actually open. |
| Passkey sign-in or saving fails with `cross_site`, or a browser session doesn't open | The console is open at another address than `MANAGER_PUBLIC_URL` | Open the console at that address, or correct `MANAGER_PUBLIC_URL` in `.env` (scheme, host and port as in the address bar) and run `docker compose up -d`. |
| An app hostname shows a TLS/certificate error | Wildcard `*.access` A record missing, or the hostname isn't a configured Resource | Run **Custom domain → Verify DNS** in the console. Confirm the Resource exists (Caddy only issues certs for real Resources). Fresh DNS can take a few minutes. |
| New connector stays **Offline** | Wrong `DATAPLANE_URL` (must be `wss://connect.…`, not `ws://`), or the machine can't reach the internet outbound | Re-copy the exact command from the console; verify the connector host can reach `connect.access.acme.com:443` outbound; check `docker logs access-connector`. |
| Opening an app returns **502** | Connector can't reach the Resource's internal address, or `ALLOWED_TARGETS` blocks it | Check the internal address is what the *connector* can reach (`http://10.0.5.20:8080`); if `ALLOWED_TARGETS` is set, ensure the target is inside it; confirm the app is up from the connector's host. |
| Vendor logs in but the app bounces back to login | `COOKIE_DOMAIN` wrong | It must be the **leading-dot** form `.access.acme.com`, restart the manager. |
| Invite emails don't arrive | SMTP not configured/enabled | Configure it on the **Email** page (and tick *Enabled*). Until then, copy the one-time invite link from the Invites screen and send it manually. |
| `access-migrate` fails / Manager won't start | Wrong `POSTGRES_PASSWORD`, Postgres unhealthy, or a destructive schema change | Check `docker compose -f docker-compose.prod.yml logs access-migrate`; ensure `access-postgres` is healthy and `POSTGRES_PASSWORD` matches `.env`. A refused destructive change is intentional (no data loss). |

## Where to go deeper

- [`deploy/README.md`](../deploy/README.md) — production reference: architecture,
  the DNS-01 single-wildcard-certificate **escape hatch** for very large
  deployments, and provider-delegation recipes (deSEC / Cloudflare).
- [`connector/README.md`](../connector/README.md) — connector environment
  variables, `ALLOWED_TARGETS`, and building from source.
- [`deploy/README.md`](../deploy/README.md#recorded-rdpsshvnc-native-remote-desktop-gateway)
  — the native remote-desktop gateway (bundled with the connector) for recorded
  RDP/SSH/VNC access.
- [`docs/how-it-works.md`](how-it-works.md) — the journey of a single request, in
  plain terms.
- [`docs/log-forwarding.md`](log-forwarding.md) — sending the audit log to a SIEM
  over syslog (through a connector) or HTTPS.
- [`docs/quickstart.md`](quickstart.md) — a zero-DNS local demo in ~5 minutes.
