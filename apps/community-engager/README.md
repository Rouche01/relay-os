# CommunityEngager

First Relay dogfood app: discover fashion/styling subreddits (HITL promote onto allowlist), scout postable subs, draft a reply, **pause for human Approve / Edit / Abort**, then optionally post, then write outcomes to VoltMem.

**Hard rule:** nothing posts without human Approve (`REDDIT_DRY_RUN=true` by default).  
**Notify-only:** set `COMMUNITY_POST_MODE=manual` so Approve notifies you (permalink + draft) and never runs browser/oauth write — you post on Reddit yourself.  
**Allowlist rule:** discovery only proposes; a sub is not postable until a human promotes it.

Related plans:

- [Help / Presence / Create lanes](../../.cursor/plans/ce_help_presence_create_lanes.plan.md) — per-lane entrypoints, schedules, create remodel
- [Scout rules](../../.cursor/plans/ce_scout_rules.plan.md) — opportunity selection (age, soft competition, takeRoom, create score)
- [Lane personas](../../.cursor/plans/ce_lane_personas.plan.md) — draft voice packs (help / presence / create); **voice ≠ selection**
- [Notify-only + redditapis scout](../../.cursor/plans/notify_only_redditapis_scout.plan.md) — manual post mode + read-only third-party listings
- [HITL + CommunityEngager + VoltMem](../../.cursor/plans/relay_hitl_community_voltmem.plan.md) — Phase 6 discovery + nested fanout
- [Reddit browser / scrape transport](../../.cursor/plans/relay_reddit_browser.plan.md) — browser scout, ensure_session, interstitial HITL
- [Authority + metrics](../../.cursor/plans/community_engager_authority_metrics.plan.md) — warmup, promo-ratio, post-watch, north-star metrics
- [ThinkPad deploy (archive plan)](../../.cursor/plans/archive/relay_thinkpad_deploy.plan.md) · runbook [`deploy/README.md`](../../deploy/README.md) · [`deploy/SMOKE.md`](../../deploy/SMOKE.md) · export [`deploy/export-thinkpad-ce.sh`](../../deploy/export-thinkpad-ce.sh)
- [Phone policy split](../../.cursor/plans/phone_policy_split.plan.md) — Android automation is `@relay/phone-policy`; **CE computer transport stays desktop evidence-only** (not phone seats)
- [Seat policy → CE + Desk wire](../../.cursor/plans/seat_policy_ce_desk_wire.plan.md) — when to adopt `@relay/browse-policy` for computer transport vs Desk HITL / phone-policy

## Lanes (help / presence / create)

One scheduler/ops host; **independent entrypoints** (no mixed-lane scout):

| Entrypoint | Ops | Schedule id (default) |
|------------|-----|------------------------|
| `engage` / `engage_help` | `/engage` · `/engage_help` | `cadence` (on) |
| `engage_presence` | `/engage_presence` | `engage_presence` (**off**) |
| `create` | `/create_propose` | `create` (**off**) |
| `post_watch` | `/watch_posts` | `post_watch` (on) |

Cadence budgets (`config/default.json` → `cadence`): `maxHelpPerDay`, `maxPresencePerDay`, `maxPromoPerDay`, `maxCreatePerWeek`, plus per-lane cron / `maxJobsPerRun*` / schedule enable flags. Env mirrors: `COMMUNITY_CADENCE_MAX_PRESENCE_PER_DAY`, `COMMUNITY_CADENCE_SCHEDULE_PRESENCE_ENABLED`, etc.

Presence requires playbook `presenceEnabled`. Create requires `allowsOriginalPosts` + cooldown; remodel is notify-only (always skip automated submit). Many seeds keep those flags false — scoring upgrades do not surface presence/create until playbooks allow.

### Scout selection (per lane)

Selection is independent of draft personas ([scout rules](../../.cursor/plans/ce_scout_rules.plan.md) vs [lane personas](../../.cursor/plans/ce_lane_personas.plan.md)).

| Lane | Age hard-drop | Competition | Actionable gate | Notes |
|------|---------------|-------------|-----------------|-------|
| Help | `scout.maxAgeHours` **12h** (`REDDIT_SCOUT_MAX_AGE_HOURS`) | Soft sweet-spot ≤**25** comments; cold ≤2 still ok | Score ≥**5/8**; crowded (>25) needs **ICP** or total ≥**6** | Deep-read fills unknown `numComments` / thin bodies before enqueue |
| Presence | `scout.maxAgeHoursPresence` **8h** (`REDDIT_SCOUT_MAX_AGE_HOURS_PRESENCE`) | Soft sweet-spot ≤**35**; crowded needs takeRoom | Score ≥**4/6** + **`takeRoom`** required | Silent haul/flex without invite does not enqueue |
| Create | Winner age ≥**3d** (not the engage age window) | Min engagement (**≥8** comments), not a max | **≥50** score when known + comments + age | Unknown score allowed (browser listings); notify-only remodel |

Optional playbook `competitionSweetMax` overrides the comment ceiling per sub. Code: [`score.ts`](./src/reddit/scout/score.ts), [`map-drafts.ts`](./src/reddit/scout/map-drafts.ts), [`winner-scout.ts`](./src/stages/create/winner-scout.ts).

### Lane personas (draft voice)

Help / presence / create prompts load packs from [`src/policy/persona.ts`](./src/policy/persona.ts) (see [lane personas plan](../../.cursor/plans/ce_lane_personas.plan.md)). Personas shape **how** we reply after a thread is selected; they do not change scout filters. Help/presence also get a **speech-act overlay** (`discussion` vs advice refinements `systems` / `thin_ask` / `general`) so taste threads get a take, not a coach framework. Policy knobs in `config/default.json` → `draft` (override in `config/local.json`):

| Key | Default | Env |
|-----|---------|-----|
| `personaEnabled` | `true` | `COMMUNITY_PERSONA_ENABLED` |
| `archetypeOverlay` | `true` (help + presence) | `COMMUNITY_PERSONA_ARCHETYPE_OVERLAY` |
| `helpPersonaId` | `help.default` | `COMMUNITY_PERSONA_HELP_ID` |
| `presencePersonaId` | `presence.default` | `COMMUNITY_PERSONA_PRESENCE_ID` |
| `createPersonaId` | `create.default` | `COMMUNITY_PERSONA_CREATE_ID` |
| `constraintBrief` | `true` (help) | `COMMUNITY_CONSTRAINT_BRIEF` |
| `constraintJudge` | `true` (help) | `COMMUNITY_CONSTRAINT_JUDGE` |

Set `personaEnabled` / `COMMUNITY_PERSONA_ENABLED=false` to fall back to static Voice-only prompts (kill switch). Playbook stays compliance-only (rules / plugs); personality is not per-sub in v1.

**Constraint fidelity (help lane):** OP prose is authority. Optional free-form constraint **brief** (LLM `string[]` bullets) is injected into the draft prompt for focus. After draft, a **constraint judge** checks the reply against the OP (and bullets); `constraint_conflict` is a live hard fail → same one-shot repair path as voice heuristics. Narrow heuristic `redundant_ask` fails trailing “without knowing … budget/size” when the OP already stated those. Kill switches: `constraintBrief` / `constraintJudge` (or env above). Judge/brief API errors do not block the draft. Residual findings still show on the HITL card.

Tune copy live in **Admin → Personas** (`packs.json` overrides). Draft resolve order: config/env persona id → active pack in `packs.json` → built-in `{lane}.default`. File overrides apply without redeploy; kill switch still skips personas entirely.

Help length / question habits live mainly in **`help.default` → `rhythm`** (built-in default: 2–3 short sentences, statement-first, rare clarifying question). After pulling new code, if the host already has an override, **reset or patch** that pack in Admin — otherwise the new built-in rhythm never reaches the model. Quality-gate hard fails (length / closing question) stay in code and are not Admin-editable.

Persona **revision history** auto-snapshots on patch/reset/restore under `{REDDIT_DATA_DIR}/personas/history/{packId}/` (cap 30). Admin actions: **list_revisions**, **restore** (`revisionId`). Restore puts the pack body back into `packs.json`; it does not change which pack is active for the lane.

### HITL persona spot-check (help drafts)

Before Approve, a fast pass on voice (not just promo):

| Abort / Edit if… | Prefer Approve when… |
|------------------|----------------------|
| Numbered framework / capsule sermon that fits any post | One concrete take tied to this OP |
| Stylist funnel (“Happy to help”, “elevate the look”) | Peer tone; may disagree on fit for the job |
| Invented personal story, shops, or prices | Grounded in title/body/photo only |
| Brands/tips that fight OP constraints (budget, no-poly, locale) | Criteria-first or brands that clearly fit the ask |
| Same-y coach closer after a full answer | Stops when the ask is answered |

Offline: `pnpm eval:drafts` (deterministic) · `--judge` adds `threadFit/soundsHuman/specificity/personaFit` (advisory; `--strict-judge` fails any score &lt; 3).

## Notify-only mode (recommended deploy)

When Reddit Data API approval is stuck and browser login risks account flags, run **scout → draft → Approve → notify**; you paste the comment on Reddit yourself.

```mermaid
flowchart LR
  Scout[Scout redditapis / json]
  Draft[LLM draft]
  Hitl[Approve / Edit / Abort]
  Notify[Telegram copy-paste notify]
  Human[You post on Reddit]
  Scout --> Draft --> Hitl --> Notify --> Human
  ExecX[execute / browser comment]
  Hitl -.->|skipped when COMMUNITY_POST_MODE=manual| ExecX
```

| Env | Value |
|-----|--------|
| `COMMUNITY_POST_MODE` | `manual` |
| `REDDIT_DRY_RUN` | `true` (belt-and-suspenders) |
| `REDDITAPIS_API_KEY` | set for read-only listings |
| `SCOUT_SOURCE` | `redditapis` or `auto` (key present → skip browser first) |

**Do not** wire redditapis write/login/DM endpoints — that path needs your Reddit password/session and is out of scope. Reads use only the Bearer API key.

## Workflow

Ensure session → **discover** (optional / env) → scout allowlist → queue one job per opportunity → draft → you decide → execute only if approved (or **manual notify**) → memory learns.

```mermaid
flowchart TD
  Start([Start CommunityEngager]) --> EnsJar

  subgraph Ens["0. Ensure session"]
    EnsJar{Cookie jar?}
    EnsJar -->|yes| EnsSkip[Skip]
    EnsJar -->|env user/pass| EnsEnv[Env login]
    EnsJar -->|else| EnsCred[credential FeedbackRequest]
    EnsCred --> EnsLogin[Playwright login + save jar]
  end

  EnsSkip --> Discover
  EnsEnv --> Discover
  EnsLogin --> Discover

  subgraph Disco["1. Discover — read-only"]
    Discover[Search related subs]
    Discover --> ScoreCand[Score topic / activity / help density]
    ScoreCand --> Propose{{choice: promote one or skip}}
    Propose -->|promote| Allow[(.data/allowlist + VoltMem)]
    Propose -->|skip| ScoutSubs
    Allow --> ScoutSubs
  end

  subgraph Targets["2. Target subs"]
    Seed[Static allowlist seed]
    Allow2[(Promoted allowlist)]
    ScoutSubs[Ranked postable subs]
    Seed --> ScoutSubs
    Allow2 --> ScoutSubs
  end

  ScoutSubs --> Src

  subgraph Scout["3. Scout"]
    Src{SCOUT_SOURCE / auto}
    Wall{Anti-bot interstitial?}
    Human[[Human solves challenge · save jar]]
    Blocked[Mark sub blocked · notify · next sub]
    Score[Score ≥ 5 / 8]
    Src -->|redditapis| SA[Bearer listings · no Reddit login]
    Src -->|browser| SB[Playwright DOM extract]
    Src -->|json| SJ[Public *.json if allowed]
    Src -->|oauth| SO[Reddit API if CLIENT_*]
    Src -->|fail| SF[Fixtures]
    SA --> Score
    SB --> Wall
    Wall -->|no| Score
    Wall -->|HITL on| Human
    Wall -->|unattended| Blocked
    Human -->|Approve · save jar| Score
    Blocked --> Score
    SJ --> Score
    SO --> Score
    SF --> Score
  end

  Score --> Queue[/Job queue · one runtime per opportunity/]
  Queue --> Job

  subgraph Loop["4. Per-job loop — serial, isolated"]
    Job[Next job]
    Draft[Draft reply + VoltMem context]
    Gate{Human decision}
    DryQ{REDDIT_DRY_RUN?}
    Dry[Log would-post only]
    TxQ{Transport chain}
    EB[Browser comment on thread]
    EO[OAuth API comment if CLIENT_*]
    Rec[Idempotent job record]
    JobLearn[Write outcome to VoltMem]
    Fail[Mark this job failed]
    More{More jobs?}

    Job --> Draft --> Gate
    Gate -->|Approve| DryQ
    Gate -->|Edit: …| DryQ
    Gate -->|Abort| JobLearn
    DryQ -->|true default| Dry --> Rec
    DryQ -->|false| TxQ
    TxQ -->|browser| EB --> Rec
    TxQ -->|oauth fallback| EO --> Rec
    Rec --> JobLearn --> More
    Draft -. error .-> Fail
    EB -. error .-> Fail
    Fail --> More
    More -->|yes| Job
  end

  More -->|no| Summary[Run summary · per-job outcomes]
  Summary --> End([Done])
```

### Source layout

| Path | Role |
|------|------|
| `src/stages/{discover,scout,post-watch,draft,execute,learn}/` | Stage-owned domain modules |
| `src/policy/` | Cross-stage gates (cadence, promo, warmup, playbook, allowlist) |
| `src/reddit/` | `config` + `client`; procedures under `session/`, `interstitial/`, `scout/`, `write/` |
| `src/admin/` | Admin-shell collections |
| `src/host/` | Process entrypoints (`run-dev`, `run-scheduler`, `run-ops`, `admin`, …) |
| `src/ops/` | Ops intents: parse + controller (CLI stdin / Telegram idle → schedules + one-offs) |
| `src/decide/` | Decide engines + HITL feedback mapping (`login`, `composer`, `interstitial`, `feedback-map`) |
| `src/metrics/` | Run recording (`job-queue`, `run-evidence`, `run-log`, `authority-metrics`) |
| Root (`controller`, `manifest`, `index`, …) | App wiring |

### Stages (short)

| Stage | What happens |
|-------|----------------|
| `ensure_session` | Cookie jar / HITL login before live browser work (skipped when dry-run unless `REDDIT_ENSURE_SESSION=true`) |
| `discover` | Read-only subreddit research → `choice` HITL to promote onto allowlist (or skip) |
| `scout` | Find actionable threads on **postable** allowlist (browser → json → oauth → fixtures); anti-bot wall → headed browser + Telegram/CLI Approve (never auto-solved) |
| `draft` | Write a reply via `@relay/llm` (`COMMUNITY_DRAFT_LLM=gemini\|anthropic`) when that provider’s API key is set; otherwise a stub. May pull VoltMem context. **Media-led threads require attached OP pixels** (CDN `imageUrl` / gallery slides); missing pixels → skip `media_unresolved`. Media-led **LLM** failures → skip `llm_failed` (still no “can’t see photos” stub / HITL). Help lane may run a free-form **constraint brief**, then after finalize **voice/grounding heuristics** (`scoreLiveDraft`) plus **constraint judge**; hard fails (`em_dash`, `ai_tell`, `no_grounding`, `meta_title_opener`, `policy_leak`, `constraint_conflict`, `redundant_ask`, …) trigger **one LLM repair retry**, then residual findings show on the HITL card (notify-only still proceeds) |
| `await_approval` | You Approve / Edit / Abort (Telegram or CLI) |
| `execute` | Dry-run log, or live browser/oauth post (also enrolls post-watch) |
| `learn` | Persist HITL outcome to VoltMem (`community_outcome`) + allowlist ranking |
| `post_watch` | **Separate entrypoint** — poll enrolled live posts (24–72h); fan out follow-up jobs |

**Engage** (`pnpm start`): default `stages` — `ensure_session` → `discover` → `scout` → `jobs`.  
**Post-watch** (`pnpm watch:posts` or `--entrypoint post_watch`): protocol `entrypoints.post_watch` — `post_watch` → `jobs` only (no scout).  
**Ops daemon** (`pnpm scheduler`): long-lived `@relay/scheduler` host for `cadence` + `post_watch`, plus ops intents on CLI stdin (or Telegram when idle). Flags: `--once`, `--schedule <id>`, `--run-on-start`. Escape hatches: `pnpm start` / `pnpm watch:posts`.  
**One-shot ops** (`pnpm ops -- "<intent>"`): same vocabulary, short-lived process (does not share in-memory pause state with a running daemon).

The `jobs` stage **fans out** into `CommunityJobManifest` — one isolated `AgentRuntime` per opportunity. Budget engage with `COMMUNITY_MAX_JOBS` (default 3); post-watch fanout is capped by `min(jobs.maxJobs, postWatch.maxPerRun)`. Discover defaults to `COMMUNITY_DISCOVER=auto`; use `force` / `--force-discover` or `off`. Optional empty-scout fallback (`COMMUNITY_DISCOVER_ON_EMPTY_SCOUT=force`, default `off`) forces one discover + re-scout when auto skipped healthy and scout found zero actionable (capped per run / UTC day); mutex holds through fallback HITL.

### Ops intents

Exact phrases (also from `help` / unknown input). On Telegram, the same intents accept `/slash` forms (`/status`, `/start_cadence`, …); the daemon registers the `/` menu via `setMyCommands` at startup. HITL cards always win over ops when a present is in flight.

| Intent | Telegram slash | Effect |
|--------|----------------|--------|
| `engage` · `engage community` · `scout reddit` | `/engage` | One-off engage run |
| `engage discover` · `engage with discover` | `/engage_discover` | One-off engage with **forced discover** (does not consume empty-scout day budget) |
| `watch posts` · `post watch` | `/watch_posts` | One-off post_watch run |
| `start cadence` · `stop cadence` | `/start_cadence` · `/stop_cadence` | Resume / pause schedule `cadence` |
| `start post watch` · `stop post watch` | `/start_post_watch` · `/stop_post_watch` | Resume / pause schedule `post_watch` |
| `start schedules` · `stop schedules` | `/start_schedules` · `/stop_schedules` | Arm all enabled / stop host |
| `run cadence now` · `run post watch now` | `/run_cadence_now` · `/run_post_watch_now` | `trigger` that schedule (rejects if paused) |
| `status` · `schedules` | `/status` | Armed list, paused/active, next run |
| `help` | `/help` | Print this vocabulary |

```bash
# Interactive daemon (CLI)
FEEDBACK_ADAPTER=cli pnpm scheduler
# then type: status · stop cadence · help · quit

# Telegram: same daemon; send phrases or /commands when no HITL card is pending
FEEDBACK_ADAPTER=telegram pnpm scheduler

# One-shot (plain or slash)
pnpm ops -- status
pnpm ops -- /stop_cadence
```

Long-running intents (`engage`, `run … now`, `start schedules`) send an immediate **processing** ack on Telegram/CLI before the final reply or HITL card.

**One active app run:** one-offs and schedule ticks share a mutex (same Telegram adapter). While a run is in progress, `engage` / `run … now` / `start|stop schedules` are rejected with a busy reply; `status` and per-schedule pause/resume still work. Cron ticks that collide are skipped and logged (not queued).

Pause state is process-local on the daemon; evidence under `{REDDIT_DATA_DIR}/schedules/*.evidence.json` records last pause for admin. Canonical list: [`src/ops/command.ts`](./src/ops/command.ts) (`OPS_HELP` · `OPS_TELEGRAM_COMMANDS`).

### Rules that matter

| Rule | Meaning |
|------|--------|
| Nothing posts without Approve | Abort skips execute |
| `REDDIT_DRY_RUN=true` | Safe default — logs only |
| `COMMUNITY_POST_MODE=manual` | Deploy default in `community.env.example` — skip execute, notify for human post |
| `SCOUT_SOURCE=redditapis` | Read-only listings via `REDDITAPIS_API_KEY` (no Reddit login). With key + `auto`, prefers redditapis over browser |
| `scout.maxAgeHours` (default 12) | Help / default hard-drop age (hours); rank remaining by score then newest. `REDDIT_SCOUT_MAX_AGE_HOURS` |
| `scout.maxAgeHoursPresence` (default 8) | Presence-lane hard-drop (tighter). `REDDIT_SCOUT_MAX_AGE_HOURS_PRESENCE` |
| Scout order | Keyed `auto`: redditapis → json → oauth → fixtures. No key: browser → json → oauth → fixtures |
| Help score ≥5/8 (soft competition) | problemFit, help, rules, freshness, value, competition (sweet ≤25 / crowded+ICP), icpFit, plugNaturalness — see **Scout selection** |
| Presence score ≥4/6 + takeRoom | fashionFit, takeRoom, rules, freshness, competition (sweet ≤35), voiceFit |
| Create winner gates | ≥8 comments, ≥3d age, ≥50 score when known (`CREATE_WINNER_*` in winner-scout) |
| CAPTCHAs are never auto-solved | Detect, then escalate to a human or degrade quietly |
| Discovery proposes, humans promote | A newly researched sub is not postable until approved |
| Warmup forces intensity 0 | Until account age / karma / help-comment thresholds (`warmup` in config) |
| Promo-ratio ledger (~9:1) | Rolling window caps intensity ≥1; `promo.onExceed` = `block` or `warn` |
| Post-watch (24–72h) | Live execute enrolls; separate `watch:posts` entrypoint polls + follow-up jobs |
| Soft-CTA drafts | Help first; intensity 0 = no product; 1 = name mention only; 2 = disclose + one LP link (`product.lpBaseUrl` / `GOSTYLENS_LP_BASE_URL`) |
| Media vision gate | Photo/gallery/video OPs need attached pixels. Scout CDN `imageUrl` preferred; draft re-fetches post-by-id for missing slides/`link_url`. Hosted video tries www preview stills when redditapis has no poster. Unresolved → `media_unresolved` (`no_url` / `video_no_still` / …); media-led **LLM** failures → `llm_failed` |
| Sub playbooks | Per-allowlist `playbook`: rules summary, `plugStyle`, `megathreadPolicy`, `maxPlugsPerWeek` — clamps draft intensity and megathread scout |
| Daily cadence | Caps help/presence/promo per day + create per week; `pnpm scheduler` arms help `cadence` + optional presence/create + `post_watch` |
| Lane kinds | Outcomes / post-watch tagged `kind=help\|presence\|create`; `got_upvote` when score rises on poll |
| Visibility check | After live execute, logged-out permalink fetch; flags removal / missing (shadowban-adjacent) |
| Job UTM attribution | LP links: `utm_medium=community-engager`, `utm_campaign=community_<sub>`, `utm_content=<jobId>`; attribution ledger |

Warmup (`warmup.mode=auto`) keeps drafts help-only until local live intensity-0 posts and (when known) Reddit account age/karma clear the thresholds. State: `{REDDIT_DATA_DIR}/warmup/state.json`.

Promo ratio (`promo.maxRatio` default `0.1`, `windowDays` `30`) tracks live posts in `{REDDIT_DATA_DIR}/promo/ledger.json`. When a soft mention would push the window over the max, **`block`** forces intensity 0 (default) or **`warn`** surfaces the ratio in HITL without clamping. See [authority + metrics plan](../../.cursor/plans/community_engager_authority_metrics.plan.md).

Post-watch (`postWatch.enabled`, default on) enrolls each live-posted comment. Two phases: **first look** after `firstCheckAfterHours` (default 1) for early follow-ups, then **sustained** polls until `maxAgeHours` (72). With `REDDITAPIS_API_KEY`, comment checks use Bearer `GET /api/reddit/comment/{id}` (avoids www.reddit.com 403s); otherwise public permalink JSON. **`mark_posted` / Telegram require a comment deep link** (`…/comments/<post>/…/<commentId>` or `…/comment/<id>`) — thread-only URLs are rejected so we never silently fall back to www JSON under a keyed deploy. Each successful poll snapshots **score**, replyCount, removed/deleted, and fetchSource onto the sweep candidate and denormalizes `lastScore` / `lastFetchSource` on the queue row. Replies become intensity-0 follow-up opportunities; removals are marked. Sweep logs: `{REDDIT_DATA_DIR}/post-watch/sweeps/`. Queue: `{REDDIT_DATA_DIR}/post-watch/queue.json`. Manifest schedule: `every_ms` 1h via the ops daemon. Browse live watches + score timeline in Admin → **Post-watch** (status filter `sweeps` lists raw sweep files).

Daily cadence (`cadence.enabled`, default on) counts today's ledger posts and caps opportunities / execute by `maxHelpPerDay` (default 5) and `maxPromoPerDay` (default 1). Per-sub weekly soft mentions stay in playbook `maxPlugsPerWeek`. Scheduled engage: manifest schedule `cadence` → default entrypoint, cron `cadence.scheduleCron` (default `0 9,13,18 * * *`), `maxJobsPerRun` (default 2) per fire — same `@relay/scheduler` host as post_watch (`pnpm scheduler`).

Visibility (`visibility.enabled`, default on) waits `delayMs` (default 3000) then fetches the posted comment via redditapis when keyed (same as post-watch). If redditapis is configured but the permalink has no comment id, the check errors clearly instead of hitting www JSON (403 on many hosts). Without a key, public JSON remains the fallback. Results: `visible` / `removed` / `missing` / `error`; persisted under `{REDDIT_DATA_DIR}/visibility/`. Does not fail the execute stage — warns loudly for ops follow-up. Longer-horizon reply/removal polling stays in post-watch.

UTM on intensity-2 / execute LP links (see `utm.ts`):

| Param | Value | Why |
|-------|--------|-----|
| `utm_source` | `reddit` | Platform |
| `utm_medium` | `community-engager` | This app (stable product filter) |
| `utm_campaign` | `community_<subreddit>` | Community + sub (matches scout draft label) |
| `utm_content` | sanitized `jobId` | Per-post join key |
| `utm_term` | subreddit | Optional bare-sub slice |

Join records: `{REDDIT_DATA_DIR}/attribution/<jobId>.json`.

## Config

| Layer | What goes there |
|-------|-----------------|
| [`config/default.json`](./config/default.json) | Policy defaults (warmup, promo, postWatch, cadence, visibility, discover, scout, jobs, LP URL, draft personas) |
| `config/local.json` | Optional machine overrides (gitignored; copy [`local.example.json`](./config/local.example.json)) |
| [`.env`](./.env) | Secrets, paths, dry-run / browser host toggles |
| Env vars | Still override any policy key when set (CI / one-offs) |

Load order: built-in defaults → `default.json` → `local.json` → env. Point at another directory with `COMMUNITY_CONFIG_DIR`. Resolved runtime shape is nested (`cfg.warmup.mode`, `cfg.scout.delayMs`, `cfg.reddit.dryRun`, …) via `getCommunityConfig()`.

## Quick start

```bash
# From repo root (Node 22+)
pnpm --filter @relay/engines-browser exec playwright install chromium
cp apps/community-engager/.env.example apps/community-engager/.env
# Optional policy tweaks:
# cp apps/community-engager/config/local.example.json apps/community-engager/config/local.json
# Set Telegram (or FEEDBACK_ADAPTER=cli), REDDIT_USERNAME/PASSWORD for browser path

pnpm --filter @relay/apps-community-engager build
REDDIT_LOGIN_HEADED=true pnpm --filter @relay/apps-community-engager login:reddit   # once
pnpm --filter @relay/apps-community-engager start
```

See [`.env.example`](./.env.example) for secrets/host flags and [`config/default.json`](./config/default.json) for policy knobs.

## Browse / edit local data

Loopback admin (`@relay/admin-shell`) with app-owned adapters:

| Collection | Source env | Capabilities |
|------------|------------|--------------|
| Actions | `ACTION_STORE_PATH` | edit draftText + **postedUrl**, status, **mark_posted** (enrolls post-watch), delete |
| Allowlist | `ALLOWLIST_PATH` (default `{REDDIT_DATA_DIR}/allowlist/subreddits.json`) | edit, promote, reject, delete |
| Jobs | `JOBS_DIR` | inspect, delete |
| Runs | `COMMUNITY_RUNS_DIR` (may be outside `.data/`) | inspect, delete, debug charts (timeline, duration×outcome, scout funnel, authority slice) |
| Authority | `{REDDIT_DATA_DIR}` | north-star score card — promoRatio, visibilityRate, replyRate, attributed activations |
| Post-watch | `{REDDIT_DATA_DIR}` | queue watches (score, replies, phase); open a watch for check timeline; status=`sweeps` for sweep files |
| Schedules | `{REDDIT_DATA_DIR}` | entrypoints + `schedules[]`; last/next from `schedules/*.evidence.json` when `pnpm scheduler` has run |
| Personas | `COMMUNITY_PERSONAS_PATH` (default `{REDDIT_DATA_DIR}/personas/packs.json`) | edit lane stance/judgment/rhythm/bans/facts; **set_active**; **reset** to built-in; **list_revisions** / **restore** (history under `personas/history/`, last 30 per pack) |

```bash
pnpm --filter @relay/admin-shell build
pnpm --filter @relay/action-store build
pnpm --filter @relay/scheduler build
pnpm --filter @relay/apps-community-engager build
pnpm --filter @relay/apps-community-engager admin:store
# → http://127.0.0.1:8787
```


Paths are set in [`.env`](./.env) (see [`.env.example`](./.env.example)). Relative values resolve against the `.env` directory.

Action CLI:

```bash
pnpm --filter @relay/apps-community-engager run actions list --status pending_approval
pnpm --filter @relay/apps-community-engager run actions get <id>
```

Authority score (`visibility × replyRate × (1 − promoRatio)`, × activations when imported) is computed from `{REDDIT_DATA_DIR}` ledgers. Paste product counts into `{REDDIT_DATA_DIR}/attribution/activations.json` as `{ "count": N, "updatedAt": "…" }` (or Authority collection action `set_activations`) when GoStylens reports Reddit-attributed signups.

VoltMem outcome tags (beyond approve/abort): `got_reply` / `removed` / `dm_interest` from post-watch + visibility; `signup_attributed` via `writeSignupAttributedForDelta` after activation bumps. Draft remember queries include these tokens; `tag=removed` forces help-first drafting.

Do not hand-edit JSON while the agent is writing.
