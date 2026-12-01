---
name: Draft speech-act stub personas
overview: Stop shipping meta stub copy and advice-framework replies on discussion threads; harden all lanes against policy/memory leaks; later expose lane persona packs in admin for tuning without redeploy.
todos:
  - id: stub-hygiene
    content: Rewrite help/presence stubs — no On-title opener, no memory/policy echo, no canned priority filler
    status: completed
  - id: leak-filter
    content: Post-filter / hard-fail meta phrases (On “…”, based on past feedback, help-first, pick one priority) in scoreLiveDraft
    status: completed
  - id: speech-act
    content: Extend thread archetype (discussion/opinion vs advice) and steer prompts for help + presence (+ create stub/prompt)
    status: completed
  - id: tests-a
    content: Unit tests for stubs, leak filter, discussion prompt overlay; update draft tests that expect old stub text
    status: completed
  - id: admin-personas
    content: "Phase B: Admin Draft personas collection — edit/select lane packs, persist under dataDir, resolvePersona reads overrides"
    status: completed
isProject: false
---

# Draft speech-act, stub hygiene, and lane personas

## Problem

Dogfood paste card for a Pantone / FFA **discussion** post shipped:

```text
On “Pantone color of the year 2027: Aqua Splash” I'd lean on… pick one priority…
Keeping this help-first based on past feedback.
```

Root causes:

1. **Help stub template** in [`drafter.ts`](apps/community-engager/src/stages/draft/drafter.ts) (`buildStubDraft` / `buildPresenceStubDraft`) — literal `On “${title}”…` and `Keeping this help-first based on past feedback.` when `memoryHint` is set.
2. **Wrong speech act** — discussion/taste threads get advice-framework voice; real FFA comments are takes/nostalgia.
3. **Lane personas** exist in [`persona.ts`](apps/community-engager/src/policy/persona.ts) + config/env only — no admin UI to tune without redeploy.

## Phasing (locked)

| Phase | Scope | Deploy when |
|-------|--------|-------------|
| **A** | Stub hygiene + leak filter + speech-act for help/presence (create prompt/stub alignment) | Next ThinkPad ship |
| **B** | Admin “Draft personas” collection | After A is live and stubs are not lying |

Do **not** block A on admin UI.

```mermaid
flowchart TD
  scout[Scout opportunity]
  arch[Speech-act archetype]
  llm[LLM draft or stub]
  strip[stripEmDashes + leak filter]
  score[scoreLiveDraft]
  hitl[Notify card]
  
  scout --> arch --> llm --> strip --> score --> hitl
  arch -->|discussion| voiceOpinion[Opinion / reaction voice]
  arch -->|advice_ask| voiceHelp[Concrete tip voice]
  arch -->|presence| voicePresence[Short react voice]
```

---

## Phase A — Pipeline (ship first)

### A1. Stub hygiene (all reply stubs)

Rewrite [`buildStubDraft`](apps/community-engager/src/stages/draft/drafter.ts) and [`buildPresenceStubDraft`](apps/community-engager/src/stages/draft/drafter.ts):

- **Never** open with `On “${title}”` / `For “${title}”` as a citation (title is prompt context only).
- **Never** append memory/warmup/promo policy into `draftText` (`memoryHint` must not inject readable copy).
- Drop canned filler already listed as `generic_filler` (`pick one priority`, `once that's clear…`).
- Presence stub: short reaction-shaped fallback, not coach frameworks.
- Media-led stub path: keep skip-gate for unresolved media (already shipped); any remaining stub must not say “I can’t see the photos” on notify cards if that path is still reachable.

Optional dogfood harden: if LLM is configured and stub would be used only because of a soft failure, prefer **skip job** over shipping stub text that would never be pasted (config flag, default off until tested).

### A2. Leak / meta post-filter

Extend [`scoreLiveDraft`](apps/community-engager/src/eval/draft-score.ts) (and `GENERIC_FILLER` / hard-fail sets):

| Pattern | Treatment |
|---------|-----------|
| `On “…”` / `On "` title opener | hard fail (`meta_title_opener`) |
| `based on past feedback`, `keeping this help-first`, `warmup`, `intensity 0` leaks | hard fail (`policy_leak`) |
| Existing `pick one priority`, etc. | keep / promote to hard fail when paired with meta |

Repair retry (already wired) should list these fails. Strip-or-fail: prefer fail + one repair for LLM; for stub, rewrite so they never appear.

Sync phrase notes in [`analyze-ce-draft-op.py`](deploy/analyze-ce-draft-op.py).

### A3. Speech-act archetype (help + presence)

Today [`classifyHelpThreadArchetype`](apps/community-engager/src/policy/persona.ts) covers systems / thin / general help — **not** discussion/opinion.

- Add archetype e.g. `discussion` | `advice_ask` (keep existing systems/thin as refinements of advice where useful).
- Heuristics from title+OP: opinion invites (“thoughts?”, “would you”, color/trend talk, no clear “what should I buy/wear”) → `discussion`.
- [`formatHelpArchetypeOverlay`](apps/community-engager/src/policy/persona.ts) / presence prompt: discussion → “share a short personal take; do not coach or pick priorities for OP”; advice → keep concrete tip voice.
- Apply overlays in both help and presence `build*Prompt` paths; create lane: ensure create stub/prompt never uses reply `On “title”` patterns (align create persona voice only as needed).

### A4. Tests + docs

- Stub unit tests: no `On “`, no `past feedback`, no `pick one priority`.
- `scoreLiveDraft`: meta opener + policy leak → hard fails.
- Archetype: Pantone-like title/body → `discussion`; clear fit ask → advice.
- Update [`draft.test.ts`](apps/community-engager/test/draft.test.ts) expectations that currently assert old stub copy.
- README + NOTES: stub/memory must not appear in paste cards; discussion ≠ advice.

---

## Phase B — Admin lane personas (after A)

### B1. Persistence

- Store overrides under `{REDDIT_DATA_DIR}/personas/packs.json` (or similar): per-lane active id + editable fields mirroring [`LanePersona`](apps/community-engager/src/policy/persona.ts) (stance, judgment bullets, bans, authorized facts).
- [`resolvePersona`](apps/community-engager/src/policy/persona.ts) reads file overrides after built-in defaults / env id selection.

### B2. Admin collection

- New collection e.g. `createCommunityPersonasCollection` registered next to allowlist/actions.
- Actions: select active pack per lane (`help` / `presence` / `create`), edit stance/judgment/bans, reset to default.
- No per-sub personality in v1 (playbooks stay rules/plugs).

### B3. Ops safety

- Validate JSON shape; kill switch still honors `personaEnabled=false`.
- Document in CE README: tune in Admin → Personas; redeploy not required for copy tweaks.

---

## Out of scope

- Approve → auto-post Reddit (separate HITL mode work).
- Per-subreddit personality.
- Full LLM-as-judge on every draft.
- Rewriting historical action-store drafts.
