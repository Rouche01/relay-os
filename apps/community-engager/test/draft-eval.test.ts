import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { DRAFT_EVAL_CASES } from "../src/eval/draft-cases.js";
import { judgeDraft } from "../src/eval/draft-judge.js";
import {
  PERSONA_COACH_TELL_PHRASES,
  scoreDraft,
  SHARED_AI_TELL_PHRASES,
} from "../src/eval/draft-score.js";
import { draftReply } from "../src/stages/draft/drafter.js";
import type { LlmClient } from "@relay/llm";
import type { CommunityDraft } from "../src/types.js";

const savedGemini = process.env.GEMINI_API_KEY;
const savedAnthropic = process.env.ANTHROPIC_API_KEY;

afterEach(() => {
  if (savedGemini === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedGemini;
  if (savedAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedAnthropic;
});

function draft(over: Partial<CommunityDraft> = {}): CommunityDraft {
  return {
    id: "eval-test",
    platform: "reddit",
    subreddit: "fashion",
    threadUrl: "https://reddit.com/r/fashion/comments/x",
    threadTitle: "Test title",
    opText: "body",
    draftText: "A helpful reply about the ask.",
    intensity: 0,
    score: {
      problemFit: true,
      wantsHelp: true,
      rulesOk: true,
      freshnessOk: true,
      valueWithoutApp: true,
      competition: true,
      icpFit: true,
      plugNaturalness: false,
    },
    rationale: "t",
    status: "pending_approval",
    createdAt: new Date().toISOString(),
    ...over,
  };
}

describe("scoreDraft", () => {
  const baseCase = DRAFT_EVAL_CASES[0]!;

  it("fails on em dashes and banned AI tells", () => {
    const scored = scoreDraft(
      draft({
        draftText:
          "From the pic, yeah — you'd want a mid rise. Happy to help unpack this.",
      }),
      { ...baseCase, mustGroundIn: ["rise"] }
    );
    assert.equal(scored.ok, false);
    assert.ok(scored.findings.some((f) => f.id === "em_dash"));
    assert.ok(scored.findings.some((f) => f.id === "banned_phrase"));
  });

  it("fails when grounding tokens are missing", () => {
    const scored = scoreDraft(draft({ draftText: "Totally generic advice." }), {
      ...baseCase,
      mustGroundIn: ["capsule", "warehouse"],
    });
    assert.equal(scored.ok, false);
    assert.ok(scored.findings.some((f) => f.id === "grounding"));
  });

  it("fails product plugs when help-only is expected", () => {
    const scored = scoreDraft(
      draft({
        draftText: "Try neutrals. GoStylens can help track gaps.",
        intensity: 1,
      }),
      { ...baseCase, forceIntensity0: true, mustGroundIn: ["neutral"] }
    );
    assert.equal(scored.ok, false);
    assert.ok(scored.findings.some((f) => f.id === "product_help_only"));
  });

  it("passes a clean grounded help-only reply", () => {
    const scored = scoreDraft(
      draft({
        draftText:
          "For a work capsule I'd start with what still fits and one constraint (comfort or polish). Then fill gaps slowly.",
        intensity: 0,
      }),
      { ...baseCase, mustGroundIn: ["capsule", "work"], forceIntensity0: true }
    );
    assert.equal(scored.ok, true);
  });

  it("warns when help exceeds the 2–3 sentence band", () => {
    const scored = scoreDraft(
      draft({
        draftText:
          "For a work capsule start with what fits. Add one polish piece. Then stop buying almosts. Then audit shoes. Then drop duplicates.",
        intensity: 0,
      }),
      { ...baseCase, mustGroundIn: ["capsule", "work"], forceIntensity0: true }
    );
    assert.equal(scored.ok, true);
    assert.ok(
      scored.findings.some((f) => f.id === "length" && f.severity === "warn")
    );
  });

  it("exports a non-empty shared ban list", () => {
    assert.ok(SHARED_AI_TELL_PHRASES.length >= 5);
    assert.ok(PERSONA_COACH_TELL_PHRASES.length >= 3);
  });

  it("fails stylist-funnel copy on persona-tuned help cases", () => {
    const personaCase = DRAFT_EVAL_CASES.find(
      (c) => c.id === "persona-systems-peer"
    );
    assert.ok(personaCase);
    const scored = scoreDraft(
      draft({
        draftText:
          "Here's a simple framework. Step 1: elevate the look. As a stylist I'd build your wardrobe around neutrals.",
        intensity: 0,
      }),
      personaCase
    );
    assert.equal(scored.ok, false);
    assert.ok(scored.findings.some((f) => f.id === "banned_phrase"));
  });
});

describe("judgeDraft personaFit", () => {
  it("parses personaFit alongside existing dims", async () => {
    const fake: LlmClient = {
      provider: "gemini",
      async completeJson() {
        return {
          text: JSON.stringify({
            threadFit: 4,
            soundsHuman: 5,
            specificity: 4,
            personaFit: 5,
            rationale: "peer voice",
          }),
          provider: "gemini",
          model: "test",
        };
      },
    };
    const scores = await judgeDraft({
      client: fake,
      evalCase: DRAFT_EVAL_CASES.find((c) => c.id === "persona-systems-peer")!,
      draft: draft({
        draftText:
          "On matching pieces I'd pick one work constraint first, then stop buying almosts.",
      }),
    });
    assert.equal(scores.personaFit, 5);
    assert.equal(scores.threadFit, 4);
    assert.equal(scores.soundsHuman, 5);
  });
});

describe("draft eval stub smoke", () => {
  it("scores all cases against stub drafts without hard fails", async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;

    const tinyPng = {
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      mimeType: "image/png",
      sourceUrl: "https://i.redd.it/eval.png",
      bytes: 68,
    };
    for (const evalCase of DRAFT_EVAL_CASES) {
      const outcome = await draftReply(
        {
          id: `eval-${evalCase.id}`,
          platform: "reddit",
          subreddit: evalCase.subreddit,
          threadUrl: `https://reddit.com/r/${evalCase.subreddit}/comments/eval`,
          threadTitle: evalCase.threadTitle,
          kind: evalCase.kind ?? "help",
          opText: evalCase.opText,
          ...(evalCase.opMediaHint
            ? { opMediaHint: evalCase.opMediaHint }
            : {}),
          draftText: "",
          intensity: evalCase.intensity ?? 0,
          score: {
            problemFit: true,
            wantsHelp: true,
            rulesOk: true,
            freshnessOk: true,
            valueWithoutApp: true,
            competition: true,
            icpFit: true,
            plugNaturalness: false,
          },
          rationale: "eval",
          status: "proposed",
          createdAt: new Date().toISOString(),
        },
        {
          forceIntensity0: evalCase.forceIntensity0,
          intensity: evalCase.intensity,
          // Media cases need attached pixels or the skip gate fires.
          ...(evalCase.opMediaHint
            ? { loadImages: async () => [tinyPng] }
            : {}),
        }
      );
      assert.equal(
        outcome.skipped,
        false,
        `${evalCase.id}: unexpected media skip`
      );
      if (outcome.skipped) continue;
      const scored = scoreDraft(outcome.draft, evalCase);
      assert.equal(
        scored.ok,
        true,
        `${evalCase.id}: ${scored.findings.map((f) => f.message).join("; ")}`
      );
      assert.doesNotMatch(outcome.draft.draftText, /[—–]/);
    }
  });
});
