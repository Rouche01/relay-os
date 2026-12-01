---
name: CE Tokenledger ingest
overview: Soft-enable tagged spend ingest from CommunityEngager into local Tokenledger (project relay-os) without a runtime Tokenledger package — helper + call-site hooks, Gemini via /api/ingest, Anthropic via from-response when usage/raw is available.
todos:
  - id: soft-enable-helper
    content: Add CE-local Tokenledger soft-enable helper (TS/node) — createTokenledgerService | null; ingestFromResponse + ingestEvent/ingestFal; fire-and-forget; defaults project/keyLabel relay-os
    status: pending
  - id: env-docs
    content: Document TOKENLEDGER_URL + TOKENLEDGER_INGEST_SECRET in community-engager .env.example + README (optional; missing = no-op)
    status: pending
  - id: llm-usage-surface
    content: Extend @relay/llm LlmJsonResult with optional usage (and/or rawResponse) from Anthropic + Gemini completeJson — do not break existing callers
    status: pending
  - id: hook-draft
    content: After successful generateDraftViaLlm, fire-and-forget ingest (agent draft; feature help|presence; adapter anthropic or explicit event for gemini)
    status: pending
  - id: hook-remodel
    content: After successful remodel LLM call, ingest with agent remodel / feature create
    status: pending
  - id: hook-eval-optional
    content: "Optional: draft-judge ingest with source smoke or agent draft-judge — default off or smoke so eval spend stays out of Explore"
    status: pending
  - id: verify-dogfood
    content: With Tokenledger running + MCP/curl verify_ingest; run one CE draft; confirm relay-os project rows (non-smoke) appear
    status: pending
isProject: true
---

# CommunityEngager → Tokenledger ingest

Related: Tokenledger plan [`ingest_setup_mcp_a8f4c2e1`](../../../tokenledger/.cursor/plans/ingest_setup_mcp_a8f4c2e1.plan.md) (contract + MCP scaffold/verify). Stylens reference: `stylens-lite-api/src/services/tokenledger.svc.ts`.

## Goal

Attribute CE LLM spend to Tokenledger under `**project: relay-os**` / `**keyLabel: relay-os**` so Explore project totals are trustworthy for this app. Soft-enable only — CE must run fine when Tokenledger is off.

## Why CE is a good dogfood target

- Lives at `apps/community-engager`; drafts via `@relay/llm` (`gemini` | `anthropic`)
- Gemini has **no** Tokenledger provider usage sync → tagged ingest is the spend path
- Tokenledger already lists `relay-os` as a project preset

## Non-goals

- Runtime dependency on the Tokenledger Next app or an npm client package
- Changing draft quality / prompts
- Fal / image ingest (CE is LLM-only here)
- Hosted multi-tenant Tokenledger (local dogfood first)
- Making eval/judge spend inflate production Explore totals (use smoke or skip)

## Locked defaults

| Knob | Value |
|------|--------|
| Soft-enable | `TOKENLEDGER_URL` + `TOKENLEDGER_INGEST_SECRET` both set → enable; else `null` / no-op |
| Tags | `project: relay-os`, `keyLabel: relay-os`, `source: middleware` |
| Agents | `draft`, `remodel`, optional `draft-judge` |
| Features | Lane/kind where known (`help`, `presence`, `create`) |
| Fire-and-forget | Never throw into draft/remodel success path |
| Helper location | CE-local module first (e.g. `apps/community-engager/src/services/tokenledger.ts`); promote to `@relay/*` only if a second app needs it |

```mermaid
flowchart LR
  CE[community-engager]
  LLM["@relay/llm completeJson"]
  Helper[soft-enable helper]
  TL[Tokenledger :3000]
  CE --> LLM
  LLM --> Helper
  Helper -->|"anthropic: from-response"| TL
  Helper -->|"gemini: /api/ingest"| TL
```

## Provider strategy

Tokenledger `from-response` adapters: `**openai` | `anthropic` | `openrouter` only** — not Gemini.

| Provider | Ingest path | Requirement |
|----------|-------------|-------------|
| **Anthropic** | `POST /api/ingest/from-response` `adapter: anthropic` | Pass **raw** `messages.create` response (or enough usage + id). Today `@relay/llm` returns only `{ text, provider, model }` and **drops** usage — must extend. |
| **Gemini** | `POST /api/ingest` with `provider: gemini`, model, tokens/cost if known | Extract `usageMetadata` (or similar) in `GeminiLlmClient`; if tokens unknown, still ingest with `costUsd: 0` or omit cost only if Tokenledger allows estimate — prefer recording tokens when present. |

Prefer a small `**LlmJsonResult` extension** over CE scraping SDK internals:

```ts
// additive, optional
usage?: {
  inputTokens?: number;
  outputTokens?: number;
  /** Provider raw response when useful for from-response (Anthropic). */
  rawResponse?: unknown;
};
```

Anthropic path: if `rawResponse` present → `ingestFromResponse`; else fall back to explicit `/api/ingest` with token fields from `usage`.

## Call sites (v0)

| Site | File | When | Tags |
|------|------|------|------|
| Draft | `stages/draft/draft-llm.ts` → `generateDraftViaLlm` | After successful parse | `agent: draft`, feature from lane/kind |
| Remodel | `stages/create/remodel.ts` | After successful `completeJson` | `agent: remodel`, `feature: create` |
| Draft judge | `eval/draft-judge.ts` | Optional / later | Prefer `source: smoke` or skip |

Do **not** ingest stub/template drafts (no real LLM call).

## Implementation sketch

1. **Helper** — Use Tokenledger MCP `scaffold_ingest_helper` (`language: ts`, `framework: node`, `project: relay-os`, `keyLabel: relay-os`) or copy stylens shape; adapt env reading to CE’s `process.env` (not Workers `waitUntil`).
2. `**@relay/llm**` — Populate optional usage/raw on Anthropic + Gemini clients; keep return type backward compatible.
3. **Hooks** — Resolve helper once per process or per call (`createTokenledgerService(process.env)`); after success, `ingest`* with tags; ignore helper null.
4. **Env** — `.env.example` + README one-liner; no required CI vars.
5. **Verify** — Tokenledger `npm run dev` + `verify_ingest` / one live CE draft → Overview project `relay-os` (non-smoke).

## Cursor / MCP dogfood

With Tokenledger MCP enabled (`cwd` = tokenledger checkout):

1. `ingest_contract` — confirm endpoints/tags
2. `scaffold_ingest_helper` — generate CE helper
3. Wire + extend `@relay/llm`
4. `verify_ingest` then a real draft

## Success criteria

- CE without Tokenledger env: unchanged behavior, no errors
- CE with env + Tokenledger up: draft/remodel produce tagged rows under `relay-os`
- Smoke/verify rows stay hidden; live `source: middleware` rows show in Explore
- No Tokenledger package in `package.json` dependencies

## Open decisions (resolve in implementation)

1. **Eval ingest:** skip vs `source: smoke` (recommend **skip** for v0).
2. **Gemini zero-usage:** still POST an event with model + `units: 1` / `unitType: request`, or only ingest when usageMetadata exists (recommend **ingest when usage present**; otherwise skip or log once).
3. **Helper ownership:** CE-only vs shared package (recommend **CE-only** until a second consumer).