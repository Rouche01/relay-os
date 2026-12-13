import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FeedbackRequest } from "@relay/protocol";
import {
  TelegramFeedbackAdapter,
  truncateTelegramText,
} from "../src/adapter.js";

function mockClient() {
  const sent: string[] = [];
  const sentParams: Array<{
    text: string;
    chat_id: number;
    reply_markup?: unknown;
  }> = [];
  const callbackAnswers: Array<{ id: string; text?: string }> = [];
  let messageId = 100;
  return {
    sent,
    sentParams,
    callbackAnswers,
    client: {
      async sendMessage(params: {
        text: string;
        chat_id: number;
        reply_markup?: unknown;
      }) {
        sent.push(params.text);
        sentParams.push(params);
        messageId += 1;
        return {
          message_id: messageId,
          chat: { id: params.chat_id },
          date: 0,
        };
      },
      // Yield so pollLoop cannot busy-spin the event loop
      async getUpdates() {
        await new Promise((r) => setTimeout(r, 20));
        return [];
      },
      async answerCallbackQuery(id: string, text?: string) {
        callbackAnswers.push({ id, text });
      },
      async editMessageReplyMarkup() {},
    },
  };
}

async function waitFor(
  pred: () => boolean,
  ms = 1000,
  step = 10
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, step));
  }
}

function approvalRequest(id = "req-1"): FeedbackRequest {
  return {
    id,
    agentId: "agent",
    type: "approval",
    prompt: "Approve draft?",
    required: true,
    context: {},
  };
}

describe("TelegramFeedbackAdapter idle ops", () => {
  it("forwards idle allowlisted text to onIdleMessage and replies", async () => {
    const { client, sent } = mockClient();
    const idleCalls: Array<{
      text: string;
      replyToMessageId?: number;
      chatId: number;
      userId?: number;
    }> = [];
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
      onIdleMessage: async (ctx) => {
        idleCalls.push(ctx);
        return `ok:${ctx.text}`;
      },
    });

    await adapter.ingestAllowlistedText("status");
    await waitFor(() => idleCalls.length === 1);
    assert.deepEqual(idleCalls, [{ text: "status", chatId: 42, userId: 42 }]);
    assert.equal(sent.at(-1), "ok:status");
  });

  it("passes replyToMessageId and chatId to idle handler", async () => {
    const { client } = mockClient();
    const seen: Array<{
      text: string;
      replyToMessageId?: number;
      chatId: number;
    }> = [];
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      chatId: 9001,
      client,
      onIdleMessage: async (ctx) => {
        seen.push({
          text: ctx.text,
          replyToMessageId: ctx.replyToMessageId,
          chatId: ctx.chatId,
        });
      },
    });

    await adapter.ingestAllowlistedText(
      "https://www.reddit.com/r/test/comments/abc/title/def/",
      { replyToMessageId: 101 }
    );
    await waitFor(() => seen.length === 1);
    assert.deepEqual(seen, [
      {
        text: "https://www.reddit.com/r/test/comments/abc/title/def/",
        replyToMessageId: 101,
        chatId: 9001,
      },
    ]);
  });

  it("does not call idle handler while HITL present is pending", async () => {
    const { client, sent } = mockClient();
    let idleCalls = 0;
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
      onIdleMessage: async () => {
        idleCalls += 1;
        return "should-not-send";
      },
    });

    // present() starts poll loop — use client that returns empty updates
    const presentPromise = adapter.present(approvalRequest());
    // Allow present to register pending (sendMessage already sync in mock)
    await Promise.resolve();
    assert.equal(adapter.hasPendingHitl(), true);

    await adapter.ingestAllowlistedText("status");
    assert.equal(idleCalls, 0);
    // First send was the HITL card; no ops reply
    assert.equal(sent.length, 1);
    assert.ok(!sent.some((t) => t === "should-not-send"));

    // Settle HITL so the promise does not hang the test
    await adapter.ingestAllowlistedText("approve");
    const response = await presentPromise;
    assert.equal(response.action, "proceed");
    await adapter.stop();
  });

  it("setOnIdleMessage can attach handler after construction", async () => {
    const { client, sent } = mockClient();
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
    });
    await adapter.ingestAllowlistedText("status");
    assert.equal(sent.length, 0);

    adapter.setOnIdleMessage(async ({ text }) => `got ${text}`);
    await adapter.ingestAllowlistedText("help");
    await waitFor(() => sent.at(-1) === "got help");
    assert.equal(sent.at(-1), "got help");
  });

  it("does not deadlock: idle ops that await present still accept Approve", async () => {
    const { client, sent } = mockClient();
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
    });

    adapter.setOnIdleMessage(async () => {
      // Simulate ops engage: long run that waits for HITL on this same adapter
      const response = await adapter.present(approvalRequest("from-idle"));
      return `done:${response.action}`;
    });

    // Must return immediately even though idle handler is still running
    await Promise.race([
      adapter.ingestAllowlistedText("engage"),
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error("ingest blocked on idle ops")), 50)
      ),
    ]);

    await waitFor(() => adapter.hasPendingHitl());
    // Poll loop can take the next update because idle did not block ingest
    await adapter.ingestAllowlistedText("approve");
    await waitFor(() => sent.some((t) => t === "done:proceed"));
    assert.ok(sent.some((t) => t === "done:proceed"));
    await adapter.stop();
  });

  it("after HITL settles, idle ops works again", async () => {
    const { client, sent } = mockClient();
    const idleCalls: string[] = [];
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
      onIdleMessage: async ({ text }) => {
        idleCalls.push(text);
        return `ops:${text}`;
      },
    });

    const presentPromise = adapter.present(approvalRequest());
    await Promise.resolve();
    await adapter.ingestAllowlistedText("status");
    assert.deepEqual(idleCalls, []);

    await adapter.ingestAllowlistedText("approve");
    await presentPromise;
    assert.equal(adapter.hasPendingHitl(), false);

    await adapter.ingestAllowlistedText("status");
    await waitFor(() => idleCalls.length === 1);
    assert.deepEqual(idleCalls, ["status"]);
    assert.equal(sent.at(-1), "ops:status");
    await adapter.stop();
  });

  it("multiple pending HITL cards do not route unmatched text to ops", async () => {
    const { client, sent } = mockClient();
    let idleCalls = 0;
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
      onIdleMessage: async () => {
        idleCalls += 1;
        return "ops-leak";
      },
    });

    const p1 = adapter.present(approvalRequest("req-a"));
    const p2 = adapter.present(approvalRequest("req-b"));
    await Promise.resolve();
    assert.equal(adapter.hasPendingHitl(), true);

    await adapter.ingestAllowlistedText("status");
    assert.equal(idleCalls, 0);
    assert.ok(!sent.some((t) => t === "ops-leak"));

    // Settle both so the test can exit cleanly
    await adapter.ingestAllowlistedText("approve", { replyToMessageId: 101 });
    await adapter.ingestAllowlistedText("abort", { replyToMessageId: 102 });
    await Promise.all([p1, p2]);
    await adapter.stop();
  });

  it("notify-only card emits onCardSent, auto-proceeds, and routes replies to idle handler", async () => {
    const { client, sentParams } = mockClient();
    const cardsSent: Array<{
      messageId: number;
      chatId: number;
      subjectId?: string;
    }> = [];
    const idleReplies: Array<{ text: string; replyToMessageId?: number }> = [];

    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
      onCardSent: ({ messageId, chatId, request }) => {
        cardsSent.push({
          messageId,
          chatId,
          subjectId: request.context?.subjectId,
        });
      },
      onIdleMessage: async ({ text, replyToMessageId }) => {
        idleReplies.push({ text, replyToMessageId });
        return "marked";
      },
    });

    const notifyReq: FeedbackRequest = {
      id: "req-notify",
      agentId: "agent",
      type: "approval",
      prompt: "Post manually",
      required: true,
      context: {
        subjectId: "reddit-abc123",
        title: "Need advice",
        body: "Here is a helpful reply.",
        url: "https://www.reddit.com/r/test/comments/abc123/need_advice/",
        meta: { kind: "draft", postMode: "manual" },
      },
    };

    const res = await adapter.present(notifyReq);
    assert.equal(res.action, "proceed");
    assert.equal(res.value, true);
    assert.equal(adapter.hasPendingHitl(), false);
    assert.deepEqual(cardsSent, [
      { messageId: 101, chatId: 42, subjectId: "reddit-abc123" },
    ]);
    assert.deepEqual(sentParams[0]?.reply_markup, {
      inline_keyboard: [
        [{ text: "Mark posted", callback_data: "m:reddit-abc123" }],
      ],
    });

    await adapter.ingestAllowlistedText(
      "https://www.reddit.com/r/test/comments/abc123/need_advice/c1/",
      { replyToMessageId: 101 }
    );
    await waitFor(() => idleReplies.length === 1);
    assert.deepEqual(idleReplies, [
      {
        text: "https://www.reddit.com/r/test/comments/abc123/need_advice/c1/",
        replyToMessageId: 101,
      },
    ]);
    await adapter.stop();
  });

  it("m:<actionId> callback arms onMarkPostedArm without settling pending HITL", async () => {
    const { client, callbackAnswers } = mockClient();
    const armed: Array<{ actionId: string; userId: number; messageId?: number }> =
      [];

    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
    });
    adapter.setOnMarkPostedArm((actionId, info) => {
      armed.push({
        actionId,
        userId: info.userId,
        messageId: info.messageId,
      });
    });

    // Keep an unrelated HITL card pending to ensure m: callback doesn't settle it
    const pendingHitl = adapter.present(approvalRequest("req-other"));
    await Promise.resolve();
    assert.equal(adapter.hasPendingHitl(), true);

    await adapter.ingestAllowlistedCallback("m:reddit-manual1", {
      messageId: 99,
      callbackQueryId: "cq-mark-1",
    });

    assert.deepEqual(armed, [
      { actionId: "reddit-manual1", userId: 42, messageId: 99 },
    ]);
    assert.deepEqual(callbackAnswers, [
      {
        id: "cq-mark-1",
        text: "Send the comment permalink (…/comment/<id>)",
      },
    ]);
    assert.equal(adapter.hasPendingHitl(), true);

    // Cleanly settle the unrelated pending HITL
    await adapter.ingestAllowlistedText("approve");
    const res = await pendingHitl;
    assert.equal(res.action, "proceed");
    await adapter.stop();
  });
});

describe("TelegramFeedbackAdapter poll recovery", () => {
  it("continues polling after getUpdates throws (timeout / network)", async () => {
    let calls = 0;
    const sent: string[] = [];
    const client = {
      async sendMessage(params: { text: string; chat_id: number }) {
        sent.push(params.text);
        return {
          message_id: 1,
          chat: { id: params.chat_id },
          date: 0,
        };
      },
      async getUpdates() {
        calls += 1;
        if (calls === 1) {
          throw new Error("Telegram API getUpdates timed out after 40ms");
        }
        if (calls === 2) {
          return [
            {
              update_id: 1,
              message: {
                message_id: 10,
                date: 0,
                chat: { id: 42, type: "private" },
                from: { id: 42, first_name: "op" },
                text: "/status",
              },
            },
          ];
        }
        await new Promise((r) => setTimeout(r, 30));
        return [];
      },
      async answerCallbackQuery() {},
      async editMessageReplyMarkup() {},
    };

    const idleTexts: string[] = [];
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 42,
      client,
      onIdleMessage: async (ctx) => {
        idleTexts.push(ctx.text);
        return "status-ok";
      },
    });
    adapter.start();
    // pollLoop sleeps 2s after the first error before retrying
    await waitFor(() => idleTexts.length === 1, 5000);
    assert.deepEqual(idleTexts, ["/status"]);
    assert.equal(sent.at(-1), "status-ok");
    assert.ok(calls >= 2);
    await adapter.stop();
  });
});

describe("truncateTelegramText", () => {
  it("leaves short text alone", () => {
    assert.equal(truncateTelegramText("hi"), "hi");
  });

  it("truncates long text", () => {
    const long = "x".repeat(5000);
    const out = truncateTelegramText(long, 100);
    assert.ok(out.length <= 100);
    assert.match(out, /truncated/);
  });
});
