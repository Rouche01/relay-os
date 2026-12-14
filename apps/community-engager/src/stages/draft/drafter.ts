import {
  formatLiveDraftRepairAppendix,
  LIVE_DRAFT_HARD_FAIL_IDS,
  scoreLiveDraft,
  significantTokens,
  type DraftScoreFinding,
} from "../../eval/draft-score.js";
import { classifyHelpThreadArchetype } from "../../policy/persona.js";
import {
  constraintConflictFinding,
  judgeConstraintFidelity,
} from "./constraint-judge.js";
import {
  createDraftLlmClient,
  draftLlmConfigured,
  generateDraftViaLlm,
  prefersHelpFirstMemory,
  presenceForcesIntensity0,
  PRODUCT_RE,
  resolveDraftLlmProvider,
  type ParsedDraftJson,
} from "./draft-llm.js";
import {
  buildDraftMediaEvidence,
  type DraftMediaEvidence,
} from "./media-evidence.js";
import { loadDraftOpImages, type FetchedOpImage } from "./op-image.js";
import {
  clampIntensityToPlaybook,
  DEFAULT_PLAYBOOK,
  type SubredditPlaybook,
} from "../../policy/playbook.js";
import { getCommunityConfig } from "../../reddit/config.js";
import { isMegathread } from "../../reddit/scout/score.js";
import { applySoftCta } from "./soft-cta.js";
import { stripEmDashes } from "./strip-em-dashes.js";
import type {
  CommunityDraft,
  DraftProvider,
  PromoIntensity,
} from "../../types.js";
import { engageKindOf } from "../../types.js";
import { FIXTURE_THREADS } from "../../fixtures/threads.js";
import { buildJobUtm } from "../execute/utm.js";
import type { LlmClient } from "@relay/llm";

export { stripEmDashes } from "./strip-em-dashes.js";
export type { DraftMediaEvidence } from "./media-evidence.js";

/** Prefix for thrown job errors / run-summary mapping (true media attach gaps). */
export const MEDIA_UNRESOLVED_PREFIX = "media_unresolved";
/** Prefix when media-led draft fails because the LLM call failed (not missing pixels). */
export const LLM_FAILED_PREFIX = "llm_failed";

export type DraftSkipReason = "media_unresolved" | "llm_failed";

export type DraftReplyOutcome =
  | {
      skipped: false;
      draft: CommunityDraft;
      provider: DraftProvider;
      media: DraftMediaEvidence;
    }
  | {
      skipped: true;
      reason: DraftSkipReason;
      media: DraftMediaEvidence;
      id: string;
      subreddit: string;
      /** Provider that failed when {@link reason} is `llm_failed`. */
      provider?: DraftProvider;
      /** Truncated LLM / provider error for logs + run evidence. */
      llmError?: string;
    };

export function isDraftSkipped(
  outcome: DraftReplyOutcome
): outcome is Extract<DraftReplyOutcome, { skipped: true }> {
  return outcome.skipped === true;
}

export function isMediaUnresolvedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.startsWith(`${MEDIA_UNRESOLVED_PREFIX}:`);
}

export function isLlmFailedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.startsWith(`${LLM_FAILED_PREFIX}:`);
}

/** True when fanout child error is a deliberate draft skip (media or LLM). */
export function isDraftSkipError(err: unknown): boolean {
  return isMediaUnresolvedError(err) || isLlmFailedError(err);
}

export function formatMediaUnresolvedError(
  subreddit: string,
  id: string
): string {
  return `${MEDIA_UNRESOLVED_PREFIX}: r/${subreddit} id=${id}`;
}

const LLM_ERROR_MAX = 180;

export function truncateLlmError(message: string, max = LLM_ERROR_MAX): string {
  const flat = message.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

export function formatLlmFailedError(
  subreddit: string,
  id: string,
  detail?: string
): string {
  const base = `${LLM_FAILED_PREFIX}: r/${subreddit} id=${id}`;
  const d = detail?.trim() ? truncateLlmError(detail) : "";
  return d ? `${base} — ${d}` : base;
}

export function formatDraftSkipError(
  reason: DraftSkipReason,
  subreddit: string,
  id: string,
  detail?: string
): string {
  return reason === "llm_failed"
    ? formatLlmFailedError(subreddit, id, detail)
    : formatMediaUnresolvedError(subreddit, id);
}

export interface DraftReplyOptions {
  text?: string;
  intensity?: PromoIntensity;
  /** From ContextEngine.rememberForPrompt — biases stub; not posted verbatim */
  memoryBlock?: string;
  /**
   * When true, force intensity 0 and strip product plugs (account warmup).
   * Overrides LLM intensity and soft-mention stubs.
   */
  warmupActive?: boolean;
  /**
   * Same clamp as warmup — used when promo-ratio ledger blocks plugs.
   */
  forceIntensity0?: boolean;
  /** Override LP base (tests). Default from getCommunityConfig().product.lpBaseUrl. */
  lpBaseUrl?: string;
  /** Sub playbook — clamps intensity (plug style + megathread help_only). */
  playbook?: SubredditPlaybook;
  /** Injected LLM client (tests / eval). */
  client?: LlmClient;
  /** When true, force intensity 0 (e.g. max plugs/week reached). */
  plugsWeekBlocked?: boolean;
  /** Injected OP image loader (tests / skip-gate reuse). */
  loadImages?: typeof loadDraftOpImages;
}

/**
 * Draft a reply. Uses COMMUNITY_DRAFT_LLM (gemini|anthropic) when that
 * provider’s API key is set and no text override was supplied; otherwise the stub.
 *
 * Media-led opportunities without attached OP pixels are **skipped** (no LLM,
 * no “can’t see photos” stub). API failure on text-only threads still falls
 * back to the stub; soft-CTA shaping runs on every non-skip path.
 */
export async function draftReply(
  draft: CommunityDraft,
  overrides?: DraftReplyOptions
): Promise<DraftReplyOutcome> {
  const fixture = FIXTURE_THREADS.find((t) => t.id === draft.id);
  const playbook = overrides?.playbook ?? DEFAULT_PLAYBOOK;
  const presenceLane = presenceForcesIntensity0(draft);
  const forceIntensity0 = Boolean(
    overrides?.warmupActive ||
      overrides?.forceIntensity0 ||
      overrides?.plugsWeekBlocked ||
      presenceLane
  );
  let intensity = clampIntensity(overrides?.intensity ?? draft.intensity);
  intensity = clampIntensityToPlaybook(intensity, playbook, {
    isMegathread: isMegathread(draft.threadTitle),
  });
  const memoryBlock = overrides?.memoryBlock;
  const lpBaseUrl =
    overrides?.lpBaseUrl ?? getCommunityConfig().product.lpBaseUrl;

  if (forceIntensity0 || (memoryBlock && prefersHelpFirstMemory(memoryBlock))) {
    intensity = 0;
  }

  // Human text override bypasses the media skip gate (already reviewed).
  if (overrides?.text) {
    const media = buildDraftMediaEvidence({
      draft,
      imageCount: 0,
      loadSkipped: true,
    });
    return {
      skipped: false,
      provider: "stub",
      media,
      draft: finalizeDraft(
        {
          ...draft,
          draftText: overrides.text,
          intensity: forceIntensity0 ? 0 : intensity,
          status: "pending_approval",
          draftProvider: "stub",
          draftModel: "stub",
        },
        { forceIntensity0, lpBaseUrl, playbook }
      ),
    };
  }

  const loadImages = overrides?.loadImages ?? loadDraftOpImages;
  let images: FetchedOpImage[] = [];
  let loadThrew = false;
  try {
    images = await loadImages(draft);
  } catch (err) {
    loadThrew = true;
    console.warn(
      `[draft:image] load failed before gate:`,
      err instanceof Error ? err.message : err
    );
  }

  const media = buildDraftMediaEvidence({
    draft,
    imageCount: images.length,
    loadThrew,
  });
  const mediaLed = media.opMediaKind !== "none";

  if (mediaLed && images.length === 0) {
    const skippedMedia: DraftMediaEvidence = {
      ...media,
      imageFailReason: media.imageFailReason ?? "skipped_gate",
    };
    return {
      skipped: true,
      reason: "media_unresolved",
      media: skippedMedia,
      id: draft.id,
      subreddit: draft.subreddit,
    };
  }

  const injectedClient = overrides?.client;
  if (injectedClient || draftLlmConfigured()) {
    const providerId = injectedClient
      ? injectedClient.provider
      : resolveDraftLlmProvider();
    try {
      const client = injectedClient ?? createDraftLlmClient();
      const llm = await generateDraftViaLlm({
        draft,
        memoryBlock,
        client,
        warmupActive: forceIntensity0,
        lpBaseUrl,
        playbook,
        // Reuse the gate load so resolve+fetch run once.
        loadImages: async () => images,
      });
      const provider: DraftProvider =
        llm.provider === "anthropic" ? "anthropic" : "gemini";
      const draftModel =
        typeof llm.model === "string" && llm.model.trim()
          ? llm.model.trim()
          : provider;
      const llmMedia: DraftMediaEvidence = {
        opMediaKind: llm.opMediaKind ?? media.opMediaKind,
        imageAttached: Boolean(llm.imageAttached),
        imageCount: llm.imageCount ?? images.length,
        ...(llm.imageFailReason
          ? { imageFailReason: llm.imageFailReason }
          : {}),
      };
      // Attach evaporated mid-flight — still skip (no mediaLed stub).
      if (mediaLed && !llmMedia.imageAttached) {
        return {
          skipped: true,
          reason: "media_unresolved",
          media: {
            ...llmMedia,
            imageFailReason: llmMedia.imageFailReason ?? "skipped_gate",
          },
          id: draft.id,
          subreddit: draft.subreddit,
        };
      }
      const finalized = await finalizeLlmDraftWithQualityGate({
        draft,
        llm,
        provider,
        draftModel,
        forceIntensity0,
        lpBaseUrl,
        playbook,
        presenceLane,
        memoryBlock,
        client,
        loadImages: async () => images,
      });
      return {
        skipped: false,
        provider,
        media: llmMedia,
        draft: finalized,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (mediaLed) {
        // Never fall back to “can’t see photos” stub on media-led threads.
        // Pixels may already be attached — this is an LLM failure, not media.
        console.error(
          `[draft] ${providerId} failed on media-led; skip (${message})`
        );
        const provider: DraftProvider =
          providerId === "anthropic" ? "anthropic" : "gemini";
        return {
          skipped: true,
          reason: "llm_failed",
          media: {
            opMediaKind: media.opMediaKind,
            imageAttached: images.length > 0,
            imageCount: images.length,
            imageFailReason: "llm_failed",
          },
          id: draft.id,
          subreddit: draft.subreddit,
          provider,
          llmError: truncateLlmError(message),
        };
      }
      console.error(
        `[draft] ${providerId} failed; using stub (${message})`
      );
    }
  }

  // Stub only for text-only threads (or media with pixels already attached).
  const text = presenceLane
    ? buildPresenceStubDraft({
        title: draft.threadTitle,
        opText: draft.opText ?? fixture?.opText ?? "",
        mediaLed: false,
      })
    : buildStubDraft({
        title: draft.threadTitle,
        opText: draft.opText ?? fixture?.opText ?? "",
        intensity: forceIntensity0 ? 0 : intensity,
        subreddit: draft.subreddit,
        memoryHint: Boolean(memoryBlock),
        lpBaseUrl,
        campaign: draft.utmCampaign,
        mediaLed: false,
      });

  const stubDraft = finalizeDraft(
    {
      ...draft,
      draftText: text,
      intensity: forceIntensity0 ? 0 : intensity,
      status: "pending_approval",
      draftProvider: "stub",
      draftModel: "stub",
    },
    { forceIntensity0, lpBaseUrl, playbook }
  );
  const stubScored = scoreLiveDraft({
    draftText: stubDraft.draftText,
    title: stubDraft.threadTitle,
    opText: stubDraft.opText,
    kind: engageKindOf(stubDraft),
  });
  return {
    skipped: false,
    provider: "stub",
    media,
    draft: attachDraftQualityFindings(stubDraft, stubScored.findings),
  };
}

function finalizeDraft(
  draft: CommunityDraft,
  opts: {
    forceIntensity0: boolean;
    lpBaseUrl: string;
    playbook: SubredditPlaybook;
  }
): CommunityDraft {
  const clampedIntensity = opts.forceIntensity0
    ? 0
    : clampIntensityToPlaybook(draft.intensity, opts.playbook, {
        isMegathread: isMegathread(draft.threadTitle),
      });
  const shaped = applySoftCta(
    { ...draft, intensity: clampedIntensity },
    {
      lpBaseUrl: opts.lpBaseUrl,
      forceIntensity0: opts.forceIntensity0,
      // Preview UTMs: app campaign + draft id as content (execute rewrites with jobId).
      utm: buildJobUtm({
        jobId: draft.id,
        subreddit: draft.subreddit,
      }),
    }
  );
  const clamped = applyWarmupClamp(shaped, opts.forceIntensity0, {
    title: draft.threadTitle,
    subreddit: draft.subreddit,
    memoryHint: true,
    opText: draft.opText,
    lpBaseUrl: opts.lpBaseUrl,
  });
  return {
    ...clamped,
    draftText: stripEmDashes(clamped.draftText),
  };
}

function attachDraftQualityFindings(
  draft: CommunityDraft,
  findings: DraftScoreFinding[]
): CommunityDraft {
  if (!findings.length) {
    const { draftQualityFindings: _drop, ...rest } = draft;
    return rest;
  }
  return { ...draft, draftQualityFindings: findings };
}

function hardFailsFromFindings(
  findings: readonly DraftScoreFinding[]
): DraftScoreFinding[] {
  return findings.filter(
    (f) => f.severity === "fail" && LIVE_DRAFT_HARD_FAIL_IDS.has(f.id)
  );
}

/**
 * Voice/heuristic score plus optional help-lane constraint judge.
 * Judge API errors are logged and skipped (do not block the draft).
 */
async function scoreDraftWithConstraintJudge(input: {
  draftText: string;
  title: string;
  opText?: string;
  kind: string;
  presenceLane: boolean;
  client: LlmClient;
  constraintJudge: boolean;
  constraintBullets?: readonly string[];
}): Promise<{ findings: DraftScoreFinding[]; hardFails: DraftScoreFinding[] }> {
  const scored = scoreLiveDraft({
    draftText: input.draftText,
    title: input.title,
    opText: input.opText,
    kind: input.kind,
  });
  const findings = [...scored.findings];

  if (!input.presenceLane && input.constraintJudge) {
    try {
      const judged = await judgeConstraintFidelity({
        client: input.client,
        threadTitle: input.title,
        opText: input.opText,
        draftText: input.draftText,
        constraintBullets: input.constraintBullets,
      });
      const conflict = constraintConflictFinding(judged);
      if (conflict) {
        findings.push(conflict);
        console.warn(
          `[draft:quality] constraint_conflict: ${conflict.message.slice(0, 160)}`
        );
      }
    } catch (err) {
      console.warn(
        `[draft:quality] constraint judge failed; continuing:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  return { findings, hardFails: hardFailsFromFindings(findings) };
}

/**
 * Finalize LLM draft, score voice/grounding (+ help constraint judge),
 * optionally repair once, re-score. Residual findings stay on the draft for HITL.
 */
export async function finalizeLlmDraftWithQualityGate(input: {
  draft: CommunityDraft;
  llm: ParsedDraftJson;
  provider: DraftProvider;
  draftModel: string;
  forceIntensity0: boolean;
  lpBaseUrl: string;
  playbook: SubredditPlaybook;
  presenceLane: boolean;
  memoryBlock?: string;
  client: LlmClient;
  loadImages?: typeof loadDraftOpImages;
  /** Precomputed brief bullets for the judge (optional). */
  constraintBullets?: readonly string[];
  /** Override draft.constraintJudge (tests). */
  constraintJudge?: boolean;
}): Promise<CommunityDraft> {
  const finOpts = {
    forceIntensity0: input.forceIntensity0,
    lpBaseUrl: input.lpBaseUrl,
    playbook: input.playbook,
  };
  const constraintJudge =
    input.constraintJudge ??
    getCommunityConfig().draft.constraintJudge !== false;

  let working = finalizeDraft(
    {
      ...input.draft,
      draftText: input.llm.draftText,
      intensity: input.presenceLane ? 0 : input.llm.intensity,
      status: "pending_approval",
      draftProvider: input.provider,
      draftModel: input.draftModel,
    },
    finOpts
  );

  let scored = await scoreDraftWithConstraintJudge({
    draftText: working.draftText,
    title: working.threadTitle,
    opText: working.opText,
    kind: engageKindOf(working),
    presenceLane: input.presenceLane,
    client: input.client,
    constraintJudge,
    constraintBullets: input.constraintBullets,
  });

  if (scored.hardFails.length > 0) {
    const repairAppendix = formatLiveDraftRepairAppendix(scored.hardFails);
    console.warn(
      `[draft:quality] hard fails (${scored.hardFails
        .map((f) => f.id)
        .join(",")}); one repair retry`
    );
    try {
      const repaired = await generateDraftViaLlm({
        draft: input.draft,
        memoryBlock: input.memoryBlock,
        client: input.client,
        warmupActive: input.forceIntensity0,
        lpBaseUrl: input.lpBaseUrl,
        playbook: input.playbook,
        loadImages: input.loadImages,
        repairAppendix,
        ...(input.constraintBullets?.length
          ? { constraintBullets: input.constraintBullets }
          : {}),
      });
      working = finalizeDraft(
        {
          ...input.draft,
          draftText: repaired.draftText,
          intensity: input.presenceLane ? 0 : repaired.intensity,
          status: "pending_approval",
          draftProvider: input.provider,
          draftModel:
            typeof repaired.model === "string" && repaired.model.trim()
              ? repaired.model.trim()
              : input.draftModel,
        },
        finOpts
      );
      scored = await scoreDraftWithConstraintJudge({
        draftText: working.draftText,
        title: working.threadTitle,
        opText: working.opText,
        kind: engageKindOf(working),
        presenceLane: input.presenceLane,
        client: input.client,
        constraintJudge,
        constraintBullets: input.constraintBullets,
      });
    } catch (err) {
      console.warn(
        `[draft:quality] repair retry failed; keeping first draft:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  return attachDraftQualityFindings(working, scored.findings);
}
/**
 * Hard clamp for warmup: intensity 0 and no GoStylens mention.
 * If the text still plugs the product, replace with a help-only stub.
 */
export function applyWarmupClamp(
  draft: CommunityDraft,
  warmupActive: boolean,
  stubCtx?: {
    title: string;
    subreddit: string;
    opText?: string;
    memoryHint?: boolean;
    lpBaseUrl?: string;
  }
): CommunityDraft {
  if (!warmupActive) return draft;
  if (draft.intensity === 0 && !PRODUCT_RE.test(draft.draftText)) {
    return { ...draft, intensity: 0 };
  }
  const title = stubCtx?.title ?? draft.threadTitle;
  const helpOnly = presenceForcesIntensity0(draft)
    ? buildPresenceStubDraft({
        title,
        opText: stubCtx?.opText ?? draft.opText ?? "",
        mediaLed: false,
      })
    : buildStubDraft({
        title,
        opText: stubCtx?.opText ?? draft.opText ?? "",
        intensity: 0,
        subreddit: stubCtx?.subreddit ?? draft.subreddit,
        memoryHint: stubCtx?.memoryHint ?? true,
        lpBaseUrl: stubCtx?.lpBaseUrl,
      });
  return {
    ...draft,
    intensity: 0,
    draftText: PRODUCT_RE.test(draft.draftText) ? helpOnly : draft.draftText,
  };
}

function clampIntensity(n: PromoIntensity): PromoIntensity {
  if (n === 2) return 2;
  if (n === 1) return 1;
  return 0;
}

/**
 * Soft-ground stub copy from title-first tokens (then OP), without an On “title” citation.
 * Preferring the title keeps eval `mustGroundIn` tokens in the paste text.
 */
function stubGroundCue(title: string, opText: string): string {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const t of [...significantTokens(title, 8), ...significantTokens(opText, 8)]) {
    if (seen.has(t)) continue;
    seen.add(t);
    tokens.push(t);
    if (tokens.length >= 4) break;
  }
  if (tokens.length === 0) return "";
  if (tokens.length === 1) return tokens[0]!;
  if (tokens.length === 2) return `${tokens[0]} / ${tokens[1]}`;
  return tokens.slice(0, 4).join(", ");
}

/**
 * Help-lane stub fallback (tests / no LLM key).
 * Must read like a Reddit comment: no title citation, no memory/policy echo.
 * Discussion threads get a take, not a coach framework.
 * `memoryHint` is ignored for copy (clamps stay elsewhere).
 */
export function buildStubDraft(input: {
  title: string;
  opText: string;
  intensity: PromoIntensity;
  subreddit: string;
  memoryHint?: boolean;
  lpBaseUrl?: string;
  campaign?: string;
  mediaLed?: boolean;
}): string {
  void input.memoryHint;
  void input.subreddit;
  void input.campaign;

  const op = input.opText.trim();
  const cue = stubGroundCue(input.title, op);
  const discussion =
    classifyHelpThreadArchetype({
      threadTitle: input.title,
      opText: input.opText,
    }) === "discussion";

  let helpFirst: string;
  if (discussion) {
    helpFirst = input.mediaLed
      ? cue
        ? `${cue} reads better as a personal take than a formula. I'd lean into whatever already feels like you and skip the trend checklist.`
        : `I'd treat this as a taste call, not a wardrobe rebuild. Lean into whatever already feels like you.`
      : cue
        ? `${cue} is interesting as a take. I'd say yes if it already feels like you, and skip it if you're only chasing the trend name.`
        : `I'd treat this as a taste call, not a wardrobe rebuild. Lean into whatever already feels like you.`;
  } else if (input.mediaLed) {
    helpFirst = cue
      ? `On the ${cue} side, what's the dressiest piece in what you posted, and are you aiming polished or more relaxed? Those two usually decide the path.`
      : `What's the dressiest piece in what you posted, and are you aiming polished or more relaxed? Those two usually decide the path.`;
  } else if (op.length > 40) {
    helpFirst = cue
      ? `I'd start from the ${cue} angle you already named and make one concrete call rather than a full rebuild. If dressiness or budget is still fuzzy, say which matters more.`
      : `I'd start from the constraint you already named and make one concrete call rather than a full rebuild. If dressiness or budget is still fuzzy, say which matters more.`;
  } else {
    helpFirst = cue
      ? `For ${cue}, what's the main constraint (work hours, heat, budget, or fit)? Name that and people can actually suggest pieces that fit.`
      : `What's the main constraint (work hours, heat, budget, or fit)? Name that and people can actually suggest pieces that fit.`;
  }

  if (input.intensity === 0) {
    return helpFirst;
  }

  if (input.intensity === 1) {
    return (
      helpFirst +
      ` I've been trying a small styling helper called GoStylens for the “keep it coherent” part (just the name, no link).`
    );
  }

  // Intensity 2 stub: disclosure + LP (soft-cta will normalize UTM).
  const lp = input.lpBaseUrl ?? "https://gostylens.app";
  return (
    helpFirst +
    ` Full disclosure: I'm the founder of GoStylens. If a lightweight system helper sounds useful: ${lp}`
  );
}

/**
 * Presence-lane stub (intensity 0, no product).
 * Short reaction — no On/For “title” opener, no coach framework.
 */
export function buildPresenceStubDraft(input: {
  title: string;
  opText: string;
  mediaLed?: boolean;
}): string {
  const cue = stubGroundCue(input.title, input.opText);
  if (input.mediaLed) {
    return cue
      ? `On the ${cue} vibe, I'd push one notch dressier or more relaxed so it reads on purpose. Mixed signals are what make a look feel unfinished.`
      : `I'd push one notch dressier or more relaxed so it reads on purpose. Mixed signals are what make a look feel unfinished.`;
  }
  const body = input.opText.trim();
  if (body.length > 40) {
    return cue
      ? `I'd keep the strongest ${cue} note from what you wrote and quiet the rest. That usually fixes the almost-there feeling faster than adding more.`
      : `I'd keep the strongest note from what you wrote and quiet the rest. That usually fixes the almost-there feeling faster than adding more.`;
  }
  if (cue) {
    return `${cue} can work if you commit to one note (sharp, soft, or loud) and drop whatever fights it.`;
  }
  return `Commit to one note (sharp, soft, or loud) and drop whatever fights it. Mixed signals are what make fits feel off.`;
}
