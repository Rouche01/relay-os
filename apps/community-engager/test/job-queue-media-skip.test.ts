import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FanoutSummary } from "@relay/runtime";
import {
  formatRunSummary,
  runSummaryFromFanout,
} from "../src/metrics/job-queue.js";
import type { CommunityDraft } from "../src/types.js";

function opportunity(id: string): CommunityDraft {
  return {
    id,
    platform: "reddit",
    subreddit: "fashion",
    threadUrl: `https://www.reddit.com/r/fashion/comments/${id}/`,
    threadTitle: "Fit check",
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
  };
}

describe("runSummaryFromFanout draft skips", () => {
  it("maps media_unresolved / skipped_gate children to outcome skipped", () => {
    const ops = [opportunity("reddit-a"), opportunity("reddit-b")];
    const fanout: FanoutSummary = {
      stage: "jobs",
      total: 2,
      processed: 2,
      skipped: 0,
      complete: 0,
      aborted: 0,
      failed: 2,
      children: [
        {
          index: 0,
          itemId: "reddit-a",
          state: "FAILED",
          outcome: "failed",
          error: "media_unresolved: r/fashion id=reddit-a",
          stageResults: {
            draft: {
              id: "reddit-a",
              subreddit: "fashion",
              kind: "help",
              scoreTotal: 5,
              intensity: 0,
              memoryUsed: false,
              memoryChars: 0,
              provider: "stub",
              draftChars: 0,
              opMediaKind: "gallery",
              imageAttached: false,
              imageCount: 0,
              imageFailReason: "skipped_gate",
            },
          },
        },
        {
          index: 1,
          itemId: "reddit-b",
          state: "COMPLETE",
          outcome: "complete",
          hitlOutcome: "approved",
          stageResults: {
            draft: {
              id: "reddit-b",
              subreddit: "fashion",
              kind: "help",
              scoreTotal: 6,
              intensity: 0,
              memoryUsed: false,
              memoryChars: 0,
              provider: "stub",
              draftChars: 40,
              opMediaKind: "none",
              imageAttached: false,
              imageCount: 0,
            },
            hitl: { outcome: "approved" },
          },
        },
      ],
    };

    const summary = runSummaryFromFanout(ops, fanout, "COMPLETE");
    assert.equal(summary.jobs[0]!.outcome, "skipped");
    assert.equal(summary.jobs[1]!.outcome, "approved");
    assert.equal(summary.skipped, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.approved, 1);
    assert.match(formatRunSummary(summary), /\[skipped\].*reddit-a/);
  });

  it("maps llm_failed children to outcome skipped (not failed)", () => {
    const ops = [opportunity("reddit-c")];
    const fanout: FanoutSummary = {
      stage: "jobs",
      total: 1,
      processed: 1,
      skipped: 0,
      complete: 0,
      aborted: 0,
      failed: 1,
      children: [
        {
          index: 0,
          itemId: "reddit-c",
          state: "FAILED",
          outcome: "failed",
          error:
            'llm_failed: r/fashion id=reddit-c — 400 tool_choice: type "tool" not supported',
          stageResults: {
            draft: {
              id: "reddit-c",
              subreddit: "fashion",
              kind: "help",
              scoreTotal: 5,
              intensity: 0,
              memoryUsed: false,
              memoryChars: 0,
              provider: "anthropic",
              draftChars: 0,
              opMediaKind: "gallery",
              imageAttached: true,
              imageCount: 1,
              imageFailReason: "llm_failed",
              preview: "400 tool_choice: type \"tool\" not supported",
            },
          },
        },
      ],
    };

    const summary = runSummaryFromFanout(ops, fanout, "COMPLETE");
    assert.equal(summary.jobs[0]!.outcome, "skipped");
    assert.equal(summary.failed, 0);
    assert.equal(summary.skipped, 1);
    assert.match(
      formatRunSummary(summary),
      /\[skipped\].*reddit-c.*llm_failed/
    );
  });
});
