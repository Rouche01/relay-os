import {
  createLlmClient,
  parseLlmProviderId,
  resolveAnthropicApiKey,
  resolveGeminiApiKey,
  type LlmClient,
  type LlmContentPart,
  type LlmProviderId,
} from "@relay/llm";
import {
  classifyHelpThreadArchetype,
  formatHelpArchetypeOverlay,
  formatPresenceArchetypeOverlay,
  formatPersonaForPrompt,
  resolvePersona,
  type LanePersona,
} from "../../policy/persona.js";
import type { SubredditPlaybook } from "../../policy/playbook.js";
import { getCommunityConfig } from "../../reddit/config.js";
import {
  engageKindOf,
  type CommunityDraft,
  type PromoIntensity,
} from "../../types.js";
import {
  buildDraftMediaEvidence,
  type DraftMediaEvidence,
} from "./media-evidence.js";
import { loadDraftOpImages, type FetchedOpImage } from "./op-image.js";
import { inferOpMedia } from "./op-media.js";
import { formatLiveBanPhrasesForPrompt } from "../../eval/draft-score.js";
import {
  extractConstraintBrief,
  formatConstraintBriefForPrompt,
} from "./constraint-judge.js";
import {
  DISCLOSURE_RE,
  normalizeLpBase,
  PRODUCT_RE,
} from "./soft-cta.js";

export type { DraftMediaEvidence, ImageFailReason } from "./media-evidence.js";

/** Static help Voice when `draft.personaEnabled` is false (kill switch). */
const HELP_VOICE_FALLBACK: string[] = [
  "Voice (required):",
  "- Sound like a thoughtful commenter: casual, specific, a little opinionated. Write how a human types on Reddit.",
  "- Open by engaging the actual ask (quote or paraphrase one concrete detail from title/body).",
  "- One main suggestion OR one clear take (one beat only).",
  "- 2-3 short sentences. Aim under ~80 words. Contractions are fine (I'd / you're / that's).",
  "- Default: end with a statement, not a question.",
  "- Ask at most one clarifying question only when the ask is thin or a critical constraint (fit, rise, budget, dressiness) is missing and you cannot give a useful tip without it. Never tack a question onto a complete answer.",
  `- Ban AI/coach/retail tells (never use): ${formatLiveBanPhrasesForPrompt()},`,
  "  numbered frameworks (1) 2) 3)), polished catalog copy, semicolon-stacked brand pitches,",
  "  forced coach closers after a full answer, bullet templates, and generic capsule/wardrobe sermons.",
  "- Em dashes and en dashes: never. Prefer commas, periods, or parentheses.",
  "- Ground in THIS thread: reuse 2–3 concrete words or details from the title/OP (not generic advice that fits any post).",
  "- No markdown headings, no hashtags, no emoji stacks.",
  "",
];

/** Static presence Voice when personas are disabled. */
const PRESENCE_VOICE_FALLBACK: string[] = [
  "Voice (required):",
  "- 1-2 short sentences (3 only if still casual). Contractions fine (I'd / you're / that's).",
  "- Default for outfit / OOTD / \"look\" posts: compliment + one concrete detail you actually notice (color, shoes, bag, socks, vibe).",
  "- Do NOT coach. Ban stylist/systems talk: proportions, silhouette, rotation, anchor piece, mixing textures,",
  "  building a wardrobe, elevating the look, dressing up/down frameworks, \"if you're building…\".",
  "- A tip is rare; only when OP clearly asked for feedback. Never unsolicited advice on a flex/OOTD post.",
  "- Optional light humor is OK if it lands clean; never mean-spirited roast of OP.",
  `- Ban AI/coach/retail tells (never use): ${formatLiveBanPhrasesForPrompt()}.`,
  "- Em dashes and en dashes: never. Prefer commas, periods, or parentheses.",
  "- Name 1–2 concrete details from the title/OP or visible outfit so it is clearly about THIS post.",
  "- No markdown headings, no hashtags, no emoji stacks, no links.",
  "",
];

export { PRODUCT_RE } from "./soft-cta.js";

/** @deprecated Prefer DEFAULT_GEMINI_MODEL from @relay/llm — kept for callers. */
export const DRAFT_MODEL = "gemini-2.5-flash";

const OP_TEXT_MAX_CHARS = 4000;
const MEMORY_MAX_CHARS = 2000;
const DRAFT_TEXT_MAX_CHARS = 4000;

/** JSON Schema for draft structured output (Gemini + Anthropic tool). */
export const DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    draftText: {
      type: "string",
      description: "The Reddit comment to propose for human approval.",
    },
    intensity: {
      type: "integer",
      description:
        "0 help only, 1 soft name mention (no URL), 2 disclosure + one LP link.",
    },
    rationale: {
      type: "string",
      description: "One sentence on why this reply and intensity.",
    },
  },
  required: ["draftText", "intensity"],
};

export interface ParsedDraftJson {
  draftText: string;
  intensity: PromoIntensity;
  rationale?: string;
  provider?: LlmProviderId;
  model?: string;
  /** Detect vs attach — set by {@link generateDraftViaLlm}. */
  opMediaKind?: DraftMediaEvidence["opMediaKind"];
  imageAttached?: boolean;
  imageCount?: number;
  imageFailReason?: DraftMediaEvidence["imageFailReason"];
}

/** COMMUNITY_DRAFT_LLM=gemini|anthropic (default gemini). */
export function resolveDraftLlmProvider(
  env: NodeJS.ProcessEnv = process.env
): LlmProviderId {
  return parseLlmProviderId(env.COMMUNITY_DRAFT_LLM, "gemini");
}

/** Optional COMMUNITY_DRAFT_MODEL override. */
export function resolveDraftLlmModel(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const m = (env.COMMUNITY_DRAFT_MODEL ?? "").trim();
  return m || undefined;
}

export function draftLlmApiKey(
  provider: LlmProviderId,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (provider === "anthropic") {
    return resolveAnthropicApiKey(env.ANTHROPIC_API_KEY);
  }
  return resolveGeminiApiKey(env.GEMINI_API_KEY);
}

/** True when the selected provider has an API key configured. */
export function draftLlmConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(draftLlmApiKey(resolveDraftLlmProvider(env), env));
}

/** @deprecated Use draftLlmConfigured / draftLlmApiKey. */
export function geminiDraftKey(explicit?: string): string | undefined {
  return resolveGeminiApiKey(explicit);
}

export function createDraftLlmClient(
  env: NodeJS.ProcessEnv = process.env
): LlmClient {
  const provider = resolveDraftLlmProvider(env);
  const apiKey = draftLlmApiKey(provider, env);
  if (!apiKey) {
    throw new Error(
      provider === "anthropic"
        ? "ANTHROPIC_API_KEY unset"
        : "GEMINI_API_KEY unset"
    );
  }
  return createLlmClient({
    provider,
    apiKey,
    model: resolveDraftLlmModel(env),
  });
}

/** Past abort / spam / removal feedback should keep the reply help-only. */
export function prefersHelpFirstMemory(memoryBlock: string): boolean {
  return (
    /abort/i.test(memoryBlock) ||
    /spam|hard sell|too promo|intensity=2/i.test(memoryBlock) ||
    /tag=removed|comment removed|not publicly visible/i.test(memoryBlock)
  );
}

/**
 * Presence lane always ships intensity 0 in v1 (no product plugs).
 * Help-lane promo stays separate until karma/reply thresholds land later.
 */
export function presenceForcesIntensity0(draft: {
  kind?: string | null;
}): boolean {
  return engageKindOf(draft) === "presence";
}

function sharedThreadContext(
  draft: CommunityDraft,
  memoryBlock?: string,
  opts?: { imageAttached?: boolean; imageCount?: number }
): {
  opText: string;
  memorySection: string;
  mediaSection: string[];
} {
  const opText = (draft.opText ?? "").trim().slice(0, OP_TEXT_MAX_CHARS);
  const memory = (memoryBlock ?? "").trim().slice(0, MEMORY_MAX_CHARS);
  const memorySection = memory
    ? `Past human feedback (do not quote it; only become more conservative):\n${memory}`
    : "Past human feedback: none.";
  const media =
    draft.opMediaHint ??
    inferOpMedia({
      title: draft.threadTitle,
      opText,
      postUrl: draft.postUrl,
      permalink: draft.threadUrl,
    }).hint;

  if (opts?.imageAttached) {
    const n = Math.max(1, opts.imageCount ?? 1);
    const slideNote =
      n > 1
        ? `- ${n} gallery images are attached in order (slide 1…${n}). Use all of them; later slides are often alt angles or related items.`
        : "- You can see what they posted (outfit photo, product shot, or a screenshot of a product page).";
    return {
      opText,
      memorySection,
      mediaSection: [
        n > 1
          ? `PHOTO / MEDIA (required — ${n} OP images are attached to this message):`
          : "PHOTO / MEDIA (required — the OP image is attached to this message):",
        slideNote,
        "- Ground silhouette, colors, materials, footwear, fit, and proportions in what you see — not a generic answer to the title alone.",
        "- If the image(s) already show a specific item (style, material, brand, or price), react to THAT item. Do not recommend a different style as if they showed nothing.",
        "- If a price is readable in an image, do not ask what their budget is.",
        "- Still skip stock openers like \"From the pic, yeah\".",
        "- Tie the reply to the occasion/goal in the title and any details in the body.",
        "- Prefer one concrete take. Default to a statement ending; ask at most one question only if a key detail is still missing from both image and text and you cannot tip without it.",
        "- Do not invent brands or logos you cannot clearly read in the image(s).",
        "",
      ],
    };
  }

  const mediaSection = media
    ? [
        "PHOTO / MEDIA CONSTRAINT (required):",
        media,
        "- They attached photo(s) you cannot see. Do not invent colors, materials, brands, or prices.",
        "- Do not write a generic shopping recommendation that ignores the photo (e.g. naming a style/material when they may already be showing one).",
        "- Prefer fit/use advice that works regardless of the specific pair. Ask one short clarifying question about the photo only if a useful tip is impossible without it; otherwise end with a statement.",
        "- Briefly note they shared a photo if it helps, but skip stock openers like \"From the pic, yeah\".",
        "- Tie the reply to the occasion/goal in the title and any details in the body.",
        "- Never claim you can see the outfit clearly.",
        "",
      ]
    : [];
  return { opText, memorySection, mediaSection };
}

/** Help-lane prompt (advice / systems asks). */
export function buildDraftPrompt(
  draft: CommunityDraft,
  memoryBlock?: string,
  opts?: {
    warmupActive?: boolean;
    lpBaseUrl?: string;
    playbook?: SubredditPlaybook;
    /** True when an OP image is attached as a multimodal part. */
    imageAttached?: boolean;
    /** Number of attached gallery / OP images. */
    imageCount?: number;
    /** Override help persona pack (tests / config). */
    persona?: LanePersona | null;
    /** Skip thread-archetype overlay (tests). Default: config / true. */
    includeArchetypeOverlay?: boolean;
    /** Kill switch override; default from getCommunityConfig().draft.personaEnabled. */
    personaEnabled?: boolean;
    /** Appended after memory for one-shot quality repair retries. */
    repairAppendix?: string;
    /** Free-form OP constraint bullets (help scaffolding). */
    constraintBullets?: readonly string[];
  }
): string {
  const { opText, memorySection, mediaSection } = sharedThreadContext(
    draft,
    memoryBlock,
    { imageAttached: opts?.imageAttached, imageCount: opts?.imageCount }
  );
  const constraintSection = formatConstraintBriefForPrompt(
    opts?.constraintBullets
  );
  const lp = normalizeLpBase(opts?.lpBaseUrl ?? "https://gostylens.app");
  const pb = opts?.playbook;
  const draftCfg = getCommunityConfig().draft;
  const personaEnabled =
    opts?.personaEnabled ?? draftCfg.personaEnabled !== false;
  const persona =
    opts?.persona === null
      ? null
      : opts?.persona ??
        (personaEnabled
          ? resolvePersona({
              kind: "help",
              personaId: draftCfg.helpPersonaId,
            })
          : null);
  const personaSection =
    persona != null ? formatPersonaForPrompt(persona) : [];
  const includeArchetype =
    persona != null &&
    (opts?.includeArchetypeOverlay ?? draftCfg.archetypeOverlay !== false);
  const archetypeSection = includeArchetype
    ? formatHelpArchetypeOverlay(
        classifyHelpThreadArchetype({
          threadTitle: draft.threadTitle,
          opText: draft.opText,
        })
      )
    : [];
  const voiceSection =
    persona != null
      ? [
          "Voice (required):",
          "- Follow the persona stance, judgment, and rhythm above.",
          `- Ban AI/coach/retail tells (never use): ${formatLiveBanPhrasesForPrompt()},`,
          "  numbered frameworks (1) 2) 3)), polished catalog copy, semicolon-stacked brand pitches,",
          "  forced coach closers, bullet templates, and generic capsule/wardrobe sermons.",
          "- Em dashes and en dashes: never. Prefer commas, periods, or parentheses.",
          "- Ground in THIS thread: reuse 2–3 concrete words or details from the title/OP.",
          "- No markdown headings, no hashtags, no emoji stacks.",
          "",
        ]
      : HELP_VOICE_FALLBACK;
  const playbookSection = pb
    ? [
        "Subreddit playbook (required):",
        `- Rules: ${pb.rulesSummary}`,
        `- Max plug style: ${pb.plugStyle} (none→intensity 0, mention→0–1, disclose_link→0–2).`,
        `- Megathreads: ${pb.megathreadPolicy}.`,
        `- Max plugs/week on this sub: ${pb.maxPlugsPerWeek}.`,
        "",
      ]
    : [];
  const warmupSection = opts?.warmupActive
    ? [
        "WARMUP MODE (required):",
        "- Intensity must be 0.",
        "- Do not mention GoStylens, any product, or any link.",
        "- Pure concrete help only. This account is still building trust.",
        "",
      ]
    : [];

  const authorizedFactsRule =
    persona != null
      ? "- Only use authorized personal facts listed in the persona block; if none, invent nothing personal."
      : "- Do not invent a personal story, shops, or prices you were not given.";

  return [
    "You write one Reddit comment as a regular person in a fashion/styling sub, not a coach or chatbot.",
    "Product context (only for intensity rules below): GoStylens is a small styling helper. Stay help-first.",
    "",
    ...personaSection,
    ...archetypeSection,
    ...voiceSection,
    ...warmupSection,
    ...playbookSection,
    ...mediaSection,
    "Soft-CTA pattern (always):",
    "- Lead with concrete help for this thread. Product comes after help, never before.",
    "- Never hard-sell. The reader must get value if they ignore the product entirely.",
    "",
    "Intensity rules:",
    "- 0: concrete help only. Do not mention GoStylens. No links.",
    "- 1: help first, then one soft GoStylens *mention by name only*. No URL. No CTA button language.",
    `- 2: rare. Help first, then clear founder disclosure, then exactly one link: ${lp}`,
    "- Prefer 0. Use 1 only when a system/tool framing clearly fits. Use 2 only when disclosure feels natural.",
    "- If past feedback mentions abort, spam, hard sell, or too much promo, intensity must be 0 and GoStylens must not appear.",
    "",
    "Content rules:",
    "- Answer *this* thread only; ground every tip in the title, body, and attached image when present.",
    "- Reuse 2–3 concrete words or details from the title/OP so overlap with the thread is obvious.",
    "Constraint fidelity (required; OP prose wins over brand recall):",
    "- Treat every hard ask in the title/OP as binding: avoids (materials, brands, vibes), must-haves, budget/price signals, currency/region/availability, fit/body, occasion/gift context, soft-vs-heavy fabric wording, and similar.",
    "- A price they called too much / not worth it is a ceiling. Do not recommend at or above it, or suggest stretching past it.",
    "- Currency/locale cues matter (EUR, GBP, EU shops, etc.): prefer options they can actually buy there; do not default to US-only brands/shipping when the OP is clearly elsewhere.",
    "- Default to buy criteria (fiber/composition, construction, price band, where to look) when the ask is constrained. Name a brand or product only if it clearly satisfies every hard constraint you are using it for. If unsure, name none; use criteria plus \"check the label/composition on the product page.\"",
    "- Do not soft-violate constraints (e.g. cotton-poly blends when they rejected polyester; \"mostly cotton\" when they want no poly; heavy/GSM flex when they asked soft/gauze/brushed/comfort).",
    "- Do not ask for facts the OP already stated (budget, size, region, and similar), especially as a trailing closer.",
    "- Do not invent substitute attributes, personal tries, shops, or prices you were not given just to sound specific (readable text in an attached image is allowed).",
    opts?.imageAttached
      ? "- The image is attached; treat it as primary evidence. Do not answer the title in the abstract while ignoring what they showed."
      : "- If the body is empty/thin and the title refers to specific items/photos, do not invent those items.",
    authorizedFactsRule,
    "- Keep draftText under 900 characters.",
    "",
    `Subreddit: r/${draft.subreddit}`,
    `Title: ${draft.threadTitle}`,
    "Original post:",
    opText ||
      (opts?.imageAttached
        ? "(no body; use the title and the attached image)"
        : "(no body; use the title, and respect PHOTO / MEDIA CONSTRAINT if present)"),
    "",
    constraintSection,
    memorySection,
    ...(opts?.repairAppendix?.trim() ? [opts.repairAppendix.trim()] : []),
  ].join("\n");
}

/**
 * Presence-lane prompt: short take / tip / light joke on fashion threads.
 * Intensity is always 0 (no product, no links).
 */
export function buildPresenceDraftPrompt(
  draft: CommunityDraft,
  memoryBlock?: string,
  opts?: {
    playbook?: SubredditPlaybook;
    imageAttached?: boolean;
    imageCount?: number;
    /** Override presence persona pack (tests / config). */
    persona?: LanePersona | null;
    personaEnabled?: boolean;
    /** Skip thread-archetype overlay (tests). Default: config / true. */
    includeArchetypeOverlay?: boolean;
    /** Appended after memory for one-shot quality repair retries. */
    repairAppendix?: string;
  }
): string {
  const { opText, memorySection, mediaSection } = sharedThreadContext(
    draft,
    memoryBlock,
    { imageAttached: opts?.imageAttached, imageCount: opts?.imageCount }
  );
  const pb = opts?.playbook;
  const draftCfg = getCommunityConfig().draft;
  const personaEnabled =
    opts?.personaEnabled ?? draftCfg.personaEnabled !== false;
  const persona =
    opts?.persona === null
      ? null
      : opts?.persona ??
        (personaEnabled
          ? resolvePersona({
              kind: "presence",
              personaId: draftCfg.presencePersonaId,
            })
          : null);
  const personaSection =
    persona != null ? formatPersonaForPrompt(persona) : [];
  const includeArchetype =
    persona != null &&
    (opts?.includeArchetypeOverlay ?? draftCfg.archetypeOverlay !== false);
  const archetypeSection = includeArchetype
    ? formatPresenceArchetypeOverlay(
        classifyHelpThreadArchetype({
          threadTitle: draft.threadTitle,
          opText: draft.opText,
        })
      )
    : [];
  const voiceSection =
    persona != null
      ? [
          "Voice (required):",
          "- Follow the persona stance, judgment, and rhythm above.",
          "- Do NOT coach. Ban stylist/systems talk: proportions, silhouette, rotation, anchor piece, mixing textures,",
          "  building a wardrobe, elevating the look, dressing up/down frameworks, \"if you're building…\".",
          `- Ban AI/coach/retail tells (never use): ${formatLiveBanPhrasesForPrompt()}.`,
          "- Em dashes and en dashes: never. Prefer commas, periods, or parentheses.",
          "- Name 1–2 concrete details from the title/OP or visible outfit so it is clearly about THIS post.",
          "- No markdown headings, no hashtags, no emoji stacks, no links.",
          "",
        ]
      : PRESENCE_VOICE_FALLBACK;
  const playbookSection = pb
    ? [
        "Subreddit playbook (required):",
        `- Rules: ${pb.rulesSummary}`,
        `- Megathreads: ${pb.megathreadPolicy}.`,
        "- Presence lane: never plug a product on this reply.",
        "",
      ]
    : [];
  const authorizedFactsRule =
    persona != null
      ? "- Only use authorized personal facts listed in the persona block; if none, invent nothing personal."
      : "- Do not invent a personal story, shops, or prices you were not given.";

  return [
    "You write one short Reddit comment as a regular person in a fashion sub; presence lane, not advice-coach mode.",
    "Goal: sound like a friendly scroll-by comment. Prefer a simple compliment or one liked detail. Earn a glance, not a consult.",
    "",
    ...personaSection,
    ...archetypeSection,
    ...voiceSection,
    "PRESENCE MODE (required):",
    "- Intensity must be 0.",
    "- Do not mention GoStylens, any product, app, tool, or URL.",
    "- Do not soft-sell. Pure presence only.",
    "",
    ...playbookSection,
    ...mediaSection,
    "Content rules:",
    "- React to *this* thread only; ground the comment in the title, body, and attached image when present.",
    "- Reuse 1–2 concrete words or details from the title/OP so the comment is clearly about THIS post.",
    opts?.imageAttached
      ? "- The image is attached; name something visible you like. Do not ignore the outfit for abstract fashion theory."
      : "- If the body is thin and they posted a photo, keep it light from the title vibe; do not invent garments.",
    "- Do not invent prices, shops, or a personal story you were not given (readable text in an attached image is allowed).",
    authorizedFactsRule,
    "- Keep draftText under 280 characters.",
    "",
    `Subreddit: r/${draft.subreddit}`,
    `Title: ${draft.threadTitle}`,
    "Original post:",
    opText ||
      (opts?.imageAttached
        ? "(no body; use the title and the attached image)"
        : "(no body; use the title, and respect PHOTO / MEDIA CONSTRAINT if present)"),
    "",
    memorySection,
    ...(opts?.repairAppendix?.trim() ? [opts.repairAppendix.trim()] : []),
  ].join("\n");
}

/** Pick help vs presence prompt from draft.kind. */
export function buildDraftPromptForKind(
  draft: CommunityDraft,
  memoryBlock?: string,
  opts?: {
    warmupActive?: boolean;
    lpBaseUrl?: string;
    playbook?: SubredditPlaybook;
    imageAttached?: boolean;
    imageCount?: number;
    persona?: LanePersona | null;
    includeArchetypeOverlay?: boolean;
    personaEnabled?: boolean;
    repairAppendix?: string;
    constraintBullets?: readonly string[];
  }
): string {
  if (presenceForcesIntensity0(draft)) {
    return buildPresenceDraftPrompt(draft, memoryBlock, {
      playbook: opts?.playbook,
      imageAttached: opts?.imageAttached,
      imageCount: opts?.imageCount,
      persona: opts?.persona,
      personaEnabled: opts?.personaEnabled,
      includeArchetypeOverlay: opts?.includeArchetypeOverlay,
      repairAppendix: opts?.repairAppendix,
    });
  }
  return buildDraftPrompt(draft, memoryBlock, opts);
}

/**
 * Parse model JSON and clamp intensity.
 * Intensity 2 survives only when the comment already discloses.
 * Returns null when draftText is missing or too long.
 */
export function parseDraftModelJson(
  raw: string,
  memoryBlock?: string,
  opts?: { warmupActive?: boolean; presenceLane?: boolean }
): ParsedDraftJson | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const draftText = typeof obj.draftText === "string" ? obj.draftText.trim() : "";
  if (!draftText || draftText.length > DRAFT_TEXT_MAX_CHARS) return null;
  const helpFirst =
    Boolean(opts?.warmupActive) ||
    Boolean(opts?.presenceLane) ||
    Boolean(memoryBlock && prefersHelpFirstMemory(memoryBlock));
  if (helpFirst && PRODUCT_RE.test(draftText)) {
    return null;
  }
  if (opts?.presenceLane && draftText.length > 280) {
    return null;
  }

  const rationale =
    typeof obj.rationale === "string" && obj.rationale.trim()
      ? obj.rationale.trim()
      : undefined;

  return {
    draftText,
    intensity: clampModelIntensity(obj.intensity, draftText, memoryBlock, opts),
    rationale,
  };
}

export function clampModelIntensity(
  raw: unknown,
  draftText: string,
  memoryBlock?: string,
  opts?: { warmupActive?: boolean; presenceLane?: boolean }
): PromoIntensity {
  if (opts?.warmupActive || opts?.presenceLane) return 0;
  if (memoryBlock && prefersHelpFirstMemory(memoryBlock)) return 0;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (n === 2) return DISCLOSURE_RE.test(draftText) ? 2 : 1;
  if (n === 1) return 1;
  return 0;
}

export async function generateDraftViaLlm(input: {
  draft: CommunityDraft;
  memoryBlock?: string;
  client: LlmClient;
  warmupActive?: boolean;
  lpBaseUrl?: string;
  playbook?: SubredditPlaybook;
  model?: string;
  /** Injected multi-image fetch (tests). */
  loadImages?: typeof loadDraftOpImages;
  /**
   * Legacy single-image inject — wrapped as a 0–1 gallery.
   * Prefer {@link loadImages}.
   */
  loadImage?: (
    draft: Pick<CommunityDraft, "postUrl" | "threadUrl" | "imageUrl">
  ) => Promise<FetchedOpImage | null>;
  /** One-shot quality repair appendix (appended to the user prompt). */
  repairAppendix?: string;
  /**
   * Precomputed constraint bullets (skip re-extract on repair).
   * When omitted, help lane may extract via draft.constraintBrief.
   */
  constraintBullets?: readonly string[];
  /** Override draft.constraintBrief (tests). */
  constraintBrief?: boolean;
}): Promise<ParsedDraftJson> {
  const presenceLane = presenceForcesIntensity0(input.draft);
  const loadImages =
    input.loadImages ??
    (input.loadImage
      ? async (d: Pick<CommunityDraft, "postUrl" | "threadUrl" | "imageUrl">) => {
          const one = await input.loadImage!(d);
          return one ? [one] : [];
        }
      : loadDraftOpImages);
  let images: FetchedOpImage[] = [];
  let loadThrew = false;
  try {
    images = await loadImages(input.draft);
    for (const img of images) {
      console.log(
        `[draft:image] attached ${img.mimeType} ${img.bytes}B from ${img.sourceUrl.slice(0, 80)}`
      );
    }
    if (images.length > 1) {
      console.log(`[draft:image] gallery slides attached=${images.length}`);
    }
  } catch (err) {
    loadThrew = true;
    console.warn(
      `[draft:image] load failed; text-only media hint:`,
      err instanceof Error ? err.message : err
    );
  }

  const media = buildDraftMediaEvidence({
    draft: input.draft,
    imageCount: images.length,
    loadThrew,
  });
  const { imageAttached, imageCount } = media;

  let constraintBullets = (input.constraintBullets ?? [])
    .map((b) => b.trim())
    .filter(Boolean);
  const briefEnabled =
    input.constraintBrief ??
    getCommunityConfig().draft.constraintBrief !== false;
  // Skip brief on repair retries (appendix already carries fixes; avoid extra LLM call).
  if (
    !presenceLane &&
    briefEnabled &&
    input.constraintBullets === undefined &&
    !input.repairAppendix?.trim()
  ) {
    try {
      const brief = await extractConstraintBrief({
        client: input.client,
        threadTitle: input.draft.threadTitle,
        opText: input.draft.opText,
      });
      constraintBullets = brief.bullets;
      if (constraintBullets.length) {
        console.log(
          `[draft:constraints] brief bullets=${constraintBullets.length}`
        );
      }
    } catch (err) {
      console.warn(
        `[draft:constraints] brief failed; drafting without bullets:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  const prompt = buildDraftPromptForKind(input.draft, input.memoryBlock, {
    warmupActive: input.warmupActive || presenceLane,
    lpBaseUrl: input.lpBaseUrl,
    playbook: input.playbook,
    imageAttached,
    imageCount,
    ...(constraintBullets.length ? { constraintBullets } : {}),
    ...(input.repairAppendix?.trim()
      ? { repairAppendix: input.repairAppendix.trim() }
      : {}),
  });

  const content: string | LlmContentPart[] = imageAttached
    ? [
        { type: "text", text: prompt },
        ...images.map(
          (img): LlmContentPart => ({ type: "image_url", url: img.dataUrl })
        ),
      ]
    : prompt;

  const result = await input.client.completeJson({
    messages: [{ role: "user", content }],
    schema: DRAFT_JSON_SCHEMA,
    temperature: presenceLane ? 0.55 : 0.4,
    ...(input.model ? { model: input.model } : {}),
  });
  const parsed = parseDraftModelJson(result.text, input.memoryBlock, {
    warmupActive: input.warmupActive || presenceLane,
    presenceLane,
  });
  if (!parsed) {
    throw new Error(
      `${result.provider} draft JSON was empty or failed validation`
    );
  }
  return {
    ...parsed,
    intensity: presenceLane ? 0 : parsed.intensity,
    provider: result.provider,
    model: result.model,
    opMediaKind: media.opMediaKind,
    imageAttached: media.imageAttached,
    imageCount: media.imageCount,
    ...(media.imageFailReason
      ? { imageFailReason: media.imageFailReason }
      : {}),
  };
}

/** @deprecated Use generateDraftViaLlm + createDraftLlmClient. */
export async function generateGeminiDraft(input: {
  draft: CommunityDraft;
  memoryBlock?: string;
  apiKey?: string;
  warmupActive?: boolean;
  lpBaseUrl?: string;
  playbook?: SubredditPlaybook;
}): Promise<ParsedDraftJson> {
  const client = createLlmClient({
    provider: "gemini",
    apiKey: input.apiKey,
  });
  return generateDraftViaLlm({
    draft: input.draft,
    memoryBlock: input.memoryBlock,
    client,
    warmupActive: input.warmupActive,
    lpBaseUrl: input.lpBaseUrl,
    playbook: input.playbook,
  });
}
