# Relay CommunityEngager — smoke checklist

Run after deploy slice changes (browser + Chromium + cookies). Keep `REDDIT_DRY_RUN=true` until the gated live row.

## Local (laptop)

| # | Check | Pass criteria |
|---|--------|----------------|
| L1 | `pnpm -r typecheck` + `pnpm --filter @relay/apps-community-engager build` | Clean |
| L2 | `pnpm --filter @relay/apps-community-engager e2e` | All scenarios PASS (fixtures + job isolation) |
| L3 | Chromium installed | `pnpm --filter @relay/engines-browser exec playwright install chromium` |
| L4 | `SCOUT_SOURCE=browser` + `REDDIT_DRY_RUN=true` + CLI/Telegram | ≥1 actionable draft **or** clean interstitial detect (seconds, not minutes) + fail-open |
| L4b | `COMMUNITY_POST_MODE=manual` + `REDDITAPIS_API_KEY` + `SCOUT_SOURCE=auto`\|`redditapis` | Scout log `source=redditapis`; Approve → notify with permalink + draft; **no** browser/oauth write |
| L5 | Approve a draft (`POST_MODE=auto`) | Execute log shows dry-run / would-post (browser intent) |
| L6 | (Optional) `REDDIT_INTERSTITIAL_HITL=true` when walled | Headed window + Approve saves jar under `REDDIT_COOKIE_DIR` |

```bash
# From repo root
pnpm -r typecheck
pnpm --filter @relay/apps-community-engager... build
pnpm --filter @relay/apps-community-engager e2e

# Interactive local dogfood
cd apps/community-engager
# ensure .env: SCOUT_SOURCE=browser REDDIT_DRY_RUN=true FEEDBACK_ADAPTER=cli|telegram
pnpm start
```

## ThinkPad (`community.env`)

| # | Check | Pass criteria |
|---|--------|----------------|
| T1 | Trees + perms | `/opt/relay-os/data/cookies/reddit` exists, mode ≥700 on cookies dir |
| T2 | Chromium + deps | `playwright install chromium` + `install-deps` done as service user |
| T3 | Manual one-shot | `node dist/run-dev.js` with sourced `community.env` → Telegram HITL |
| T4 | Cookie jar writable | After `REDDIT_ENSURE_SESSION` or interstitial Approve, `*.storage.json` appears |
| T5 | One-shot / daemon dry-run | Prefer `journalctl -u relay-os-scheduler.service`; or `systemctl start relay-os.service` → scout + draft; `REDDIT_DRY_RUN=true` |
| T5b | Notify-only timer | `COMMUNITY_POST_MODE=manual` + redditapis key → journal `source=redditapis` / `manual mode — skip write`; Telegram copy-paste card |
| T6 | Unattended interstitial | Headless timer does **not** hang; blocked subs logged; run continues |
| T6b | Decide overnight-safe | `DECIDE_BACKEND=heuristic` (or unset); no `JEV_API_KEY` required; journal shows `decide=heuristic` / no Jev hard-fail |
| T7 | Gated live (`POST_MODE=auto` only) | Flip `REDDIT_DRY_RUN=false` once, Approve one comment; job file idempotent on retry |

```bash
# On host
cd /opt/relay-os/app/apps/community-engager
set -a && source /opt/relay-os/env/community.env && set +a
node dist/run-dev.js
ls -la /opt/relay-os/data/cookies/reddit/
sudo systemctl start relay-os.service
journalctl -u relay-os.service -n 100 --no-pager
```

## Safety gates

- [ ] `REDDIT_DRY_RUN=true` until T7
- [ ] Telegram allowlist user only
- [ ] No CAPTCHA solver services configured (none exist in code — keep it that way)
- [ ] Timer env does not set `REDDIT_INTERSTITIAL_HITL=true`
- [ ] Timer keeps `DECIDE_BACKEND=heuristic` unless intentionally dogfooding Jev
