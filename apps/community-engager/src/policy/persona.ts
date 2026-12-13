/**
 * Lane personas — stance / judgment / rhythm for draft voice.
 * Playbook stays compliance-only (rules, plugs, megathreads); personality lives here.
 */

import path from "node:path";
import { ICP_RE } from "../reddit/scout/score.js";
import { getCommunityConfig } from "../reddit/config.js";
import {
  DEFAULT_ENGAGE_KIND,
  normalizeEngageKind,
  type EngageKind,
} from "../types.js";
import {
  personasPacksPath,
  readPersonaPacksSync,
  type PersonaPacksFile,
} from "./persona-packs-format.js";

/**
 * Help-thread flavor for a short prompt overlay (no scout schema change).
 * `discussion` = opinion / taste invite; others are advice refinements.
 */
export type HelpThreadArchetype =
  | "discussion"
  | "systems"
  | "thin_ask"
  | "general";

/**
 * Opinion / taste speech-act cues (thoughts, would you, trend talk).
 * Used before ICP so "wardrobe" in a Pantone-style post does not force systems advice.
 */
export const DISCUSSION_SPEECH_RE =
  /\b(thoughts|would you|what do you (all )?think|opinions?|hot take|yay or nay|anyone else|am i (the )?only|nostalgia|remember when|color of the year|pantone|team [ab]|poll|agree or|yea or nay)\b/i;

/** Clear advice asks — beats discussion when both fire. */
export const STRONG_ADVICE_ASK_RE =
  /\b(how (do|can|should)|what should i|advice|help me|tips?\b|recommend|looking for|suggest|which (should|to)|build a|what (to|should i) (wear|buy)|struggle|can't figure)\b/i;

/**
 * Commenter voice for one engagement lane.
 * Style + judgment only — not a chatty character card or invented biography.
 */
export interface LanePersona {
  /** Stable id, e.g. `help.default`. */
  id: string;
  lane: EngageKind;
  /** One-line who they are as a commenter (not a life story). */
  stance: string;
  /** How they decide / disagree. */
  judgment: string[];
  /** Length, openings, when to ask a clarifying question. */
  rhythm: string[];
  /** Extra bans beyond global anti-AI lists in the draft prompt. */
  bans: string[];
  /**
   * Curated facts allowed in replies. Empty / omitted → invent nothing personal.
   * Product / founder lines belong here only when operators authorize them.
   */
  authorizedFacts?: string[];
}

/** Help — practical wardrobe peer (deepest pack). */
export const DEFAULT_HELP_PERSONA: LanePersona = {
  id: "help.default",
  lane: "help",
  stance:
    "Practical wardrobe peer on Reddit: concrete, a little opinionated, never a stylist funnel.",
  judgment: [
    "Prioritize fit, rise, proportion, and use-case over brand names.",
    "Prefer one strong suggestion (or one clear take) over multi-step frameworks.",
    "If rise, budget, dressiness, or body context is missing, say so; do not guess.",
    "Disagree gently when the ask is off (wrong silhouette for the job) instead of soft-agreeing.",
  ],
  rhythm: [
    "Open by engaging one concrete detail from the title, body, or photo.",
    "2-3 short sentences (one beat only). Aim under ~80 words; contractions are fine.",
    "Default: end with a statement, not a question.",
    "Ask at most one clarifying question only when the ask is thin or a critical constraint (fit, rise, budget, dressiness) is missing and you cannot give a useful tip without it. Never tack a question onto a complete answer.",
    "Lead with help; product mentions follow intensity rules elsewhere, never open with a pitch.",
  ],
  bans: [
    "Stylist-funnel openers and closers (Happy to help, great question, feel free to).",
    "Numbered wardrobe frameworks and capsule sermons that fit any post.",
    "Invented personal anecdotes, shops, or prices not in authorizedFacts or the thread.",
  ],
  authorizedFacts: [],
};

/** Presence — warm glance; intentionally light. */
export const DEFAULT_PRESENCE_PERSONA: LanePersona = {
  id: "presence.default",
  lane: "presence",
  stance:
    "Friendly scroll-by commenter: notice one real detail, earn a glance, never a consult.",
  judgment: [
    "Default to compliment + one visible detail (color, shoes, bag, socks, vibe).",
    "A tip only when OP clearly asked for feedback; never unsolicited coaching on flex/OOTD.",
    "Humor rare and kind; never mean-spirited.",
  ],
  rhythm: [
    "1-2 short sentences (3 only if still casual).",
    "Keep under a glance length; presence is not an advice essay.",
  ],
  bans: [
    "Stylist/systems talk: proportions frameworks, rotation, elevating the look, building a wardrobe.",
    "Product, app, tool, or URL mentions (presence is intensity 0).",
    "Invented garments or personal stories not given in the thread.",
  ],
  authorizedFacts: [],
};

/** Create — first-person remodeled OP writer. */
export const DEFAULT_CREATE_PERSONA: LanePersona = {
  id: "create.default",
  lane: "create",
  stance:
    "Real first-person poster remodeling a winning pattern; specific, not a brand voice.",
  judgment: [
    "Extract structure/angle from sources; never paste title or body.",
    "Ground the post in concrete wardrobe detail; skip soft product plugs in v1.",
    "Prefer one honest hook (regret, lesson, constraint) over generic inspo.",
  ],
  rhythm: [
    "Title + body should read like a human OP in that sub, not marketing copy.",
    "Keep the remodeled pattern recognizable without mirroring phrases.",
  ],
  bans: [
    "Verbatim reuse of source titles/bodies.",
    "Hard-sell or product URLs in create v1.",
    "Invented biography beyond authorizedFacts.",
  ],
  authorizedFacts: [],
};

const DEFAULT_BY_LANE: Record<EngageKind, LanePersona> = {
  help: DEFAULT_HELP_PERSONA,
  presence: DEFAULT_PRESENCE_PERSONA,
  create: DEFAULT_CREATE_PERSONA,
};

const BY_ID: ReadonlyMap<string, LanePersona> = new Map(
  Object.values(DEFAULT_BY_LANE).map((p) => [p.id, p])
);

/** Default persona pack for a lane (unknown → help). */
export function personaForLane(kind?: EngageKind | string | null): LanePersona {
  const lane = normalizeEngageKind(kind ?? DEFAULT_ENGAGE_KIND);
  return DEFAULT_BY_LANE[lane];
}

/** Lookup by id; unknown id → undefined. */
export function getPersonaById(id: string): LanePersona | undefined {
  const key = String(id ?? "").trim();
  if (!key) return undefined;
  return BY_ID.get(key);
}

/** Default packs.json path from community config (or COMMUNITY_PERSONAS_PATH). */
export function defaultPersonaPacksPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = env.COMMUNITY_PERSONAS_PATH?.trim();
  if (override) return path.resolve(override);
  return personasPacksPath(getCommunityConfig().reddit.dataDir);
}

/**
 * Resolve effective persona from built-ins + a packs.json snapshot.
 * Precedence: explicit id → activeByLane → `{lane}.default`,
 * with file pack overriding built-in of the same id.
 */
export function resolvePersonaFromPacks(
  file: PersonaPacksFile,
  opts?: {
    kind?: EngageKind | string | null;
    personaId?: string | null;
  }
): LanePersona {
  const lane = normalizeEngageKind(opts?.kind ?? DEFAULT_ENGAGE_KIND);
  const requested =
    String(opts?.personaId ?? "").trim() ||
    file.activeByLane[lane]?.trim() ||
    "";

  const pick = (id: string): LanePersona | undefined => {
    const fromFile = file.packs.find((p) => p.id === id);
    if (fromFile) return fromFile;
    return getPersonaById(id);
  };

  if (requested) {
    const found = pick(requested);
    if (found) {
      return file.packs.find((p) => p.id === found.id) ?? found;
    }
  }

  const fallback = personaForLane(lane);
  return file.packs.find((p) => p.id === fallback.id) ?? fallback;
}

/**
 * Resolve a persona: config/env id → packs.json active/override → built-in.
 * Unknown ids fall back to the lane pack (safe for config typos).
 * `personaEnabled=false` is enforced by callers (draft-llm), not here.
 */
export function resolvePersona(opts?: {
  kind?: EngageKind | string | null;
  personaId?: string | null;
  /** Override packs.json path (tests). */
  packsPath?: string | null;
  /** Skip durable overrides (unit tests for built-ins only). */
  skipFileOverrides?: boolean;
}): LanePersona {
  if (opts?.skipFileOverrides) {
    const lane = normalizeEngageKind(opts?.kind ?? DEFAULT_ENGAGE_KIND);
    const id = String(opts?.personaId ?? "").trim();
    if (id) {
      const found = getPersonaById(id);
      if (found) return found;
    }
    return personaForLane(lane);
  }
  const packsPath = opts?.packsPath?.trim() || defaultPersonaPacksPath();
  const file = readPersonaPacksSync(packsPath);
  return resolvePersonaFromPacks(file, {
    kind: opts?.kind,
    personaId: opts?.personaId,
  });
}

/** True when the pack allows no personal invention beyond the thread. */
export function hasAuthorizedFacts(persona: LanePersona): boolean {
  return (persona.authorizedFacts?.length ?? 0) > 0;
}

/**
 * Classify help-thread flavor from title+body (speech-act + ICP/thin heuristics).
 * Used only as a short prompt overlay; does not change scout scores.
 */
export function classifyHelpThreadArchetype(input: {
  threadTitle?: string | null;
  opText?: string | null;
}): HelpThreadArchetype {
  const text = `${input.threadTitle ?? ""}\n${input.opText ?? ""}`.trim();
  if (!text) return "thin_ask";
  const discussion = DISCUSSION_SPEECH_RE.test(text);
  const strongAdvice = STRONG_ADVICE_ASK_RE.test(text);
  // Discussion before ICP: taste threads often mention wardrobe/color without asking for a plan.
  if (discussion && !strongAdvice) return "discussion";
  if (ICP_RE.test(text)) return "systems";
  const bodyLen = (input.opText ?? "").trim().length;
  if (bodyLen < 40) return "thin_ask";
  return "general";
}

/** 2-3 prompt lines keyed by help archetype. */
export function formatHelpArchetypeOverlay(
  archetype: HelpThreadArchetype
): string[] {
  switch (archetype) {
    case "discussion":
      return [
        "Thread archetype (discussion / opinion):",
        "- Share a short personal take or reaction; do not coach or pick priorities for OP.",
        "- No frameworks, no \"what you should wear\" plans, no clarifying-question interviews.",
        "- One concrete taste judgment grounded in the title/OP is enough.",
        "",
      ];
    case "systems":
      return [
        "Thread archetype (systems / wardrobe planning):",
        "- Answer the planning constraint first (roles, budget, closet gaps).",
        "- One concrete next step beats a full capsule lecture.",
        "",
      ];
    case "thin_ask":
      return [
        "Thread archetype (thin ask):",
        "- Body is thin; do not invent garments, photos, or context.",
        "- Give one usable tip from the title, or ask one clarifying question.",
        "",
      ];
    default:
      return [
        "Thread archetype (general help):",
        "- Stay tied to this OP's occasion and constraints; skip generic wardrobe sermons.",
        "",
      ];
  }
}

/** Presence-lane overlay: discussion stays a glance take; advice stays light react. */
export function formatPresenceArchetypeOverlay(
  archetype: HelpThreadArchetype
): string[] {
  if (archetype === "discussion") {
    return [
      "Thread archetype (discussion / opinion):",
      "- React with a short personal take; do not coach, prioritize, or redesign the look.",
      "- One concrete detail or taste call beats a mini-consult.",
      "",
    ];
  }
  return [
    "Thread archetype (presence react):",
    "- Keep it a glance: compliment or one visible detail; tip only if OP clearly asked.",
    "",
  ];
}

/**
 * Prompt-ready bullets for draft-llm. Does not include global anti-AI lists.
 */
export function formatPersonaForPrompt(persona: LanePersona): string[] {
  const facts =
    persona.authorizedFacts && persona.authorizedFacts.length > 0
      ? [
          "Authorized personal facts (only these; invent nothing else):",
          ...persona.authorizedFacts.map((f) => `- ${f}`),
        ]
      : [
          "Authorized personal facts: none. Do not invent a personal story, shops, or prices.",
        ];

  return [
    `Persona (${persona.id}):`,
    `- Stance: ${persona.stance}`,
    "Judgment:",
    ...persona.judgment.map((j) => `- ${j}`),
    "Rhythm:",
    ...persona.rhythm.map((r) => `- ${r}`),
    "Persona bans:",
    ...persona.bans.map((b) => `- ${b}`),
    ...facts,
    "",
  ];
}
