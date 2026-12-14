/**
 * Live constraint fidelity judge: does this help draft contradict the OP?
 * Gates quality (unlike advisory eval judgeDraft). No product DB / web lookup.
 */
import type { LlmClient } from "@relay/llm";
import type { DraftScoreFinding } from "../../eval/draft-score.js";

export const CONSTRAINT_CONFLICT_ID = "constraint_conflict" as const;

export interface ConstraintBrief {
  /** Free-form focus lines; never override OP prose. */
  bullets: string[];
}

export interface ConstraintJudgeResult {
  ok: boolean;
  /** Short conflict lines for repair appendix + HITL. */
  conflicts: string[];
}

const BRIEF_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    bullets: {
      type: "array",
      items: { type: "string" },
      description:
        "3-7 short hard constraints / must-haves from the OP; empty if none",
    },
  },
  required: ["bullets"],
};

const JUDGE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    ok: {
      type: "boolean",
      description:
        "True if the draft does not contradict hard constraints in the OP",
    },
    conflicts: {
      type: "array",
      items: { type: "string" },
      description:
        "Short conflict lines when ok is false; empty array when ok is true",
    },
  },
  required: ["ok", "conflicts"],
};

function asStringArray(v: unknown, max = 8): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === "string")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, max);
}

/** Prompt block for help drafts; empty string when no bullets. */
export function formatConstraintBriefForPrompt(
  bullets: readonly string[] | undefined
): string {
  const lines = (bullets ?? [])
    .map((b) => b.trim())
    .filter(Boolean)
    .slice(0, 7);
  if (!lines.length) return "";
  return [
    "CONSTRAINTS (from OP; required focus; if these disagree with the OP body, trust the OP):",
    ...lines.map((b) => `- ${b}`),
    "",
  ].join("\n");
}

/**
 * Free-form constraint brief for prompt focus (help lane scaffolding).
 * Does not invent a keyed ontology; returns [] when nothing hard is stated.
 */
export async function extractConstraintBrief(input: {
  client: LlmClient;
  threadTitle: string;
  opText?: string;
}): Promise<ConstraintBrief> {
  const prompt = [
    "List the hard constraints and must-haves from this Reddit fashion OP as short bullets.",
    "Return JSON only matching the schema.",
    "",
    "Include avoids, must-haves, budget/price ceilings, currency/region, fit/body, gift/occasion,",
    "and fabric-feel wording when the OP states them. Do not invent facts. If none, return bullets: [].",
    "Prefer 3-7 bullets; each one short clause.",
    "",
    `Title: ${input.threadTitle.trim() || "(none)"}`,
    "Original post:",
    (input.opText ?? "").trim() || "(empty)",
  ].join("\n");

  const result = await input.client.completeJson({
    messages: [{ role: "user", content: prompt }],
    schema: BRIEF_SCHEMA,
  });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result.text) as Record<string, unknown>;
  } catch {
    throw new Error("constraint brief JSON parse failed");
  }

  return { bullets: asStringArray(parsed.bullets, 7) };
}

/**
 * LLM check: draft vs OP hard asks (materials, budget ceiling, locale, etc.).
 * Optional bullets are focus aids only; OP prose is authority.
 */
export async function judgeConstraintFidelity(input: {
  client: LlmClient;
  threadTitle: string;
  opText?: string;
  draftText: string;
  constraintBullets?: readonly string[];
}): Promise<ConstraintJudgeResult> {
  const bullets = (input.constraintBullets ?? [])
    .map((b) => b.trim())
    .filter(Boolean)
    .slice(0, 12);

  const prompt = [
    "You check whether a Reddit fashion help reply contradicts the original post.",
    "Return JSON only matching the schema.",
    "",
    "Authority: the title and OP body win. Optional bullet list is a focus aid only;",
    "if bullets disagree with the OP, trust the OP.",
    "",
    "Fail (ok=false) when the reply likely violates a hard ask, for example:",
    "- Recommends materials/brands that conflict with a stated avoid (e.g. poly blends when they rejected polyester).",
    "- Recommends at/above a price they called too much / not worth it, or tells them to stretch past it.",
    "- Defaults to US-only brands/shipping when the OP is clearly EUR/GBP/EU-framed.",
    "- Substitutes the wrong physical attribute (e.g. max GSM / heaviest when they asked soft, gauze, brushed, comfort).",
    "- Asks for budget/size/region (or similar) the OP already stated, especially as a trailing closer.",
    "",
    "Pass (ok=true) when:",
    "- Advice is criteria-first, or names brands that clearly fit, or hedges with check the label/composition.",
    "- You are uncertain from general knowledge; prefer ok=true if the draft is hedged and does not clearly conflict.",
    "- Do not require live price or catalog lookup.",
    "",
    `Title: ${input.threadTitle.trim() || "(none)"}`,
    "Original post:",
    (input.opText ?? "").trim() || "(empty)",
    "",
    bullets.length
      ? ["Constraint focus bullets (aid only):", ...bullets.map((b) => `- ${b}`), ""].join(
          "\n"
        )
      : "",
    "Draft reply:",
    input.draftText.trim() || "(empty)",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const result = await input.client.completeJson({
    messages: [{ role: "user", content: prompt }],
    schema: JUDGE_SCHEMA,
  });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result.text) as Record<string, unknown>;
  } catch {
    throw new Error("constraint judge JSON parse failed");
  }

  const ok = parsed.ok === true;
  const conflicts = asStringArray(parsed.conflicts, 8);
  if (ok) {
    return { ok: true, conflicts: [] };
  }
  return {
    ok: false,
    conflicts: conflicts.length
      ? conflicts
      : ["draft conflicts with OP hard constraints"],
  };
}

/** Map judge failure into a live draft quality finding. */
export function constraintConflictFinding(
  result: ConstraintJudgeResult
): DraftScoreFinding | null {
  if (result.ok) return null;
  return {
    id: CONSTRAINT_CONFLICT_ID,
    severity: "fail",
    message: result.conflicts.join("; "),
  };
}
