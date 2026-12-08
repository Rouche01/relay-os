import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDraftMediaEvidence,
  inferOpMediaKindForDraft,
} from "../src/stages/draft/media-evidence.js";
import type { CommunityDraft } from "../src/types.js";

function draft(overrides: Partial<CommunityDraft> = {}): CommunityDraft {
  return {
    id: "reddit-abc",
    platform: "reddit",
    subreddit: "fashion",
    threadUrl: "https://www.reddit.com/r/fashion/comments/abc",
    threadTitle: "Fit check",
    opText: "Rate the look.",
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
    rationale: "test",
    status: "proposed",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("buildDraftMediaEvidence", () => {
  it("reports none when no media and nothing attached", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({
        threadTitle: "How do I rebuild a work capsule?",
        opText:
          "I keep buying pieces that do not work together. Looking for a simple system, not brand recs.",
      }),
      imageCount: 0,
    });
    assert.equal(evidence.opMediaKind, "none");
    assert.equal(evidence.imageAttached, false);
    assert.equal(evidence.imageCount, 0);
    assert.equal(evidence.imageFailReason, undefined);
  });

  it("omits fail reason when load was skipped", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({
        opMediaHint: "OP included photo(s).",
        postUrl: "https://i.redd.it/abc.jpg",
        imageUrl: "https://i.redd.it/abc.jpg",
      }),
      imageCount: 0,
      loadSkipped: true,
    });
    assert.equal(evidence.opMediaKind, "image");
    assert.equal(evidence.imageAttached, false);
    assert.equal(evidence.imageFailReason, undefined);
  });

  it("classifies no_url for media-led drafts without a CDN URL", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({
        opMediaHint: "OP included photo(s).",
        threadTitle: "Help styling these",
        opText: "These shoes?",
      }),
      imageCount: 0,
    });
    assert.equal(evidence.opMediaKind, "image");
    assert.equal(evidence.imageFailReason, "no_url");
  });

  it("classifies gallery_unresolved for gallery postUrls", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({
        postUrl: "https://www.reddit.com/gallery/abc123",
        opMediaHint: "OP included a photo gallery.",
      }),
      imageCount: 0,
    });
    assert.equal(evidence.opMediaKind, "gallery");
    assert.equal(evidence.imageFailReason, "gallery_unresolved");
  });

  it("classifies video_no_still for video OPs without pixels", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({
        postUrl: "https://v.redd.it/abcvid",
        threadTitle: "Thoughts on the jacket?",
        opText: "Quick clip of the fit.",
      }),
      imageCount: 0,
    });
    assert.equal(evidence.opMediaKind, "video");
    assert.equal(evidence.imageFailReason, "video_no_still");
  });

  it("classifies fetch_failed when a direct URL was known but nothing attached", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({
        imageUrl: "https://i.redd.it/abc.jpg",
        postUrl: "https://i.redd.it/abc.jpg",
        opMediaHint: "OP included photo(s).",
      }),
      imageCount: 0,
    });
    assert.equal(evidence.opMediaKind, "image");
    assert.equal(evidence.imageFailReason, "fetch_failed");
  });

  it("classifies fetch_failed when load threw", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({ imageUrl: "https://i.redd.it/abc.jpg" }),
      imageCount: 0,
      loadThrew: true,
    });
    assert.equal(evidence.imageFailReason, "fetch_failed");
  });

  it("reports attached pixels without a fail reason", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({
        imageUrl: "https://i.redd.it/abc.jpg",
        opMediaHint: "OP included photo(s).",
      }),
      imageCount: 2,
    });
    assert.equal(evidence.opMediaKind, "image");
    assert.equal(evidence.imageAttached, true);
    assert.equal(evidence.imageCount, 2);
    assert.equal(evidence.imageFailReason, undefined);
  });

  it("honors explicit skipped_gate", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({ opMediaHint: "OP included photo(s)." }),
      imageCount: 0,
      imageFailReason: "skipped_gate",
    });
    assert.equal(evidence.imageFailReason, "skipped_gate");
  });

  it("honors explicit llm_failed even when pixels attached", () => {
    const evidence = buildDraftMediaEvidence({
      draft: draft({ opMediaHint: "OP included photo(s)." }),
      imageCount: 1,
      imageFailReason: "llm_failed",
    });
    assert.equal(evidence.imageFailReason, "llm_failed");
    assert.equal(evidence.imageAttached, true);
    assert.equal(evidence.imageCount, 1);
  });
});

describe("inferOpMediaKindForDraft", () => {
  it("falls back to image when only opMediaHint is set", () => {
    assert.equal(
      inferOpMediaKindForDraft(
        draft({
          opMediaHint: "OP included photo(s).",
          threadTitle: "Thoughts?",
          opText: "Long enough body that is not deictic about photos at all here.",
        })
      ),
      "image"
    );
  });
});
