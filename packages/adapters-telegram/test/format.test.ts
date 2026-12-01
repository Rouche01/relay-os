import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FeedbackRequest } from "@relay/protocol";
import {
  formatFeedbackMessage,
  isNotifyOnlyDraft,
  markPostedKeyboard,
  parseMarkPostedCallbackData,
  replyMarkupForFeedback,
  resolveFeedbackKind,
} from "../src/format.js";

function base(
  partial: Partial<FeedbackRequest> &
    Pick<FeedbackRequest, "type" | "prompt">
): FeedbackRequest {
  return {
    id: "req1",
    agentId: "agent-1",
    required: true,
    ...partial,
  };
}

describe("resolveFeedbackKind", () => {
  it("reads meta.kind", () => {
    assert.equal(
      resolveFeedbackKind(
        base({
          type: "approval",
          prompt: "Approve?",
          context: { meta: { kind: "draft" } },
        })
      ),
      "draft"
    );
    assert.equal(
      resolveFeedbackKind(
        base({
          type: "confirmation",
          prompt: "CAPTCHA",
          context: { meta: { kind: "interstitial" } },
        })
      ),
      "interstitial"
    );
  });

  it("falls back from request type when meta missing", () => {
    assert.equal(
      resolveFeedbackKind(base({ type: "credential", prompt: "creds" })),
      "login"
    );
    assert.equal(
      resolveFeedbackKind(base({ type: "choice", prompt: "pick" })),
      "discover"
    );
  });
});

describe("formatFeedbackMessage", () => {
  it("formats a draft card with subreddit header and edit footer", () => {
    const text = formatFeedbackMessage(
      base({
        type: "approval",
        prompt: "Approve this draft?",
        context: {
          title: "Help with sizing",
          body: "Try going true to size.",
          url: "https://www.reddit.com/r/AusFemaleFashion/comments/1/",
          subjectId: "reddit-abc",
          details: [
            { label: "Subreddit", value: "r/AusFemaleFashion" },
            { label: "Score", value: "4/5" },
            { label: "Intensity", value: "0" },
            { label: "Hint", value: "hidden in footer" },
          ],
          meta: { kind: "draft" },
        },
      })
    );
    assert.match(text, /<b>Draft<\/b> · r\/AusFemaleFashion/);
    assert.match(text, /Help with sizing/);
    assert.match(text, /<b>Reply draft<\/b>/);
    assert.match(text, /Try going true to size/);
    assert.match(text, /edit:/);
    assert.match(text, /dry-run or live post/);
    assert.match(text, /score 4\/5/);
    assert.doesNotMatch(text, /hidden in footer/);
    assert.doesNotMatch(text, /<b>Subreddit:<\/b>/);
    assert.doesNotMatch(text, /<b>Status:<\/b>/);
    assert.doesNotMatch(text, /<b>Id:<\/b>/);
  });

  it("formats notify-only draft: copy-first, no Approve chrome", () => {
    const req = base({
      type: "approval",
      prompt: "Copy the reply and paste it on Reddit yourself — nothing is posted automatically.",
      context: {
        title: "Capsule help",
        body: "Try neutrals.",
        url: "https://www.reddit.com/r/test/comments/1/",
        subjectId: "reddit-1",
        details: [
          { label: "Subreddit", value: "r/test" },
          { label: "Score", value: "8/8" },
          { label: "Warmup", value: "help comments 3 < 10" },
        ],
        meta: { kind: "draft", postMode: "manual" },
      },
    });
    assert.equal(isNotifyOnlyDraft(req), true);
    const text = formatFeedbackMessage(req);
    assert.match(text, /<b>Post on Reddit<\/b> · r\/test/);
    assert.match(text, /<b>Copy this reply<\/b>/);
    assert.match(text, /Try neutrals/);
    assert.match(text, /nothing is posted automatically/);
    assert.match(text, /href="https:\/\/www\.reddit\.com\/r\/test\/comments\/1\/"/);
    assert.doesNotMatch(text, /Approve/);
    assert.doesNotMatch(text, /Abort/);
    assert.doesNotMatch(text, /dry-run or live post/);
    assert.doesNotMatch(text, /<b>Score:<\/b>/);
    assert.doesNotMatch(text, /<b>Status:<\/b>/);
    assert.doesNotMatch(text, /Rationale/);
    const markup = replyMarkupForFeedback(req) as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    assert.deepEqual(markup.inline_keyboard, [
      [{ text: "Mark posted", callback_data: "m:reddit-1" }],
    ]);
  });

  it("notify-only draft without subjectId (or >64B) falls back to empty keyboard", () => {
    const noSubj = base({
      type: "approval",
      prompt: "Copy reply",
      context: {
        body: "hi",
        meta: { kind: "draft", postMode: "manual" },
      },
    });
    assert.deepEqual(replyMarkupForFeedback(noSubj), { inline_keyboard: [] });
    assert.deepEqual(markPostedKeyboard("x".repeat(63)), {
      inline_keyboard: [],
    });
    assert.equal(parseMarkPostedCallbackData("m:reddit-1xazz5s"), "reddit-1xazz5s");
    assert.equal(parseMarkPostedCallbackData("r:ok:req1"), null);
    assert.equal(parseMarkPostedCallbackData("m:"), null);
  });

  it("formats discover with pick-one header and options", () => {
    const text = formatFeedbackMessage(
      base({
        type: "choice",
        prompt: "Promote a discovered subreddit?",
        options: ["r/malehairadvice", "none (skip)"],
        context: {
          title: "Promote a discovered subreddit?",
          body: "r/malehairadvice · fit 8/10",
          details: [{ label: "Candidates", value: "1" }],
          meta: { kind: "discover" },
        },
      })
    );
    assert.match(text, /<b>Discover<\/b> · promote one or more/);
    assert.match(text, /<b>Candidates<\/b>/);
    assert.match(text, /r\/malehairadvice/);
    assert.match(text, /r\/a, r\/b/);
    assert.match(text, /none \(skip\)/);
    assert.doesNotMatch(text, /edit:/);
  });

  it("formats login credentials without Approve hint in footer", () => {
    const text = formatFeedbackMessage(
      base({
        type: "credential",
        prompt: "Reddit browser session needed",
        context: {
          title: "Reddit session",
          url: "https://www.reddit.com/login/",
          details: [{ label: "Stage", value: "ensure_session" }],
          meta: { kind: "login" },
        },
      })
    );
    assert.match(text, /<b>Login<\/b> · credentials needed/);
    assert.match(text, /username on line 1/);
    assert.doesNotMatch(text, /Approve \/ Abort below/);
  });

  it("formats interstitial challenge with headed-browser footer", () => {
    const text = formatFeedbackMessage(
      base({
        type: "confirmation",
        prompt: "Solve CAPTCHA",
        context: {
          title: "Discover blocked — solve CAPTCHA",
          url: "https://www.reddit.com/",
          details: [
            { label: "Reason", value: "humanity_wall" },
            { label: "Hint", value: "Solve in browser" },
          ],
          meta: { kind: "interstitial" },
        },
      })
    );
    assert.match(text, /<b>Challenge<\/b> · prove humanity/);
    assert.match(text, /headed browser/);
    assert.doesNotMatch(text, /Solve in browser/);
    assert.doesNotMatch(text, /edit:/);
  });

  it("formats otp challenge", () => {
    const text = formatFeedbackMessage(
      base({
        type: "credential",
        prompt: "Enter OTP",
        context: {
          title: "Reddit session",
          meta: { kind: "otp" },
        },
      })
    );
    assert.match(text, /<b>Challenge<\/b> · one-time code/);
    assert.match(text, /code\/secret/);
  });
});
