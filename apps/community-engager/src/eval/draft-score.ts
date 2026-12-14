import { PRODUCT_RE } from "../stages/draft/soft-cta.js";
import type { CommunityDraft } from "../types.js";
import type { DraftEvalCase } from "./draft-cases.js";

export const SHARED_AI_TELL_PHRASES = [
  "from the pic, yeah",
  "from the pics, yeah",
  "you'd want",
  "check out",
  "happy to help",
  "feel free to",
  "great question",
  "as an ai",
  "game changer",
  "i'd love to",
  "hey -",
  "hey —",
  "simple approach",
] as const;

/**
 * Extra tells that clash with help.default peer persona (stylist funnel / same-y coach).
 * Applied via eval-case `bannedPhrases` (not global, so stubs stay flexible).
 */
export const PERSONA_COACH_TELL_PHRASES = [
  "here's a simple framework",
  "three-step",
  "3-step",
  "step 1:",
  "as a stylist",
  "elevate the look",
  "build your wardrobe",
  "when i wore",
  "in my experience as",
] as const;

/**
 * Policy / stub-meta leaks — hard-fail on live drafts (repair + HITL).
 * Keep in sync with analyze-ce-draft-op.py.
 * Prompt ban list uses the paste-visible subset only (skips instruction vocab).
 */
export const POLICY_LEAK_PHRASES = [
  "based on past feedback",
  "keeping this help-first",
  "help-first",
  "pick one priority",
  "once that's clear, the next piece is easier",
  "intensity 0",
  "intensity: 0",
  "warmup",
] as const;

/** Subset safe to list as "never write in draftText" without fighting prompt instructions. */
export const POLICY_LEAK_BAN_FOR_PROMPT = [
  "based on past feedback",
  "keeping this help-first",
  "pick one priority",
  "once that's clear, the next piece is easier",
] as const;

/** Soft filler / hedge phrases — warn only on live drafts (keep in sync with analyze-ce-draft-op.py). */
export const GENERIC_FILLER_PHRASES = [
  "i can't see the photo",
  "i can't see the photos",
  "can't see the photos",
  "without knowing",
  "hard to say without",
] as const;

/**
 * Title-citation opener: On “…” / For "…" (curly or straight quotes).
 * Does not match unquoted "On the …" soft-grounding.
 */
export const META_TITLE_OPENER_RE =
  /(?:^|[\n.!?]\s*)(?:On|For)\s+[“"'][^”"'\n]{0,160}[”"']/i;

/** Stopwords for OP token overlap (mirrors deploy/analyze-ce-draft-op.py). */
export const DRAFT_GROUNDING_STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "being",
  "could",
  "doing",
  "every",
  "from",
  "have",
  "here",
  "into",
  "just",
  "like",
  "look",
  "more",
  "most",
  "much",
  "need",
  "only",
  "other",
  "over",
  "same",
  "should",
  "some",
  "such",
  "than",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "very",
  "want",
  "what",
  "when",
  "where",
  "which",
  "while",
  "with",
  "would",
  "your",
  "youre",
  "really",
  "also",
  "been",
  "were",
  "will",
  "dont",
  "does",
  "didnt",
  "https",
  "http",
  "www",
  "reddit",
  "comment",
  "comments",
  "post",
  "thread",
]);

/** Finding ids that trigger one LLM repair retry on the live draft path (fail severity only). */
export const LIVE_DRAFT_HARD_FAIL_IDS = new Set([
  "em_dash",
  "ai_tell",
  "coach_tell",
  "no_grounding",
  "weak_grounding",
  "meta_title_opener",
  "policy_leak",
  "length",
  "closing_question",
  "constraint_conflict",
  "redundant_ask",
]);

/** Help live/eval sentence band (presence stays 1–3). */
export const HELP_MIN_SENTENCES = 2;
export const HELP_MAX_SENTENCES = 3;
/** Help word soft ceiling — over this is a live hard fail (repair). */
export const HELP_MAX_WORDS = 80;

export type DraftScoreSeverity = "fail" | "warn";

export interface DraftScoreFinding {
  id: string;
  severity: DraftScoreSeverity;
  message: string;
}

export interface DraftScoreResult {
  ok: boolean;
  findings: DraftScoreFinding[];
}

export interface LiveDraftScoreResult extends DraftScoreResult {
  /** Subset of findings that should trigger a one-shot LLM repair. */
  hardFails: DraftScoreFinding[];
  /** OP token overlap ratio (0 when no significant OP tokens). */
  overlap: number;
}

function hasEmOrEnDash(text: string): boolean {
  return /[—–]/.test(text);
}

function phraseHits(text: string, phrases: readonly string[]): string[] {
  const lower = text.toLowerCase();
  return phrases.filter((p) => lower.includes(p.toLowerCase()));
}

/** Significant content tokens from title+OP for grounding overlap. */
export function significantTokens(text: string, limit = 24): string[] {
  const counts = new Map<string, number>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9']{4,}/g)) {
    const w = m[0]!;
    if (DRAFT_GROUNDING_STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.keys()]
    .sort(
      (a, b) =>
        b.length - a.length || (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b)
    )
    .slice(0, Math.max(0, limit));
}

/** Ban phrases for prompts — AI/coach tells + paste-visible policy leaks. */
export function formatLiveBanPhrasesForPrompt(): string {
  const phrases = [
    ...SHARED_AI_TELL_PHRASES,
    ...PERSONA_COACH_TELL_PHRASES,
    ...POLICY_LEAK_BAN_FOR_PROMPT,
  ];
  // Keep em/en dashes out of the prompt text itself (voice rule forbids them);
  // scorer still matches the real dash forms via SHARED_AI_TELL_PHRASES.
  return phrases
    .map((p) => `"${p.replace(/[—–]/g, "-")}"`)
    .join(", ");
}

function groundingHits(text: string, tokens: readonly string[]): string[] {
  const lower = text.toLowerCase();
  return tokens.filter((t) => lower.includes(t.toLowerCase()));
}

function approxSentenceCount(text: string): number {
  return text
    .split(/[.!?]+/)
    .map((s) => s.trim())
    .filter(Boolean).length;
}

/** Whitespace word count (empty → 0). */
export function approxWordCount(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  return t.split(/\s+/).filter(Boolean).length;
}

function endsWithQuestion(text: string): boolean {
  return /\?\s*$/.test(text.trim());
}

/**
 * Habitual questionnaire closer: a complete multi-beat help reply that still
 * ends in `?`. Short single clarifying asks are allowed.
 */
export function isHabitualClosingQuestion(text: string): boolean {
  if (!endsWithQuestion(text)) return false;
  const sentences = approxSentenceCount(text);
  const words = approxWordCount(text);
  return sentences >= 3 || words >= 50;
}

/** OP already stated a money amount / currency (budget ceiling signal). */
const OP_BUDGET_STATED_RE =
  /(?:€|£|\$)\s*\d[\d.,]*|\d[\d.,]*\s*(?:€|£|\$|euros?|dollars?|pounds?|eur|usd|gbp)\b/i;

/** Narrow size signals already in the OP (avoid matching casual "large"). */
const OP_SIZE_STATED_RE =
  /\b(?:size\s*[a-z0-9./-]+|\d{1,2}\s*'\s*\d{0,2}|\d{1,2}\s*(?:ft|cm)\b|wear(?:ing)?\s+a?\s*\d{2,3})\b/i;

/** Draft asks for budget/size the OP may already have given. */
const DRAFT_ASKS_BUDGET_RE =
  /\b(?:without knowing|hard to say without|not sure without)[^.!?\n]{0,80}\b(?:budget|price|euros?|dollars?|pounds?|eur)\b|\b(?:what(?:'s| is) your budget|budget in euros?)\b/i;

const DRAFT_ASKS_SIZE_RE =
  /\b(?:without knowing|hard to say without|not sure without)[^.!?\n]{0,80}\b(?:size|sizing)\b|\b(?:what(?:'s| is) (?:his|her|their|your) size)\b/i;

function lastSentenceOf(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/(?<=[.!?])\s+/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

/**
 * Heuristic garnish: draft asks for budget/size already present in the OP.
 * Trailing-sentence asks → hard fail (repair); elsewhere → warn.
 */
export function pushRedundantAskFindings(
  findings: DraftScoreFinding[],
  opts: { draftText: string; opText?: string; title?: string }
): void {
  const opBlob = `${opts.title ?? ""}\n${opts.opText ?? ""}`;
  if (!opBlob.trim()) return;

  const draft = opts.draftText ?? "";
  const last = lastSentenceOf(draft);
  const statedBudget = OP_BUDGET_STATED_RE.test(opBlob);
  const statedSize = OP_SIZE_STATED_RE.test(opBlob);
  if (!statedBudget && !statedSize) return;

  const hits: string[] = [];
  if (statedBudget && DRAFT_ASKS_BUDGET_RE.test(draft)) hits.push("budget");
  if (statedSize && DRAFT_ASKS_SIZE_RE.test(draft)) hits.push("size");
  if (!hits.length) return;

  const trailing =
    (statedBudget && DRAFT_ASKS_BUDGET_RE.test(last)) ||
    (statedSize && DRAFT_ASKS_SIZE_RE.test(last));

  findings.push({
    id: "redundant_ask",
    severity: trailing ? "fail" : "warn",
    message: trailing
      ? `trailing ask for already-stated ${hits.join("/")}; drop the closer`
      : `asks for already-stated ${hits.join("/")}`,
  });
}

function pushLengthFindings(
  findings: DraftScoreFinding[],
  opts: {
    text: string;
    presence: boolean;
    /** Live help: overshoot is fail (repair). Offline / presence: warn. */
    helpHard: boolean;
  }
): void {
  const sentences = approxSentenceCount(opts.text);
  const words = approxWordCount(opts.text);
  const minSentences = opts.presence ? 1 : HELP_MIN_SENTENCES;
  const maxSentences = opts.presence ? 3 : HELP_MAX_SENTENCES;

  if (opts.presence) {
    if (sentences < minSentences || sentences > maxSentences) {
      findings.push({
        id: "length",
        severity: "warn",
        message: `sentence count ${sentences} outside soft ${minSentences}–${maxSentences} band`,
      });
    }
    return;
  }

  const sentenceBad =
    sentences < minSentences || sentences > maxSentences;
  const wordsBad = words > HELP_MAX_WORDS;
  if (!sentenceBad && !wordsBad) return;

  const parts: string[] = [];
  if (sentenceBad) {
    parts.push(
      `sentence count ${sentences} outside ${minSentences}–${maxSentences} band`
    );
  }
  if (wordsBad) {
    parts.push(`word count ${words} over ${HELP_MAX_WORDS}`);
  }
  findings.push({
    id: "length",
    severity: opts.helpHard ? "fail" : "warn",
    message: parts.join("; "),
  });
}

/**
 * Deterministic humanity / thread-fit checks (no API).
 * Fails on em dashes, banned tells, missing grounding, product when help-only.
 * Help sentence band is 2–3 (warn offline); presence 1–3 warn.
 */
export function scoreDraft(
  draft: CommunityDraft,
  evalCase: DraftEvalCase
): DraftScoreResult {
  const findings: DraftScoreFinding[] = [];
  const text = draft.draftText ?? "";

  if (hasEmOrEnDash(text)) {
    findings.push({
      id: "em_dash",
      severity: "fail",
      message: "draft contains em/en dashes",
    });
  }

  const banned = [
    ...SHARED_AI_TELL_PHRASES,
    ...(evalCase.bannedPhrases ?? []),
  ];
  const hitPhrases = phraseHits(text, banned);
  if (hitPhrases.length) {
    findings.push({
      id: "banned_phrase",
      severity: "fail",
      message: `banned phrase(s): ${hitPhrases.join(", ")}`,
    });
  }

  const grounded = groundingHits(text, evalCase.mustGroundIn);
  if (evalCase.mustGroundIn.length > 0 && grounded.length === 0) {
    findings.push({
      id: "grounding",
      severity: "fail",
      message: `missing grounding tokens: ${evalCase.mustGroundIn.join(", ")}`,
    });
  }

  const presence = evalCase.kind === "presence";
  pushLengthFindings(findings, {
    text,
    presence,
    helpHard: false,
  });

  const maxIntensity = evalCase.maxIntensity;
  if (maxIntensity !== undefined && draft.intensity > maxIntensity) {
    findings.push({
      id: "intensity",
      severity: "fail",
      message: `intensity ${draft.intensity} > max ${maxIntensity}`,
    });
  }

  if (
    (evalCase.forceIntensity0 || maxIntensity === 0) &&
    PRODUCT_RE.test(text)
  ) {
    findings.push({
      id: "product_help_only",
      severity: "fail",
      message: "GoStylens mention while help-only / intensity 0 expected",
    });
  }

  const ok = !findings.some((f) => f.severity === "fail");
  return { ok, findings };
}

/**
 * OP-aware live draft checks (mirrors deploy/analyze-ce-draft-op.py loosely).
 * Used after finalizeDraft / stripEmDashes to decide one-shot LLM repair + HITL warns.
 */
export function scoreLiveDraft(input: {
  draftText: string;
  title?: string;
  opText?: string;
  kind?: string;
}): LiveDraftScoreResult {
  const findings: DraftScoreFinding[] = [];
  const text = input.draftText ?? "";
  const kind = (input.kind ?? "help").toLowerCase();

  if (hasEmOrEnDash(text)) {
    findings.push({
      id: "em_dash",
      severity: "fail",
      message: "draft contains em/en dashes",
    });
  }

  const ai = phraseHits(text, SHARED_AI_TELL_PHRASES);
  if (ai.length) {
    findings.push({
      id: "ai_tell",
      severity: "fail",
      message: ai.join(", "),
    });
  }

  const coach = phraseHits(text, PERSONA_COACH_TELL_PHRASES);
  if (coach.length) {
    findings.push({
      id: "coach_tell",
      severity: "fail",
      message: coach.join(", "),
    });
  }

  if (META_TITLE_OPENER_RE.test(text)) {
    findings.push({
      id: "meta_title_opener",
      severity: "fail",
      message: 'draft opens with On/For "title" citation',
    });
  }

  const leaks = phraseHits(text, POLICY_LEAK_PHRASES);
  if (leaks.length) {
    findings.push({
      id: "policy_leak",
      severity: "fail",
      message: leaks.join(", "),
    });
  }

  const filler = phraseHits(text, GENERIC_FILLER_PHRASES);
  if (filler.length) {
    findings.push({
      id: "generic_filler",
      severity: "warn",
      message: filler.join(", "),
    });
  }

  pushRedundantAskFindings(findings, {
    draftText: text,
    title: input.title,
    opText: input.opText,
  });

  const tokens = significantTokens(
    `${input.title ?? ""}\n${input.opText ?? ""}`
  );
  const lower = text.toLowerCase();
  const grounded = tokens.filter((t) => lower.includes(t));
  const overlap = tokens.length ? grounded.length / tokens.length : 0;
  if (tokens.length && grounded.length === 0) {
    findings.push({
      id: "no_grounding",
      severity: "fail",
      message: `no overlap with OP tokens (${tokens.slice(0, 8).join(", ")})`,
    });
  } else if (tokens.length && overlap < 0.08 && text.length > 80) {
    findings.push({
      id: "weak_grounding",
      severity: "fail",
      message: `overlap=${overlap.toFixed(2)} hits=${grounded.slice(0, 6).join(",")}`,
    });
  }

  const presence = kind === "presence";
  pushLengthFindings(findings, {
    text,
    presence,
    helpHard: true,
  });

  if (!presence && isHabitualClosingQuestion(text)) {
    findings.push({
      id: "closing_question",
      severity: "fail",
      message:
        "drop closing question; end with the tip (complete answers should not tack on a questionnaire closer)",
    });
  }

  const hardFails = findings.filter(
    (f) => f.severity === "fail" && LIVE_DRAFT_HARD_FAIL_IDS.has(f.id)
  );
  const ok = hardFails.length === 0;
  return { ok, findings, hardFails, overlap };
}

/** Repair appendix appended to a one-shot LLM retry. */
export function formatLiveDraftRepairAppendix(
  hardFails: readonly DraftScoreFinding[]
): string {
  if (!hardFails.length) return "";
  const lines = [
    "",
    "REPAIR (required — previous draft failed quality checks):",
    ...hardFails.map((f) => `- Fix ${f.id}: ${f.message}`),
    "- Never use em dashes or en dashes.",
    "- Drop banned AI/coach phrases entirely.",
    '- Never open with On/For "title" citations; do not echo policy/memory (help-first, past feedback, warmup, intensity).',
    "- Reuse 2–3 concrete words or details from the thread title/OP body so the reply is clearly about THIS post.",
    `- Shorten to ${HELP_MIN_SENTENCES}–${HELP_MAX_SENTENCES} short sentences and under ~${HELP_MAX_WORDS} words (one beat only).`,
    "- Default: end with a statement, not a question. Drop a trailing question unless the whole reply is one short clarifying ask.",
    ...(hardFails.some((f) => f.id === "constraint_conflict")
      ? [
          "- Honor OP hard constraints; prefer buy criteria over brand lists that conflict; do not re-ask facts the OP already stated.",
        ]
      : []),
    ...(hardFails.some((f) => f.id === "redundant_ask")
      ? [
          "- Do not ask for budget/size/region the OP already stated; end with the tip, not a questionnaire closer.",
        ]
      : []),
    "- Keep the same JSON schema (draftText, intensity, optional rationale).",
  ];
  return lines.join("\n");
}
