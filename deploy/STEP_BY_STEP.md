# ThinkPad deploy — step by step

End-to-end runbook to get **CommunityEngager** running on the ThinkPad and open the **admin UI from your laptop**.

Companion docs:

- Layout / deep reference: [`README.md`](./README.md)
- Per-release checklist: [`CHECKLIST.md`](./CHECKLIST.md)
- Smoke table: [`SMOKE.md`](./SMOKE.md)

Keep `REDDIT_DRY_RUN=true` until you deliberately go live.

---

## What you will run

| Process | Role |
|---------|------|
| **Ops daemon** (`pnpm scheduler` / `run-scheduler.js`) | Long-lived: cadence + post_watch schedules, Telegram idle ops (`/status`, `/engage`, …), HITL via Telegram |
| **Admin UI** (`relay-os-admin.service`) | Operator GUI on `:8787` — prefer Caddy alias `http://admin.hsv` ([`CADDY.md`](./CADDY.md)) |
| **VoltMem sidecar** (Docker) | Memory HTTP API on `127.0.0.1:8080` — alias `http://mem.hsv/ui/` via Caddy |
| **Optional timer** (`relay-os.timer`) | Legacy one-shot morning `run-dev.js` — skip if the ops daemon owns cadence |

---

## 0. Prerequisites (laptop)

- [ ] SSH access to the ThinkPad (dogfood host = `home-thinkpad`; alias often `ssh-hsv` → `ssh richard@home-thinkpad`)
- [ ] Repo remote the ThinkPad can `git pull` (changes pushed)
- [ ] Telegram bot token + your numeric user id (BotFather; no `/setcommands` needed — daemon registers `/` via API)

```bash
# From laptop — sanity
ssh richard@home-thinkpad 'hostname && whoami && node -v'
# or: ssh-hsv 'hostname && whoami && node -v'
```

Need Node **≥ 22** on the ThinkPad (`nvm` / apt / nodesource). systemd must use an **absolute** `node` path (not nvm shims).

---

## 1. First-time trees (skip if `/opt/relay-os` already exists)

On the **ThinkPad**:

```bash
sudo mkdir -p /opt/voltmem/{env,data,deploy,logs}
sudo mkdir -p /opt/relay-os/{app,env,data/action-store,data/jobs,data/cookies/reddit,deploy,logs}
sudo chown -R "$USER:$USER" /opt/voltmem /opt/relay-os
chmod 700 /opt/relay-os/env /opt/relay-os/data/cookies
```

Clone (or reuse existing app tree):

```bash
git clone <relay-os-url> /opt/relay-os/app
# or: cd /opt/relay-os/app && git remote -v
```

---

## 2. Pull + build

On the **ThinkPad**:

```bash
cd /opt/relay-os/app
git pull
pnpm install
pnpm --filter @relay/apps-community-engager... build
```

Chromium (first time, or after Playwright bumps). Needs **Playwright ≥ 1.61** for Ubuntu 26.04 (this repo pins `^1.61.0`):

```bash
pnpm --filter @relay/engines-browser exec playwright install chromium
pnpm --filter @relay/engines-browser exec playwright install-deps chromium
```

If you somehow still see `does not support chromium on ubuntu26.04-x64`, confirm `pnpm why playwright` shows ≥ 1.61, then reinstall — do **not** need `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE` on current main.

- [ ] Build finishes without errors
- [ ] `apps/community-engager/dist/host/run-scheduler.js` exists

---

## 3. Env file

```bash
# First time only:
cp /opt/relay-os/app/deploy/community.env.example \
   /opt/relay-os/env/community.env
chmod 600 /opt/relay-os/env/community.env

# Updates: merge, do not overwrite secrets
diff -u /opt/relay-os/env/community.env \
        /opt/relay-os/app/deploy/community.env.example | less
```

Minimum keys for this deploy:

```bash
FEEDBACK_ADAPTER=telegram
TELEGRAM_BOT_TOKEN=...
TELEGRAM_ALLOWLIST_USER_ID=...   # your numeric id

REDDIT_DATA_DIR=/opt/relay-os/data
REDDIT_COOKIE_DIR=/opt/relay-os/data/cookies/reddit
ACTION_STORE_PATH=/opt/relay-os/data/action-store/actions.json
JOBS_DIR=/opt/relay-os/data/jobs
COMMUNITY_RUNS_DIR=/opt/relay-os/logs/runs

REDDIT_DRY_RUN=true
COMMUNITY_POST_MODE=manual
# Read-only scout (optional): set REDDITAPIS_API_KEY — auto SCOUT_SOURCE skips browser first
# REDDITAPIS_API_KEY=
# SCOUT_SOURCE=auto
REDDIT_BROWSER_HEADLESS=true
# leave REDDIT_INTERSTITIAL_HITL unset for unattended

DECIDE_BACKEND=heuristic

VOLTMEM_URL=http://127.0.0.1:8080
VOLTMEM_API_KEY=...
VOLTMEM_TENANT_ID=relay-community
```

Optional admin port override (default **8787**):

```bash
# ACTION_STORE_ADMIN_PORT=8787
```

---

## 4. VoltMem sidecar

```bash
cd /opt/voltmem/deploy   # or your compose dir
docker compose ps
curl -s http://127.0.0.1:8080/health
# expect ok / healthy

# if down:
docker compose up -d
```

Domains mount (once): point compose at  
`/opt/relay-os/app/apps/community-engager/voltmem-domains.json`  
and set `VOLTMEM_DOMAINS_FILE=/domains/community.json` in sidecar env. Details: [`README.md`](./README.md).

- [ ] Health check OK
- [ ] `VOLTMEM_*` in `community.env` match the container

---

## 5. Ops daemon (recommended)

### 5a. Manual smoke (foreground)

```bash
cd /opt/relay-os/app
set -a && source /opt/relay-os/env/community.env && set +a
pnpm --filter @relay/apps-community-engager scheduler
```

Expect:

- Log: `Feedback adapter: telegram (idle → ops; / commands registered)`
- In Telegram: `/` picker shows ops commands; `/status` replies
- HITL cards still use Approve / Abort buttons

Ctrl+C when satisfied, then install systemd.

### 5b. systemd unit

```bash
which node   # e.g. /home/YOU/.nvm/versions/node/v22.22.3/bin/node
whoami
```

```bash
cd /opt/relay-os/app/deploy
cp relay-os-scheduler.service.example relay-os-scheduler.service
# Edit User=, Group=, HOME=, ExecStart= absolute node path
sudo cp relay-os-scheduler.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now relay-os-scheduler.service
journalctl -u relay-os-scheduler.service -f
```

If you previously used the **morning timer** (`relay-os.timer` → one-shot `run-dev.js`) and cadence now lives in the ops daemon, disable the timer to avoid double runs:

```bash
sudo systemctl disable --now relay-os.timer
```

---

## 6. Admin UI on your laptop (systemd + Tailscale)

Run admin as a system unit (same pattern as the ops daemon). Default bind is loopback; for MagicDNS access like VoltMem (`http://hsv:8080/ui/`), bind all interfaces on the ThinkPad and reach it only over Tailscale.

### 6a. On the ThinkPad — install admin unit

```bash
which node
whoami

cd /opt/relay-os/app/deploy
cp relay-os-admin.service.example relay-os-admin.service
# Edit User=, Group=, HOME=, ExecStart= absolute node path (same values as the scheduler unit)
sudo cp relay-os-admin.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now relay-os-admin.service
systemctl status relay-os-admin.service --no-pager
```

### 6b. Bind for Tailscale (recommended dogfood)

In `/opt/relay-os/env/community.env`:

```bash
ADMIN_HOST=0.0.0.0
# ACTION_STORE_ADMIN_PORT=8787   # optional; default 8787
```

```bash
sudo systemctl restart relay-os-admin.service
journalctl -u relay-os-admin.service -n 20 --no-pager
# expect: listening on http://0.0.0.0:8787
```

From the laptop (same Tailscale net as VoltMem):

**http://hsv:8787**  
(use your MagicDNS name if not `hsv`)

The UI has **no login** — same caution as VoltMem `/ui`: Tailscale-only, do not port-forward `8787` on the public router/LAN.

Verify listen:

```bash
ss -ltnp | grep 8787
# 0.0.0.0:8787  → reachable via hsv
# 127.0.0.1:8787 → Tailscale URL will fail; use SSH tunnel instead
```

### 6c. Loopback-only + SSH tunnel (stricter)

Omit `ADMIN_HOST` (or set `127.0.0.1`), then:

```bash
ssh -N -L 8787:127.0.0.1:8787 hsv
# browser → http://127.0.0.1:8787
```

Foreground escape hatch (debug only — stop the unit first):

```bash
sudo systemctl stop relay-os-admin.service
cd /opt/relay-os/app
set -a && source /opt/relay-os/env/community.env && set +a
pnpm --filter @relay/apps-community-engager admin:store
```

---

## 7. Verify end-to-end

| Check | How |
|-------|-----|
| Daemon up | `systemctl status relay-os-scheduler` / journal |
| Telegram ops | `/status`, `/help` (no HITL card pending) |
| HITL | Trigger `/engage` or wait for cadence; Approve stays dry-run |
| Admin | `systemctl is-active relay-os-admin`; `http://hsv:8787` (or tunnel); Schedules / Runs reflect ThinkPad files |
| Cookie jar | No unexpected login wall on headless scout |

Full smoke table: [`SMOKE.md`](./SMOKE.md).

---

## 8. Day-to-day

| Situation | Action |
|-----------|--------|
| New release | [`CHECKLIST.md`](./CHECKLIST.md) §§ B–E, then `systemctl restart relay-os-scheduler relay-os-admin` |
| CAPTCHA / expired jar | One-shot with `REDDIT_INTERSTITIAL_HITL=true` + remote desktop; see [`README.md`](./README.md) |
| Pause cadence overnight | Telegram `/stop_cadence` (or Admin → Schedules) |
| Live post | Only with `COMMUNITY_POST_MODE=auto`: flip `REDDIT_DRY_RUN=false` for a deliberate one-shot |
| Notify-only | Keep `COMMUNITY_POST_MODE=manual`; Approve → Telegram copy-paste; you post on Reddit |
| Force discover once | Telegram `/engage_discover` (or `engage discover`) — does not use empty-scout day budget |
| Empty-scout fallback | After deploy: verify `/engage_discover`, then set `COMMUNITY_DISCOVER_ON_EMPTY_SCOUT=force` in community env and restart scheduler |
| Claude drafts | Set `ANTHROPIC_API_KEY` + `COMMUNITY_DRAFT_LLM=anthropic` (optional `COMMUNITY_DRAFT_MODEL=claude-sonnet-4-5`); restart scheduler |
| Host sleep | Disable lid/suspend if timers / Telegram poll must stay alive |

---

## Quick reference — copy/paste

**systemd units (ThinkPad dogfood)**

| Unit | Role | Typical state |
|------|------|----------------|
| `relay-os-scheduler.service` | Ops daemon (cadence + Telegram) | enabled, running |
| `relay-os-admin.service` | Admin UI `:8787` | enabled, running |
| `relay-os.service` / `relay-os.timer` | Legacy morning one-shot | disabled when daemon owns cadence |

**ThinkPad — update + restart services**

```bash
cd /opt/relay-os/app && git pull && pnpm install \
  && pnpm --filter @relay/apps-community-engager... build
sudo systemctl restart relay-os-scheduler.service relay-os-admin.service
```

**Laptop — pull runs / data / journal for analysis**

```bash
./deploy/export-thinkpad-ce.sh
# → .data/thinkpad-ce-export/snapshots/<stamp>/{runs,data,journal.txt,meta.json}
#    .data/thinkpad-ce-export/latest → that snapshot
# put write-ups under .data/thinkpad-ce-export/analyses/<name>/
```

**Laptop — admin / VoltMem (after [`CADDY.md`](./CADDY.md))**

```bash
open http://admin.hsv
open http://mem.hsv/ui/
# Fallback without Caddy: http://hsv:8787 / http://hsv:8080/ui/
```
