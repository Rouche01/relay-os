import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  buildPresenceStubDraft,
  buildStubDraft,
  draftReply,
  formatDraftSkipError,
  isDraftSkipError,
  isDraftSkipped,
  stripEmDashes,
} from "../src/stages/draft/drafter.js";
import type { FetchedOpImage } from "../src/stages/draft/op-image.js";
import type { LlmClient } from "@relay/llm";
import {
  buildDraftPrompt,
  buildPresenceDraftPrompt,
  clampModelIntensity,
  generateDraftViaLlm,
  parseDraftModelJson,
  presenceForcesIntensity0,
  resolveDraftLlmProvider,
} from "../src/stages/draft/draft-llm.js";
import {
  FIXTURE_THREADS,
  fixtureToDraftSkeleton,
} from "../src/fixtures/threads.js";
import { DEFAULT_PLAYBOOK } from "../src/policy/playbook.js";
import type { RedditListingPost } from "../src/reddit/client.js";
import { listingPostsToDrafts } from "../src/reddit/scout/map-drafts.js";
import type { CommunityDraft } from "../src/types.js";

const savedKey = process.env.GEMINI_API_KEY;

afterEach(() => {
  if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedKey;
});

function listingPost(overrides: Partial<RedditListingPost> = {}): RedditListingPost {
  return {
    id: "abc",
    name: "t3_abc",
    subreddit: "femalefashionadvice",
    title: "How do I build a work capsule when nothing fits?",
    selftext:
      "I keep buying pieces that do not work together. Looking for a simple system, not brand recs.",
    url: "https://www.reddit.com/r/femalefashionadvice/comments/abc",
    permalink: "https://www.reddit.com/r/femalefashionadvice/comments/abc",
    createdUtc: Math.floor(Date.now() / 1000),
    author: "op",
    ...overrides,
  };
}

function draft(overrides: Partial<CommunityDraft> = {}): CommunityDraft {
  return {
    id: "reddit-abc",
    platform: "reddit",
    subreddit: "femalefashionadvice",
    threadUrl: "https://www.reddit.com/r/femalefashionadvice/comments/abc",
    threadTitle: "Thick work Tshirts",
    opText: "Need shirts that survive a warehouse shift.",
    draftText: "",
    intensity: 0,
    score: {
      problemFit: true,
      wantsHelp: true,
      rulesOk: true,
      freshnessOk: true,
      valueWithoutApp: true,
      competition: true,
      icpFit: true,
      plugNaturalness: true,
    },

    rationale: "help ask",
    status: "proposed",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("listingPostsToDrafts kind", () => {
  it("defaults skeletons to help", () => {
    const [mapped] = listingPostsToDrafts(
      [listingPost({ selftext: "Looking for a simple system that works together." })],
      3
    );
    assert.ok(mapped);
    assert.equal(mapped.kind, "help");
  });

  it("presence lane maps fit-checks when playbook opts in", () => {
    const [mapped] = listingPostsToDrafts(
      [
        listingPost({
          title: "Fit check — dinner outfit",
          selftext: "Too dressy? Honest thoughts.",
          url: "https://i.redd.it/abc.jpg",
          isSelf: false,
        }),
      ],
      3,
      {
        kind: "presence",
        playbookFor: () => ({
          ...DEFAULT_PLAYBOOK,
          presenceEnabled: true,
        }),
      }
    );
    assert.ok(mapped);
    assert.equal(mapped.kind, "presence");
    assert.ok(mapped.presenceScore);
    assert.equal(mapped.presenceScore?.fashionFit, true);
  });

  it("presence lane yields nothing when playbook.presenceEnabled is off", () => {
    const drafts = listingPostsToDrafts(
      [
        listingPost({
          title: "Fit check — dinner outfit",
          selftext: "Too dressy?",
          url: "https://i.redd.it/abc.jpg",
          isSelf: false,
        }),
      ],
      3,
      { kind: "presence" }
    );
    assert.equal(drafts.length, 0);
  });

  it("presence lane drops silent haul/flex without takeRoom", () => {
    const drafts = listingPostsToDrafts(
      [
        listingPost({
          title: "Today's fit",
          selftext: "New jacket finally arrived.",
          url: "https://i.redd.it/abc.jpg",
          isSelf: false,
          numComments: 4,
        }),
      ],
      3,
      {
        kind: "presence",
        playbookFor: () => ({
          ...DEFAULT_PLAYBOOK,
          presenceEnabled: true,
        }),
      }
    );
    assert.equal(drafts.length, 0);
  });

  it("help lane keeps crowded ICP threads past sweet-spot comments", () => {
    const drafts = listingPostsToDrafts(
      [
        listingPost({
          title: "How do I build a work capsule wardrobe?",
          selftext:
            "Need a simple system for outfits that work together for the office — looking for advice.",
          numComments: 40,
        }),
      ],
      3,
      { playbookFor: () => DEFAULT_PLAYBOOK }
    );
    assert.ok(drafts.length >= 1, "crowded + ICP help should still enqueue");
    assert.equal(drafts[0]!.score?.icpFit, true);
    assert.equal(drafts[0]!.score?.competition, true);
  });
});

describe("listingPostsToDrafts opText", () => {
  it("copies a trimmed selftext onto the draft", () => {
    const [mapped] = listingPostsToDrafts(
      [listingPost({ selftext: "  Looking for a simple system that works together.  " })],
      3
    );
    assert.ok(mapped);
    assert.equal(
      mapped.opText,
      "Looking for a simple system that works together."
    );
    assert.equal(mapped.draftText, "");
    assert.equal(mapped.status, "proposed");
  });

  it("caps opText at 4000 characters", () => {
    const body = ` ${"a".repeat(5000)} `;
    const [mapped] = listingPostsToDrafts([listingPost({ selftext: body })], 3);
    assert.ok(mapped);
    assert.equal(mapped.opText?.length, 4000);
    assert.equal(mapped.opText, "a".repeat(4000));
  });

  it("copies fixture opText onto the skeleton", () => {
    const thread = FIXTURE_THREADS[0];
    assert.ok(thread);
    const skeleton = fixtureToDraftSkeleton(thread);
    assert.equal(skeleton.opText, thread.opText);
  });
});

describe("buildDraftPrompt", () => {
  it("includes the title, op body, memory, and intensity rules", () => {
    const prompt = buildDraftPrompt(
      draft(),
      "Human aborted a hard sell last week."
    );
    assert.match(prompt, /Thick work Tshirts/);
    assert.match(prompt, /warehouse shift/);
    assert.match(prompt, /Human aborted a hard sell last week/);
    assert.match(prompt, /Intensity rules:/);
    assert.match(prompt, /Soft-CTA pattern/);
    assert.match(prompt, /Persona \(help\.default\)/);
    assert.match(prompt, /Authorized personal facts: none/);
    assert.match(prompt, /Only use authorized personal facts/);
    assert.match(prompt, /Voice \(required\)/);
    assert.match(prompt, /2-3 short sentences/);
    assert.match(prompt, /end with a statement, not a question/i);
    assert.match(prompt, /Never tack a question onto a complete answer/i);
    assert.match(prompt, /Ban AI\/coach\/retail tells/);
    assert.match(prompt, /Em dashes and en dashes: never/);
    assert.doesNotMatch(prompt, /almost never/);
    assert.doesNotMatch(prompt, /—/);
    assert.doesNotMatch(prompt, /2-5 short sentences/);
    assert.match(prompt, /from the pic, yeah/i);
    assert.match(prompt, /"check out"/i);
    assert.match(prompt, /reuse 2–3 concrete words|Ground in THIS thread/i);
    assert.match(prompt, /Do not mention GoStylens/);
    assert.match(prompt, /mention by name only/);
    assert.match(prompt, /founder disclosure/);
    assert.match(prompt, /Constraint fidelity/i);
    assert.match(prompt, /OP prose wins over brand recall/i);
    assert.match(prompt, /price they called too much/i);
    assert.match(prompt, /Default to buy criteria/i);
    assert.match(prompt, /If unsure, name none/i);
    assert.match(prompt, /soft-violate/i);
    assert.match(prompt, /Do not ask for facts the OP already stated/i);
    assert.match(prompt, /trailing closer/i);
  });

  it("injects CONSTRAINTS block when constraintBullets are set", () => {
    const prompt = buildDraftPrompt(draft(), undefined, {
      constraintBullets: ["Avoid polyester", "Stay under EUR 220"],
    });
    assert.match(prompt, /CONSTRAINTS \(from OP/);
    assert.match(prompt, /- Avoid polyester/);
    assert.match(prompt, /- Stay under EUR 220/);
  });

  it("adds systems archetype overlay for ICP wardrobe language", () => {
    const prompt = buildDraftPrompt(
      draft({
        threadTitle: "How do I build a work capsule wardrobe?",
        opText:
          "Looking for a simple wardrobe system, not brand recs. Pieces that work together.",
      })
    );
    assert.match(prompt, /Thread archetype \(systems/);
    assert.match(prompt, /planning constraint/);
  });

  it("adds discussion archetype overlay for taste / opinion invites", () => {
    const prompt = buildDraftPrompt(
      draft({
        threadTitle: "Pantone color of the year 2027: Aqua Splash",
        opText:
          "Would you use Aqua Splash in your wardrobe? Nostalgia for Aqua Sky.",
      })
    );
    assert.match(prompt, /Thread archetype \(discussion/);
    assert.match(prompt, /do not coach/i);
  });

  it("adds thin-ask overlay when body is short", () => {
    const prompt = buildDraftPrompt(
      draft({
        threadTitle: "Help with interview outfits?",
        opText: "Thanks",
      })
    );
    assert.match(prompt, /Thread archetype \(thin ask\)/);
    assert.match(prompt, /do not invent garments/i);
  });

  it("persona kill switch falls back to static Voice without persona block", () => {
    const prompt = buildDraftPrompt(draft(), undefined, {
      personaEnabled: false,
    });
    assert.doesNotMatch(prompt, /Persona \(help\.default\)/);
    assert.doesNotMatch(prompt, /Thread archetype/);
    assert.match(prompt, /thoughtful commenter/);
    assert.match(prompt, /2-3 short sentences/);
    assert.match(prompt, /end with a statement, not a question/i);
    assert.match(prompt, /Ban AI\/coach\/retail tells/);
  });

  it("adds photo constraints for image / deictic posts", () => {
    const prompt = buildDraftPrompt(
      draft({
        threadTitle: "Help styling these for a live taping",
        opText: "",
        postUrl: "https://i.redd.it/abc123.jpg",
      })
    );
    assert.match(prompt, /PHOTO \/ MEDIA CONSTRAINT/);
    assert.match(prompt, /cannot see/i);
    assert.match(prompt, /do not invent colors/i);
    assert.match(prompt, /skip stock openers/i);
    assert.match(prompt, /end with a statement/i);
    assert.doesNotMatch(prompt, /from the pics…/i);
    assert.doesNotMatch(prompt, /—/);
    assert.match(prompt, /live taping/);
    assert.match(prompt, /Thread archetype \(thin ask\)/);
  });
});

describe("listingPostsToDrafts opMediaHint", () => {
  it("sets opMediaHint when the listing url is an image", () => {
    const [mapped] = listingPostsToDrafts(
      [
        listingPost({
          title: "Help styling these for a live taping",
          selftext: "",
          url: "https://i.redd.it/abc123.jpg",
        }),
      ],
      3
    );
    assert.ok(mapped?.opMediaHint);
    assert.match(mapped!.opMediaHint!, /photo/i);
  });
});

describe("parseDraftModelJson", () => {
  it("parses a help-first reply", () => {
    const parsed = parseDraftModelJson(
      JSON.stringify({
        draftText: "  Start with two work shirts you already own.  ",
        intensity: 0,
        rationale: "direct answer",
      })
    );
    assert.deepEqual(parsed, {
      draftText: "Start with two work shirts you already own.",
      intensity: 0,
      rationale: "direct answer",
    });
  });

  it("clamps intensity 2 to 1 unless the comment discloses", () => {
    const soft = parseDraftModelJson(
      JSON.stringify({
        draftText: "Try a heavier cotton tee.",
        intensity: 2,
      })
    );
    assert.equal(soft?.intensity, 1);

    const disclosed = parseDraftModelJson(
      JSON.stringify({
        draftText: "Full disclosure: I built a small helper for this.",
        intensity: 2,
      })
    );
    assert.equal(disclosed?.intensity, 2);
  });

  it("forces intensity 0 on abort or spam memory", () => {
    const parsed = parseDraftModelJson(
      JSON.stringify({ draftText: "Audit what you already own.", intensity: 1 }),
      "Previous run: abort, too promo."
    );
    assert.equal(parsed?.intensity, 0);
    assert.equal(clampModelIntensity(2, "Audit what you already own.", "spam"), 0);
  });

  it("rejects a product mention when memory says help-first", () => {
    const parsed = parseDraftModelJson(
      JSON.stringify({
        draftText: "GoStylens can track the gaps.",
        intensity: 0,
      }),
      "Human called the last reply spam."
    );
    assert.equal(parsed, null);
  });

  it("rejects empty or invalid JSON", () => {
    assert.equal(parseDraftModelJson("{"), null);
    assert.equal(parseDraftModelJson(JSON.stringify({ draftText: "  ", intensity: 0 })), null);
    assert.equal(parseDraftModelJson(JSON.stringify({ intensity: 1 })), null);
  });
});

describe("resolveDraftLlmProvider", () => {
  it("defaults to gemini and accepts anthropic", () => {
    assert.equal(resolveDraftLlmProvider({}), "gemini");
    assert.equal(
      resolveDraftLlmProvider({ COMMUNITY_DRAFT_LLM: "anthropic" }),
      "anthropic"
    );
  });
});

describe("generateDraftViaLlm", () => {
  it("passes the prompt through a fake LlmClient", async () => {
    const fake: LlmClient = {
      provider: "anthropic",
      async completeJson(req) {
        assert.match(req.messages.map((m) => String(m.content)).join(""), /warehouse shift/);
        assert.equal(req.schema.type, "object");
        return {
          text: JSON.stringify({
            draftText: "Start with the shirts you already named.",
            intensity: 0,
          }),
          provider: "anthropic",
          model: "claude-sonnet-5-5",
        };
      },
    };
    const parsed = await generateDraftViaLlm({
      draft: draft(),
      client: fake,
      loadImages: async () => [],
      constraintBrief: false,
    });
    assert.equal(parsed.provider, "anthropic");
    assert.equal(parsed.model, "claude-sonnet-5-5");
    assert.match(parsed.draftText, /shirts you already named/);
    assert.equal(parsed.intensity, 0);
    assert.equal(parsed.opMediaKind, "none");
    assert.equal(parsed.imageAttached, false);
    assert.equal(parsed.imageCount, 0);
    assert.equal(parsed.imageFailReason, undefined);
  });

  it("extracts constraint brief then drafts with CONSTRAINTS in the prompt", async () => {
    let calls = 0;
    const fake: LlmClient = {
      provider: "anthropic",
      async completeJson(req) {
        calls += 1;
        const text = req.messages.map((m) => String(m.content)).join("");
        if (calls === 1) {
          assert.match(text, /hard constraints and must-haves/i);
          return {
            text: JSON.stringify({
              bullets: ["Avoid polyester", "Under EUR 220"],
            }),
            provider: "anthropic",
            model: "claude-sonnet-5-5",
          };
        }
        assert.match(text, /CONSTRAINTS \(from OP/);
        assert.match(text, /Avoid polyester/);
        return {
          text: JSON.stringify({
            draftText: "Skip poly blends; look for cotton fleece under that price.",
            intensity: 0,
          }),
          provider: "anthropic",
          model: "claude-sonnet-5-5",
        };
      },
    };
    const parsed = await generateDraftViaLlm({
      draft: draft({
        threadTitle: "Quality hoodie",
        opText: "No polyester; under EUR 220 cotton hoodie.",
      }),
      client: fake,
      loadImages: async () => [],
      constraintBrief: true,
    });
    assert.equal(calls, 2);
    assert.match(parsed.draftText, /cotton fleece/i);
  });

  it("records attach evidence when loadImages returns pixels", async () => {
    const fake: LlmClient = {
      provider: "gemini",
      async completeJson() {
        return {
          text: JSON.stringify({
            draftText: "Navy trousers work if the shoes stay sharp.",
            intensity: 0,
          }),
          provider: "gemini",
          model: "gemini-2.5-flash",
        };
      },
    };
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const parsed = await generateDraftViaLlm({
      draft: draft({
        imageUrl: "https://i.redd.it/abc.png",
        postUrl: "https://i.redd.it/abc.png",
        opMediaHint: "OP included photo(s).",
      }),
      client: fake,
      loadImages: async () => [
        {
          dataUrl: tinyPng,
          mimeType: "image/png",
          sourceUrl: "https://i.redd.it/abc.png",
          bytes: 68,
        },
      ],
      constraintBrief: false,
    });
    assert.equal(parsed.opMediaKind, "image");
    assert.equal(parsed.imageAttached, true);
    assert.equal(parsed.imageCount, 1);
    assert.equal(parsed.imageFailReason, undefined);
  });

  it("records imageFailReason when media-led but load returns empty", async () => {
    const fake: LlmClient = {
      provider: "gemini",
      async completeJson() {
        return {
          text: JSON.stringify({
            draftText: "What's the dressiest piece in the set?",
            intensity: 0,
          }),
          provider: "gemini",
          model: "gemini-2.5-flash",
        };
      },
    };
    const parsed = await generateDraftViaLlm({
      draft: draft({
        postUrl: "https://www.reddit.com/gallery/abc",
        opMediaHint: "OP included a photo gallery.",
      }),
      client: fake,
      loadImages: async () => [],
      constraintBrief: false,
    });
    assert.equal(parsed.opMediaKind, "gallery");
    assert.equal(parsed.imageAttached, false);
    assert.equal(parsed.imageCount, 0);
    assert.equal(parsed.imageFailReason, "gallery_unresolved");
  });
});

describe("stripEmDashes", () => {
  it("turns sentence-like dashes into periods and others into commas", () => {
    assert.equal(
      stripEmDashes("pleated trousers styled casually — You'd want mid rise."),
      "pleated trousers styled casually. You'd want mid rise."
    );
    assert.equal(
      stripEmDashes("the coherent part — just the name, no link"),
      "the coherent part, just the name, no link"
    );
    assert.equal(
      stripEmDashes("fit–check with space – and more"),
      "fit, check with space, and more"
    );
    assert.doesNotMatch(stripEmDashes("a — b – c"), /[—–]/);
  });
});

const TINY_PNG: FetchedOpImage = {
  dataUrl:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  mimeType: "image/png",
  sourceUrl: "https://i.redd.it/tiny.png",
  bytes: 68,
};

describe("stub hygiene", () => {
  it("discussion stub shares a take without title citation or policy echo", () => {
    const text = buildStubDraft({
      title: "Pantone color of the year 2027: Aqua Splash",
      opText:
        "Would you use Aqua Splash in your wardrobe? Nostalgia for Aqua Sky, chevron prints, chunky necklaces.",
      intensity: 0,
      subreddit: "femalefashionadvice",
      memoryHint: true,
    });
    assert.doesNotMatch(text, /On [“"]/i);
    assert.doesNotMatch(text, /For [“"]/i);
    assert.doesNotMatch(text, /past feedback/i);
    assert.doesNotMatch(text, /help-first/i);
    assert.doesNotMatch(text, /pick one priority/i);
    assert.doesNotMatch(text, /can't see the photos/i);
    assert.doesNotMatch(text, /constraint you already named/i);
    assert.match(text, /taste|take|trend/i);
    assert.match(text, /pantone|aqua|splash|nostalgia|necklaces/i);
  });

  it("advice stub still grounds without On-title opener", () => {
    const text = buildStubDraft({
      title: "Thick work Tshirts",
      opText: "Need shirts that survive a warehouse shift.",
      intensity: 0,
      subreddit: "malefashionadvice",
      memoryHint: true,
    });
    assert.doesNotMatch(text, /On [“"]/i);
    assert.match(text, /you already named/i);
    assert.doesNotMatch(text, /past feedback/i);
  });

  it("presence stub reacts without On-title opener", () => {
    const text = buildPresenceStubDraft({
      title: "Navy trousers + white tee for drinks?",
      opText: "Too casual?",
    });
    assert.doesNotMatch(text, /On [“"]/i);
    assert.doesNotMatch(text, /For [“"]/i);
    assert.match(text, /drinks|trousers|navy/i);
  });
});

describe("draftReply stub fallback", () => {
  it("uses the stub when the selected provider has no API key", async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.COMMUNITY_DRAFT_LLM;
    const outcome = await draftReply(draft());
    assert.equal(outcome.skipped, false);
    if (outcome.skipped) return;
    assert.equal(outcome.provider, "stub");
    assert.equal(outcome.draft.status, "pending_approval");
    assert.equal(outcome.draft.draftProvider, "stub");
    assert.equal(outcome.draft.draftModel, "stub");
    assert.equal(outcome.media.opMediaKind, "none");
    assert.equal(outcome.media.imageAttached, false);
    assert.equal(outcome.media.imageCount, 0);
    assert.match(outcome.draft.draftText, /I'd start from the .+ you already named/i);
    assert.match(outcome.draft.draftText, /warehouse|tshirts|survive/i);
    assert.doesNotMatch(outcome.draft.draftText, /GoStylens/);
    assert.doesNotMatch(outcome.draft.draftText, /[—–]/);
    assert.doesNotMatch(outcome.draft.draftText, /1\)/);
    assert.doesNotMatch(outcome.draft.draftText, /^On [“"]/i);
    assert.doesNotMatch(outcome.draft.draftText, /past feedback/i);
    assert.doesNotMatch(outcome.draft.draftText, /pick one priority/i);
  });

  it("strips em dashes from human text overrides too", async () => {
    process.env.GEMINI_API_KEY = "test-key-not-used";
    const outcome = await draftReply(draft(), {
      text: "Edited by the human — still casual.",
    });
    assert.equal(outcome.skipped, false);
    if (outcome.skipped) return;
    assert.equal(outcome.provider, "stub");
    assert.equal(outcome.draft.draftProvider, "stub");
    assert.equal(outcome.draft.draftModel, "stub");
    assert.equal(outcome.draft.draftText, "Edited by the human, still casual.");
    assert.doesNotMatch(outcome.draft.draftText, /[—–]/);
  });

  it("presence lane uses short stub and forces intensity 0", async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const outcome = await draftReply(
      draft({
        kind: "presence",
        threadTitle: "Navy trousers + white tee for drinks?",
        opText: "Going out after work; not sure if this is too casual.",
        intensity: 1,
      })
    );
    assert.equal(outcome.skipped, false);
    if (outcome.skipped) return;
    assert.equal(outcome.provider, "stub");
    assert.equal(outcome.draft.intensity, 0);
    assert.match(outcome.draft.draftText, /drinks|trousers|navy/i);
    assert.doesNotMatch(outcome.draft.draftText, /^On [“"]/i);
    assert.doesNotMatch(outcome.draft.draftText, /GoStylens/i);
    assert.ok(presenceForcesIntensity0(outcome.draft));
  });

  it("skips media-led drafts when no pixels attach", async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const outcome = await draftReply(
      draft({
        opMediaHint: "OP included photo(s).",
        postUrl: "https://www.reddit.com/gallery/abc",
        threadTitle: "Fit check gallery",
      }),
      { loadImages: async () => [] }
    );
    assert.ok(isDraftSkipped(outcome));
    if (!outcome.skipped) return;
    assert.equal(outcome.reason, "media_unresolved");
    assert.equal(outcome.media.imageAttached, false);
    assert.ok(outcome.media.imageFailReason);
  });

  it("skips media-led as llm_failed when pixels attach but LLM throws", async () => {
    const boom: LlmClient = {
      provider: "anthropic",
      async completeJson() {
        throw new Error(
          '400 {"type":"error","error":{"type":"invalid_request_error","message":"tool_choice: type \\"tool\\" and \\"any\\" are not supported for this model."}}'
        );
      },
    };
    const outcome = await draftReply(
      draft({
        opMediaHint: "OP included photo(s).",
        imageUrl: "https://i.redd.it/tiny.png",
        threadTitle: "Fit check",
      }),
      {
        client: boom,
        loadImages: async () => [TINY_PNG],
      }
    );
    assert.ok(isDraftSkipped(outcome));
    if (!outcome.skipped) return;
    assert.equal(outcome.reason, "llm_failed");
    assert.equal(outcome.media.imageAttached, true);
    assert.equal(outcome.media.imageCount, 1);
    assert.equal(outcome.media.imageFailReason, "llm_failed");
    assert.equal(outcome.provider, "anthropic");
    assert.match(outcome.llmError ?? "", /tool_choice/);
    const err = formatDraftSkipError(
      outcome.reason,
      outcome.subreddit,
      outcome.id,
      outcome.llmError
    );
    assert.ok(isDraftSkipError(err));
    assert.match(err, /^llm_failed:/);
    assert.doesNotMatch(err, /^media_unresolved:/);
  });

  it("does not skip when media-led and pixels attach (stub path)", async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const outcome = await draftReply(
      draft({
        opMediaHint: "OP included photo(s).",
        imageUrl: "https://i.redd.it/tiny.png",
        threadTitle: "Outfit for drinks tonight",
        opText: "Navy trousers and white tee — too casual?",
      }),
      { loadImages: async () => [TINY_PNG] }
    );
    assert.equal(outcome.skipped, false);
    if (outcome.skipped) return;
    assert.equal(outcome.media.imageAttached, true);
    assert.equal(outcome.media.imageCount, 1);
    assert.equal(outcome.provider, "stub");
    assert.doesNotMatch(outcome.draft.draftText, /can't see the photos/i);
  });

  it("LLM path attaches pixels when media-led", async () => {
    const fake: LlmClient = {
      provider: "anthropic",
      async completeJson(req) {
        const parts = req.messages[0]?.content;
        assert.ok(Array.isArray(parts));
        return {
          text: JSON.stringify({
            draftText: "Those loafers with the navy trousers work for drinks.",
            intensity: 0,
          }),
          provider: "anthropic",
          model: "claude-sonnet-5-5",
        };
      },
    };
    const parsed = await generateDraftViaLlm({
      draft: draft({
        opMediaHint: "OP included photo(s).",
        imageUrl: "https://i.redd.it/tiny.png",
      }),
      client: fake,
      loadImages: async () => [TINY_PNG],
      constraintBrief: false,
    });
    assert.equal(parsed.imageAttached, true);
    assert.match(parsed.draftText, /loafers|trousers|drinks/i);
  });
});

describe("buildPresenceDraftPrompt", () => {
  it("requires intensity 0 and bans product plugs", () => {
    const prompt = buildPresenceDraftPrompt(
      draft({
        kind: "presence",
        threadTitle: "Rate my outfit",
        opText: "Wedding guest look.",
      })
    );
    assert.match(prompt, /PRESENCE MODE/);
    assert.match(prompt, /Intensity must be 0/);
    assert.match(prompt, /Do not mention GoStylens/);
    assert.match(prompt, /Persona \(presence\.default\)/);
    assert.match(prompt, /1-2 short sentences/);
    assert.match(prompt, /compliment \+ one (concrete|visible) detail/i);
    assert.match(prompt, /Do NOT coach/i);
    assert.match(prompt, /Authorized personal facts: none/);
    assert.match(prompt, /Thread archetype \(presence react\)/);
    assert.doesNotMatch(prompt, /Soft-CTA pattern/);
    assert.doesNotMatch(prompt, /—/);
  });

  it("uses discussion overlay for opinion invites", () => {
    const prompt = buildPresenceDraftPrompt(
      draft({
        kind: "presence",
        threadTitle: "Pantone color of the year: thoughts?",
        opText: "Would you wear Aqua Splash, or is it nostalgia bait?",
      })
    );
    assert.match(prompt, /Thread archetype \(discussion/);
    assert.match(prompt, /do not coach/i);
  });

  it("generateDraftViaLlm routes presence prompts", async () => {
    const fake: LlmClient = {
      provider: "gemini",
      async completeJson(req) {
        const content = req.messages.map((m) => String(m.content)).join("");
        assert.match(content, /PRESENCE MODE/);
        assert.match(content, /Fit check/);
        return {
          text: JSON.stringify({
            draftText: "That tee + trousers for drinks works if you keep shoes sharp.",
            intensity: 1,
          }),
          provider: "gemini",
          model: "gemini-2.5-flash",
        };
      },
    };
    const parsed = await generateDraftViaLlm({
      draft: draft({
        kind: "presence",
        threadTitle: "Fit check for drinks",
      }),
      client: fake,
      loadImages: async () => [],
    });
    assert.equal(parsed.intensity, 0);
    assert.match(parsed.draftText, /drinks/);
    assert.equal(parsed.imageAttached, false);
  });
});
