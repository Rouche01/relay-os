import type { ContextEngine } from "@relay/context-engine";
import { PlaywrightEngine } from "@relay/engines-browser";
import { ComputerEngine } from "@useapron/client";
import type {
  EngineAction,
  EngineResult,
  ExecutionEngine,
} from "@relay/protocol";
import { bindEngines, type EngineProviders } from "@relay/runtime";
import { draftReply, type DraftReplyOptions } from "./stages/draft/drafter.js";
import { communityFactDomain } from "./memory.js";
import { CommunityEngagerManifest } from "./manifest.js";
import {
  browserUserAgent,
} from "./reddit/session/browser-session.js";
import { getCommunityConfig, type CommunityRuntimeConfig } from "./reddit/config.js";
import type { CommunityDraft } from "./types.js";

export interface CommunityEnginesOptions {
  memory: ContextEngine;
  cfg?: CommunityRuntimeConfig;
}

/**
 * Manifest-bound engines for CommunityEngager.
 * Parent manifest nests CommunityJobManifest via fanout; bindEngines walks
 * nested engines_required so one bind covers the whole tree.
 *
 * Browser sessions for scout/login/comment still use per-op
 * `createRedditBrowserEngine` (short-lived); the bound browser engine is the
 * declared capability + default Playwright config for the app.
 *
 * Computer is optional on the manifest but always bound from
 * COMPUTER_GATEWAY_URL / COMPUTER_API_TOKEN (desktop preview + evidence).
 */
export function createCommunityEngines(
  options: CommunityEnginesOptions
): Record<string, ExecutionEngine> {
  const cfg = options.cfg ?? getCommunityConfig();

  const providers: EngineProviders = {
    browser: new PlaywrightEngine({
      headless: cfg.reddit.browserHeadless,
      userAgent: browserUserAgent(cfg),
    }),
    llm: createLlmDraftEngine(),
    data: createDataEngine(options.memory),
    computer: createComputerCapabilityEngine(cfg),
  };

  if (cfg.reddit.oauthConfigured) {
    providers.api = createRedditApiCapabilityEngine(cfg);
  }

  return bindEngines(CommunityEngagerManifest, providers);
}

/** Desktop session gateway — primitives for ComputerTaskRunner / execute evidence. */
export function createComputerCapabilityEngine(
  cfg: CommunityRuntimeConfig
): ComputerEngine {
  return new ComputerEngine({
    baseUrl: cfg.computer.gatewayUrl,
    token: cfg.computer.apiToken,
    agentId: "community-engager",
  });
}

/** Draft-stage LLM engine. draftReply calls Gemini when GEMINI_API_KEY is set. */
export function createLlmDraftEngine(): ExecutionEngine {
  return {
    type: "llm",
    async execute(action: EngineAction): Promise<EngineResult> {
      if (action.type !== "draft_reply") {
        return {
          success: false,
          error: `Unsupported llm action: ${action.type}`,
        };
      }
      const draft = action.params.draft as CommunityDraft | undefined;
      if (!draft) {
        return { success: false, error: "draft_reply requires params.draft" };
      }
      const overrides = action.params.overrides as DraftReplyOptions | undefined;
      const outcome = await draftReply(draft, overrides);
      if (outcome.skipped) {
        return {
          success: true,
          data: {
            skipped: true,
            reason: outcome.reason,
            media: outcome.media,
            id: outcome.id,
            subreddit: outcome.subreddit,
            ...(outcome.provider ? { provider: outcome.provider } : {}),
            ...(outcome.llmError ? { llmError: outcome.llmError } : {}),
          },
        };
      }
      return {
        success: true,
        data: {
          skipped: false,
          draft: outcome.draft,
          provider: outcome.provider,
          media: outcome.media,
        },
      };
    },
    async healthCheck() {
      return true;
    },
    async teardown() {},
  };
}

/** Learn-stage data engine — VoltMem / ContextEngine. */
export function createDataEngine(memory: ContextEngine): ExecutionEngine {
  return {
    type: "data",
    async execute(action: EngineAction): Promise<EngineResult> {
      if (action.type === "add_fact") {
        const text = String(action.params.text ?? "");
        const ok = await memory.addFact(text, {
          domain: communityFactDomain(action.params.domain as string | undefined),
          source: action.params.source as string | undefined,
        });
        return { success: ok, data: { written: ok } };
      }
      if (action.type === "add_event") {
        const eventId = String(action.params.eventId ?? "");
        const rawFacets = action.params.facets;
        const facets = Array.isArray(rawFacets)
          ? rawFacets.map((f) => {
              const row = f as { content?: unknown; domain?: unknown };
              return {
                content: String(row.content ?? ""),
                domain: communityFactDomain(
                  typeof row.domain === "string" ? row.domain : undefined
                ),
              };
            })
          : [];
        const results = await memory.addEvent(eventId, facets, {
          source: action.params.source as string | undefined,
        });
        return {
          success: results.length > 0,
          data: {
            written: results.length > 0,
            action: results[0]?.action,
            results,
          },
        };
      }
      if (action.type === "remember_for_prompt") {
        const query = String(action.params.query ?? "");
        const block = await memory.rememberForPrompt(query, {
          limit: Number(action.params.limit ?? 5),
        });
        return { success: true, data: { block } };
      }
      return {
        success: false,
        error: `Unsupported data action: ${action.type}`,
      };
    },
    async healthCheck() {
      return memory.health();
    },
    async teardown() {},
  };
}

/**
 * Optional API capability when OAuth is configured.
 * Scout/execute still prefer browser; this documents oauth availability.
 */
export function createRedditApiCapabilityEngine(
  cfg: CommunityRuntimeConfig
): ExecutionEngine {
  return {
    type: "api",
    async execute(action: EngineAction): Promise<EngineResult> {
      return {
        success: false,
        error: `api action "${action.type}" not implemented on capability engine (use RedditClient / scout-live)`,
      };
    },
    async healthCheck() {
      return cfg.reddit.oauthConfigured;
    },
    async teardown() {},
  };
}
