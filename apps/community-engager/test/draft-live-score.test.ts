import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatLiveDraftRepairAppendix,
  scoreLiveDraft,
  significantTokens,
} from "../src/eval/draft-score.js";
import { draftToFeedbackContext } from "../src/decide/feedback-map.js";
import { DEFAULT_PLAYBOOK } from "../src/policy/playbook.js";
import { finalizeLlmDraftWithQualityGate } from "../src/stages/draft/drafter.js";
import type { LlmClient } from "@relay/llm";
import type { CommunityDraft } from "../src/types.js";

function baseDraft(over: Partial<CommunityDraft> = {}): CommunityDraft {
  return {
    id: "reddit-live1",
    platform: "reddit",
    subreddit: "fashion",
    threadUrl: "https://www.reddit.com/r/fashion/comments/abc/wool_coat/",
    threadTitle: "Looking for a warm wool coat under 200",
    opText:
      "Need something for rainy commute that still looks sharp with trousers. Prefer navy or charcoal.",
    draftText: "placeholder",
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

describe("scoreLiveDraft", () => {
  it("fails on residual em dashes and AI tells", () => {
    const scored = scoreLiveDraft({
      draftText:
        "Check out a mid-rise — you'd want something stretchy. Happy to help.",
      title: "Jeans fit",
      opText: "Looking for mid-rise jeans that stretch.",
    });
    assert.equal(scored.ok, false);
    assert.ok(scored.hardFails.some((f) => f.id === "em_dash"));
    assert.ok(scored.hardFails.some((f) => f.id === "ai_tell"));
  });

  it("fails when there is no OP token overlap", () => {
    const scored = scoreLiveDraft({
      draftText:
        "Totally generic fashion advice about vibes and energy with no specifics at all here.",
      title: "Looking for a warm wool coat under 200",
      opText: "Need navy charcoal for rainy commute with trousers.",
    });
    assert.equal(scored.ok, false);
    assert.ok(scored.hardFails.some((f) => f.id === "no_grounding"));
  });

  it("passes when draft reuses concrete OP tokens", () => {
    const scored = scoreLiveDraft({
      draftText:
        "For a rainy commute wool coat, charcoal with a clean lapel usually looks sharper than navy under 200. Keep the hem mid-thigh so trousers still show.",
      title: "Looking for a warm wool coat under 200",
      opText:
        "Need something for rainy commute that still looks sharp with trousers. Prefer navy or charcoal.",
    });
    assert.equal(scored.ok, true);
    assert.equal(scored.hardFails.length, 0);
    assert.ok(scored.overlap >= 0.08);
  });

  it("warns on generic filler without hard-failing alone", () => {
    const scored = scoreLiveDraft({
      draftText:
        "For rainy commute wool, charcoal usually wins. Without knowing your exact height, keep the hem mid-thigh.",
      title: "Looking for a warm wool coat under 200",
      opText:
        "Need something for rainy commute that still looks sharp. Prefer charcoal.",
    });
    assert.ok(scored.findings.some((f) => f.id === "generic_filler"));
    assert.ok(!scored.hardFails.some((f) => f.id === "generic_filler"));
  });

  it("hard-fails On/For quoted title openers", () => {
    const scored = scoreLiveDraft({
      draftText:
        'On “Looking for a warm wool coat under 200” I\'d pick charcoal for a rainy commute. Keep the hem mid-thigh.',
      title: "Looking for a warm wool coat under 200",
      opText: "Need charcoal for rainy commute.",
    });
    assert.equal(scored.ok, false);
    assert.ok(scored.hardFails.some((f) => f.id === "meta_title_opener"));
  });

  it("does not treat unquoted On the soft-grounding as meta opener", () => {
    const scored = scoreLiveDraft({
      draftText:
        "On the charcoal wool side, rainy commute usually wants a mid-thigh hem. Skip navy if you already own one.",
      title: "Looking for a warm wool coat under 200",
      opText: "Need charcoal for rainy commute wool coat.",
    });
    assert.ok(!scored.hardFails.some((f) => f.id === "meta_title_opener"));
    assert.equal(scored.ok, true);
  });

  it("hard-fails policy/memory leaks in paste text", () => {
    const scored = scoreLiveDraft({
      draftText:
        "For rainy commute charcoal wool, pick one priority. Keeping this help-first based on past feedback.",
      title: "Looking for a warm wool coat under 200",
      opText: "Need charcoal for rainy commute.",
    });
    assert.equal(scored.ok, false);
    assert.ok(scored.hardFails.some((f) => f.id === "policy_leak"));
    const leak = scored.hardFails.find((f) => f.id === "policy_leak");
    assert.match(String(leak?.message), /past feedback|help-first|pick one priority/i);
  });

  it("hard-fails help drafts over the sentence or word band", () => {
    const scored = scoreLiveDraft({
      draftText:
        "For a rainy commute wool coat, charcoal usually beats navy under 200. Keep the hem mid-thigh so trousers still show. Add a storm flap if you bike. Then layer a thin sweater for office heat. Finally check pocket depth for gloves.",
      title: "Looking for a warm wool coat under 200",
      opText:
        "Need something for rainy commute that still looks sharp with trousers. Prefer navy or charcoal.",
      kind: "help",
    });
    assert.equal(scored.ok, false);
    assert.ok(scored.hardFails.some((f) => f.id === "length"));
    assert.match(
      String(scored.hardFails.find((f) => f.id === "length")?.message),
      /sentence count|word count/
    );
  });

  it("hard-fails complete help replies that still end in a question", () => {
    const scored = scoreLiveDraft({
      draftText:
        "For rainy commute wool, charcoal usually wins under 200. Keep the hem mid-thigh with trousers. What rise are you usually in?",
      title: "Looking for a warm wool coat under 200",
      opText:
        "Need something for rainy commute that still looks sharp with trousers. Prefer charcoal.",
      kind: "help",
    });
    assert.equal(scored.ok, false);
    assert.ok(scored.hardFails.some((f) => f.id === "closing_question"));
  });

  it("allows a short help clarifying question alone", () => {
    const scored = scoreLiveDraft({
      draftText: "What's the rise on the wool trousers you already own?",
      title: "Looking for a warm wool coat under 200",
      opText: "Need charcoal for rainy commute with trousers.",
      kind: "help",
    });
    assert.ok(!scored.hardFails.some((f) => f.id === "closing_question"));
  });

  it("keeps presence length overshoot as warn only", () => {
    const scored = scoreLiveDraft({
      draftText:
        "Love the charcoal coat with those trousers. The rainy commute vibe is sharp. Navy would also work. Maybe swap the bag too.",
      title: "Charcoal wool coat for rainy commute",
      opText: "Outfit with charcoal coat and trousers.",
      kind: "presence",
    });
    assert.ok(scored.findings.some((f) => f.id === "length" && f.severity === "warn"));
    assert.ok(!scored.hardFails.some((f) => f.id === "length"));
  });

  it("significantTokens prefers longer content words", () => {
    const tokens = significantTokens(
      "wool coat rainy commute charcoal trousers navy"
    );
    assert.ok(tokens.includes("charcoal") || tokens.includes("trousers"));
    assert.ok(!tokens.includes("coat") || tokens.includes("charcoal"));
  });

  it("formatLiveDraftRepairAppendix lists hard fails", () => {
    const appendix = formatLiveDraftRepairAppendix([
      { id: "ai_tell", severity: "fail", message: "check out" },
      { id: "length", severity: "fail", message: "word count 120 over 80" },
    ]);
    assert.match(appendix, /REPAIR/);
    assert.match(appendix, /ai_tell/);
    assert.match(appendix, /check out/);
    assert.match(appendix, /2–3 short sentences|under ~80 words/);
    assert.match(appendix, /end with a statement/i);
  });

  it("formatLiveDraftRepairAppendix adds constraint fidelity guidance", () => {
    const appendix = formatLiveDraftRepairAppendix([
      {
        id: "constraint_conflict",
        severity: "fail",
        message: "poly blend vs no polyester",
      },
    ]);
    assert.match(appendix, /constraint_conflict/);
    assert.match(appendix, /Honor OP hard constraints/i);
    assert.match(appendix, /buy criteria/i);
  });

  it("fails trailing without-knowing budget when OP already stated a price", () => {
    const scored = scoreLiveDraft({
      draftText:
        "The polyester worry on that EUR 220 Ralph hoodie is fair. Look for soft cotton fleece and check the label. Without knowing his size or your budget in euros, that is as specific as I can get.",
      title: "Quality Men 's Sweatshirt",
      opText:
        "Gift hoodie without polyester. Ralph at €220 is not worth it. Want gauze cotton.",
      kind: "help",
    });
    const hit = scored.findings.find((f) => f.id === "redundant_ask");
    assert.ok(hit);
    assert.equal(hit!.severity, "fail");
    assert.ok(scored.hardFails.some((f) => f.id === "redundant_ask"));
    assert.match(hit!.message, /budget/i);
  });

  it("warns when redundant ask is not the trailing sentence", () => {
    const scored = scoreLiveDraft({
      draftText:
        "Without knowing your budget in euros I would still skip poly blends. Soft cotton fleece under that Ralph price is the move.",
      title: "Quality hoodie",
      opText: "No polyester. Ralph at €220 not worth it.",
      kind: "help",
    });
    const hit = scored.findings.find((f) => f.id === "redundant_ask");
    assert.ok(hit);
    assert.equal(hit!.severity, "warn");
    assert.ok(!scored.hardFails.some((f) => f.id === "redundant_ask"));
  });

  it("skips redundant_ask when OP has no budget or size signal", () => {
    const scored = scoreLiveDraft({
      draftText:
        "Without knowing your budget that is as specific as I can get.",
      title: "Hoodie ideas",
      opText: "Looking for a cozy cotton hoodie with a hood.",
      kind: "help",
    });
    assert.ok(!scored.findings.some((f) => f.id === "redundant_ask"));
  });
});

describe("finalizeLlmDraftWithQualityGate", () => {
  it("retries once when first draft hard-fails, then attaches residual findings", async () => {
    let calls = 0;
    const client: LlmClient = {
      provider: "anthropic",
      async completeJson() {
        calls += 1;
        return {
          provider: "anthropic",
          model: "test-model",
          text: JSON.stringify({
            draftText:
              "For a rainy commute wool coat, charcoal with a clean lapel usually looks sharper than navy under 200.",
            intensity: 0,
          }),
        };
      },
    };

    const draft = baseDraft();
    const out = await finalizeLlmDraftWithQualityGate({
      draft,
      llm: {
        draftText:
          "Check out something stretchy — you'd want a simple approach here for sure today.",
        intensity: 0,
      },
      provider: "anthropic",
      draftModel: "test-model",
      forceIntensity0: true,
      lpBaseUrl: "https://gostylens.app",
      playbook: DEFAULT_PLAYBOOK,
      presenceLane: false,
      client,
      loadImages: async () => [],
      constraintJudge: false,
    });

    assert.equal(calls, 1); // repair path calls generateDraftViaLlm once more
    assert.match(out.draftText, /wool|charcoal|navy|commute/i);
    assert.ok(!out.draftText.includes("—"));
    assert.ok(!/check out/i.test(out.draftText));
  });

  it("repairs when constraint judge fails even if voice heuristics pass", async () => {
    let calls = 0;
    const client: LlmClient = {
      provider: "anthropic",
      async completeJson(req) {
        calls += 1;
        const schema = req.schema as { properties?: Record<string, unknown> };
        if (schema.properties && "ok" in schema.properties) {
          // First judge: conflict. After repair: ok.
          const ok = calls > 2;
          return {
            provider: "anthropic",
            model: "test-model",
            text: JSON.stringify({
              ok,
              conflicts: ok
                ? []
                : ["Champion/Carhartt often poly blends vs no polyester"],
            }),
          };
        }
        return {
          provider: "anthropic",
          model: "test-model",
          text: JSON.stringify({
            draftText:
              "Skip poly blends under that EUR ceiling; look for soft cotton fleece and check the composition label.",
            intensity: 0,
          }),
        };
      },
    };

    const out = await finalizeLlmDraftWithQualityGate({
      draft: baseDraft({
        threadTitle: "Quality Men 's Sweatshirt",
        opText:
          "Gift hoodie, no polyester, Ralph at EUR 220 not worth it, want gauze cotton.",
        draftText: "placeholder",
      }),
      llm: {
        draftText:
          "Look at Champion Reverse Weave or Carhartt WIP if you can stretch past EUR 220.",
        intensity: 0,
      },
      provider: "anthropic",
      draftModel: "test-model",
      forceIntensity0: true,
      lpBaseUrl: "https://gostylens.app",
      playbook: DEFAULT_PLAYBOOK,
      presenceLane: false,
      client,
      loadImages: async () => [],
      constraintJudge: true,
      constraintBullets: ["Avoid polyester", "Under EUR 220"],
    });

    // judge (fail) + repair draft + judge (ok)
    assert.equal(calls, 3);
    assert.match(out.draftText, /cotton fleece|composition/i);
    assert.ok(!/Champion|Carhartt/i.test(out.draftText));
    const conflict = out.draftQualityFindings?.find(
      (f) => f.id === "constraint_conflict"
    );
    assert.equal(conflict, undefined);
  });
});

describe("draftToFeedbackContext quality detail", () => {
  it("surfaces draft quality findings", () => {
    const ctx = draftToFeedbackContext(
      baseDraft({
        draftText: "For charcoal wool on a rainy commute, keep the lapel clean.",
        draftQualityFindings: [
          { id: "weak_grounding", severity: "fail", message: "overlap low" },
          { id: "length", severity: "warn", message: "short" },
        ],
      }),
      { postMode: "manual" }
    );
    const row = ctx.details?.find((d) => d.label === "Draft quality");
    assert.ok(row);
    assert.match(String(row?.value), /weak_grounding/);
  });
});
