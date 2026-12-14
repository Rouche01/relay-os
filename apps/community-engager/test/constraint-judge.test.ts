import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LlmClient } from "@relay/llm";
import {
  CONSTRAINT_CONFLICT_ID,
  constraintConflictFinding,
  extractConstraintBrief,
  formatConstraintBriefForPrompt,
  judgeConstraintFidelity,
} from "../src/stages/draft/constraint-judge.js";

/** Dogfood OP: reddit-1ykj9zi Quality Men's Sweatshirt */
const SWEATSHIRT_TITLE = "Quality Men 's Sweatshirt";
const SWEATSHIRT_OP = `Hello everyone, it's Christmas very soon and I would like to give a gift to my boyfriend, I'm looking for a hoodie with a hood that is of excellent quality without spending a kidney...

He's a simple person, I initially evaluated some Ralph sweatshirts, but when we check the compositions, we say that polyester is more than present and the price (€220) is not worth it.

I'm looking for a comfortable, gauze cotton hoodie. Can you recommend anything to me?

If you can recommend any brands to me, I would be more than grateful.

Thank you so much in advance.`;

const BAD_DRAFT =
  "The polyester worry on that €220 Ralph hoodie is fair. Look at Champion Reverse Weave, Carhartt WIP, or Lady White Co if you can stretch to it, and check the GSM since 400+ holds up for years. Without knowing his size or your budget in euros, that's as specific as I can get.";

const GOOD_DRAFT =
  "The polyester worry is fair, and €220 for a blend isn't worth it. For 100% cotton at a lower price, look for EU-available cotton fleece hoodies and check the composition on the product page since it varies by style. Soft brushed fleece inside beats chasing max GSM.";

function fakeClient(payload: unknown): LlmClient {
  return {
    provider: "anthropic",
    async completeJson() {
      return {
        provider: "anthropic",
        model: "test-model",
        text: JSON.stringify(payload),
      };
    },
  };
}

describe("judgeConstraintFidelity", () => {
  it("returns ok=false with conflicts when the model flags a violation", async () => {
    const result = await judgeConstraintFidelity({
      client: fakeClient({
        ok: false,
        conflicts: [
          "Champion/Carhartt often cotton-poly vs no polyester",
          "Lady White near rejected €220 and US shipping",
          "asks for budget OP already capped",
        ],
      }),
      threadTitle: SWEATSHIRT_TITLE,
      opText: SWEATSHIRT_OP,
      draftText: BAD_DRAFT,
    });
    assert.equal(result.ok, false);
    assert.equal(result.conflicts.length, 3);
    assert.match(result.conflicts[0]!, /polyester/i);
  });

  it("returns ok=true with empty conflicts for a criteria-first draft", async () => {
    const result = await judgeConstraintFidelity({
      client: fakeClient({ ok: true, conflicts: ["should be ignored"] }),
      threadTitle: SWEATSHIRT_TITLE,
      opText: SWEATSHIRT_OP,
      draftText: GOOD_DRAFT,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.conflicts, []);
  });

  it("includes focus bullets in the prompt when provided", async () => {
    let seen = "";
    const client: LlmClient = {
      provider: "anthropic",
      async completeJson(req) {
        const content = req.messages[0]?.content;
        seen = typeof content === "string" ? content : "";
        return {
          provider: "anthropic",
          model: "test-model",
          text: JSON.stringify({ ok: true, conflicts: [] }),
        };
      },
    };
    await judgeConstraintFidelity({
      client,
      threadTitle: SWEATSHIRT_TITLE,
      opText: SWEATSHIRT_OP,
      draftText: GOOD_DRAFT,
      constraintBullets: ["Avoid polyester", "Stay under ~EUR 220"],
    });
    assert.match(seen, /Constraint focus bullets/);
    assert.match(seen, /Avoid polyester/);
    assert.match(seen, /Stay under ~EUR 220/);
    assert.match(seen, /OP body win/i);
    assert.doesNotMatch(seen, /—/);
  });

  it("synthesizes a default conflict message when ok=false and conflicts empty", async () => {
    const result = await judgeConstraintFidelity({
      client: fakeClient({ ok: false, conflicts: [] }),
      threadTitle: SWEATSHIRT_TITLE,
      opText: SWEATSHIRT_OP,
      draftText: BAD_DRAFT,
    });
    assert.equal(result.ok, false);
    assert.equal(result.conflicts.length, 1);
    assert.match(result.conflicts[0]!, /conflicts with OP/i);
  });

  it("throws on invalid JSON", async () => {
    const client: LlmClient = {
      provider: "anthropic",
      async completeJson() {
        return {
          provider: "anthropic",
          model: "test-model",
          text: "not-json",
        };
      },
    };
    await assert.rejects(
      () =>
        judgeConstraintFidelity({
          client,
          threadTitle: SWEATSHIRT_TITLE,
          opText: SWEATSHIRT_OP,
          draftText: BAD_DRAFT,
        }),
      /JSON parse failed/
    );
  });
});

describe("extractConstraintBrief", () => {
  it("returns free-form bullets from the model", async () => {
    const brief = await extractConstraintBrief({
      client: fakeClient({
        bullets: [
          "Avoid polyester",
          "Comfortable gauze/soft cotton hoodie with hood",
          "Stay under about EUR 220",
          "Prefer EU-reachable options",
        ],
      }),
      threadTitle: SWEATSHIRT_TITLE,
      opText: SWEATSHIRT_OP,
    });
    assert.equal(brief.bullets.length, 4);
    assert.match(brief.bullets[0]!, /polyester/i);
    assert.match(brief.bullets.join(" "), /EUR 220|220/i);
  });

  it("caps at 7 bullets and drops empties", async () => {
    const brief = await extractConstraintBrief({
      client: fakeClient({
        bullets: ["a", "", "b", "c", "d", "e", "f", "g", "h", "i"],
      }),
      threadTitle: SWEATSHIRT_TITLE,
      opText: SWEATSHIRT_OP,
    });
    assert.deepEqual(brief.bullets, ["a", "b", "c", "d", "e", "f", "g"]);
  });
});

describe("formatConstraintBriefForPrompt", () => {
  it("returns empty when no bullets", () => {
    assert.equal(formatConstraintBriefForPrompt([]), "");
    assert.equal(formatConstraintBriefForPrompt(undefined), "");
  });

  it("formats a CONSTRAINTS block", () => {
    const block = formatConstraintBriefForPrompt([
      "Avoid polyester",
      "Under EUR 220",
    ]);
    assert.match(block, /CONSTRAINTS \(from OP/);
    assert.match(block, /- Avoid polyester/);
    assert.match(block, /- Under EUR 220/);
    assert.doesNotMatch(block, /—/);
  });
});

describe("constraintConflictFinding", () => {
  it("returns null when ok", () => {
    assert.equal(
      constraintConflictFinding({ ok: true, conflicts: [] }),
      null
    );
  });

  it("maps failures to a live draft finding id", () => {
    const finding = constraintConflictFinding({
      ok: false,
      conflicts: ["blend vs no poly", "over budget"],
    });
    assert.ok(finding);
    assert.equal(finding!.id, CONSTRAINT_CONFLICT_ID);
    assert.equal(finding!.severity, "fail");
    assert.match(finding!.message, /blend vs no poly/);
    assert.match(finding!.message, /over budget/);
  });
});
