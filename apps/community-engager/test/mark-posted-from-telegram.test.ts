import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { FileJsonActionStore } from "@relay/action-store";
import {
  isNotifyOnlyDraft,
  TelegramFeedbackAdapter,
} from "@relay/adapters-telegram";
import type { FeedbackRequest } from "@relay/protocol";
import { readPromoLedger } from "../src/policy/promo-ratio.js";
import { readWarmupState } from "../src/policy/warmup.js";
import { readPostWatchQueue } from "../src/stages/post-watch/post-watch.js";
import {
  parseMarkPostedTelegramInput,
  threadUrlMatchesPermalink,
  tryMarkPostedFromTelegram,
} from "../src/telegram/mark-posted-from-telegram.js";
import { NotifyCardRegistry } from "../src/telegram/notify-card-registry.js";

async function seedAction(
  store: FileJsonActionStore,
  opts: {
    id: string;
    status?: "approved" | "edited" | "posted" | "aborted";
    subreddit?: string;
    threadUrl: string;
    threadTitle?: string;
  }
): Promise<void> {
  const status = opts.status ?? "approved";
  await store.put({
    id: opts.id,
    appId: "community-engager",
    status,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    payload: {
      id: opts.id,
      subreddit: opts.subreddit ?? "capsulewardrobe",
      threadUrl: opts.threadUrl,
      threadTitle: opts.threadTitle ?? `Thread for ${opts.id}`,
      draftText: "Helpful reply",
      status,
    },
  });
}

describe("parseMarkPostedTelegramInput & threadUrlMatchesPermalink", () => {
  it("recognizes /posted commands and bare Reddit URLs, ignores ops text", () => {
    assert.deepEqual(
      parseMarkPostedTelegramInput(
        "/posted https://www.reddit.com/r/test/comments/abc/title/c1/"
      ),
      {
        isSlashCommand: true,
        rawUrl: "https://www.reddit.com/r/test/comments/abc/title/c1/",
      }
    );
    assert.deepEqual(parseMarkPostedTelegramInput("/posted@RelayBot"), {
      isSlashCommand: true,
      rawUrl: "",
    });
    assert.deepEqual(
      parseMarkPostedTelegramInput(
        "https://old.reddit.com/r/test/comments/abc/title/c1/?utm_source=share"
      ),
      {
        isSlashCommand: false,
        rawUrl:
          "https://old.reddit.com/r/test/comments/abc/title/c1/?utm_source=share",
      }
    );
    assert.equal(parseMarkPostedTelegramInput("status"), null);
    assert.equal(parseMarkPostedTelegramInput("/engage"), null);
  });

  it("matches parent thread URLs across subdomains and mobile share links", () => {
    const thread =
      "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/";
    assert.equal(
      threadUrlMatchesPermalink(
        thread,
        "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/xyz789/"
      ),
      true
    );
    assert.equal(
      threadUrlMatchesPermalink(
        thread,
        "https://old.reddit.com/r/capsulewardrobe/comments/1xazz5s/comment/xyz789/"
      ),
      true
    );
    assert.equal(
      threadUrlMatchesPermalink(
        thread,
        "https://www.reddit.com/r/capsulewardrobe/comments/9zzzzzz/other/xyz789/"
      ),
      false
    );
  });
});

describe("tryMarkPostedFromTelegram", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("primary: resolves via replyToMessageId, marks posted, enrolls watch, clears registry", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-mark-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    const registry = new NotifyCardRegistry({ dataDir: dir });

    await seedAction(store, {
      id: "reddit-1xazz5s",
      threadUrl:
        "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/",
    });
    await registry.recordCard({
      chatId: 42,
      messageId: 501,
      actionId: "reddit-1xazz5s",
      threadUrl:
        "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/",
      nowMs,
    });
    // Also arm same action to confirm reply clears both card and arm
    await registry.armAwaiting(42, "reddit-1xazz5s", { nowMs });

    const out = await tryMarkPostedFromTelegram(
      {
        text: "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/xyz789/",
        replyToMessageId: 501,
        chatId: 42,
        userId: 42,
      },
      { registry, store, dataDir: dir, nowMs }
    );

    assert.equal(out.handled, true);
    if (!out.handled || !out.ok) assert.fail("expected ok result");
    assert.equal(out.resolvedBy, "reply");
    assert.equal(out.actionId, "reddit-1xazz5s");
    assert.match(out.reply, /Marked posted · reddit-1xazz5s/);

    const updated = await store.get("reddit-1xazz5s");
    assert.equal(updated?.status, "posted");
    assert.equal(await registry.resolveByMessageId(42, 501, { nowMs }), undefined);
    assert.equal(await registry.peekAwaiting(42, { nowMs }), undefined);

    const queue = await readPostWatchQueue(dir);
    assert.equal(queue.watches.length, 1);
    assert.equal(queue.watches[0]?.draftId, "reddit-1xazz5s");
    assert.equal((await readWarmupState(dir)).helpCommentsPosted, 1);
    assert.equal((await readPromoLedger(dir)).entries.length, 1);
  });

  it("primary replyToMessageId takes precedence over a different armed action", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-mark-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    const registry = new NotifyCardRegistry({ dataDir: dir });

    await seedAction(store, {
      id: "reddit-card1",
      threadUrl: "https://www.reddit.com/r/fashion/comments/card1/t1/",
    });
    await seedAction(store, {
      id: "reddit-armed2",
      threadUrl: "https://www.reddit.com/r/fashion/comments/armed2/t2/",
    });
    await registry.recordCard({
      chatId: 42,
      messageId: 700,
      actionId: "reddit-card1",
      threadUrl: "https://www.reddit.com/r/fashion/comments/card1/t1/",
      nowMs,
    });
    await registry.armAwaiting(42, "reddit-armed2", { nowMs });

    const out = await tryMarkPostedFromTelegram(
      {
        text: "https://www.reddit.com/r/fashion/comments/card1/t1/c1/",
        replyToMessageId: 700,
        chatId: 42,
        userId: 42,
      },
      { registry, store, dataDir: dir, nowMs }
    );

    assert.equal(out.handled, true);
    if (!out.handled || !out.ok) assert.fail("expected ok result");
    assert.equal(out.resolvedBy, "reply");
    assert.equal(out.actionId, "reddit-card1");
    assert.equal((await store.get("reddit-card1"))?.status, "posted");
    assert.equal((await store.get("reddit-armed2"))?.status, "approved");
    // Unrelated arm for reddit-armed2 remains intact
    assert.equal(await registry.peekAwaiting(42, { nowMs }), "reddit-armed2");
  });

  it("secondary: consumes armed awaitingUrlActionId when not replying to a card", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-mark-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    const registry = new NotifyCardRegistry({ dataDir: dir });

    await seedAction(store, {
      id: "reddit-arm1",
      threadUrl: "https://www.reddit.com/r/fashion/comments/arm1/question/",
    });
    await registry.armAwaiting(42, "reddit-arm1", { nowMs });

    // Unrelated ops text falls through without consuming the arm
    const opsCheck = await tryMarkPostedFromTelegram(
      { text: "status", chatId: 42, userId: 42 },
      { registry, store, dataDir: dir, nowMs }
    );
    assert.deepEqual(opsCheck, { handled: false });
    assert.equal(await registry.peekAwaiting(42, { nowMs }), "reddit-arm1");

    const out = await tryMarkPostedFromTelegram(
      {
        text: "https://www.reddit.com/r/fashion/comments/arm1/question/c99/",
        chatId: 42,
        userId: 42,
      },
      { registry, store, dataDir: dir, nowMs }
    );
    assert.equal(out.handled, true);
    if (!out.handled || !out.ok) assert.fail("expected ok result");
    assert.equal(out.resolvedBy, "armed");
    assert.equal(out.actionId, "reddit-arm1");
    assert.equal(await registry.peekAwaiting(42, { nowMs }), undefined);
    assert.equal((await store.get("reddit-arm1"))?.status, "posted");
  });

  it("escape hatch: /posted <url> matches unique approved/edited action by threadUrl", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-mark-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    const registry = new NotifyCardRegistry({ dataDir: dir });

    await seedAction(store, {
      id: "reddit-u1",
      status: "edited",
      threadUrl: "https://www.reddit.com/r/fashion/comments/u1/coat_help/",
    });
    await seedAction(store, {
      id: "reddit-u2",
      status: "approved",
      threadUrl: "https://www.reddit.com/r/fashion/comments/u2/shoe_help/",
    });

    const out = await tryMarkPostedFromTelegram(
      {
        text: "/posted https://www.reddit.com/r/fashion/comments/u1/coat_help/cm1/",
        chatId: 42,
        userId: 42,
      },
      { registry, store, dataDir: dir, nowMs }
    );
    assert.equal(out.handled, true);
    if (!out.handled || !out.ok) assert.fail("expected ok result");
    assert.equal(out.resolvedBy, "thread_match");
    assert.equal(out.actionId, "reddit-u1");
    assert.equal((await store.get("reddit-u1"))?.status, "posted");
  });

  it("escape hatch: /posted <url> reports clear error on 0 or >1 matches", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-mark-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    const registry = new NotifyCardRegistry({ dataDir: dir });

    await seedAction(store, {
      id: "reddit-dup1",
      threadUrl: "https://www.reddit.com/r/fashion/comments/dup/same_thread/",
      threadTitle: "Same thread A",
    });
    await seedAction(store, {
      id: "reddit-dup2",
      threadUrl: "https://www.reddit.com/r/fashion/comments/dup/same_thread/",
      threadTitle: "Same thread B",
    });

    const ambiguous = await tryMarkPostedFromTelegram(
      {
        text: "/posted https://www.reddit.com/r/fashion/comments/dup/same_thread/c1/",
        chatId: 42,
        userId: 42,
      },
      { registry, store, dataDir: dir, nowMs }
    );
    assert.equal(ambiguous.handled, true);
    if (!ambiguous.handled || ambiguous.ok) assert.fail("expected error");
    assert.match(ambiguous.reply, /Ambiguous/);
    assert.match(ambiguous.reply, /reddit-dup1/);
    assert.match(ambiguous.reply, /reddit-dup2/);

    const noMatch = await tryMarkPostedFromTelegram(
      {
        text: "/posted https://www.reddit.com/r/fashion/comments/missing/nope/c1/",
        chatId: 42,
        userId: 42,
      },
      { registry, store, dataDir: dir, nowMs }
    );
    assert.equal(noMatch.handled, true);
    if (!noMatch.handled || noMatch.ok) assert.fail("expected error");
    assert.match(noMatch.reply, /No approved\/edited action matched/);
    assert.match(noMatch.reply, /reddit-dup1/);
  });

  it("bare unmatched Reddit URL returns binding guidance instead of falling through", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-mark-"));
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    const registry = new NotifyCardRegistry({ dataDir: dir });

    const out = await tryMarkPostedFromTelegram(
      {
        text: "https://www.reddit.com/r/fashion/comments/abc/title/c1/",
        chatId: 42,
        userId: 42,
      },
      { registry, store, dataDir: dir }
    );
    assert.equal(out.handled, true);
    if (!out.handled || out.ok) assert.fail("expected error");
    assert.match(out.reply, /Could not bind/);
  });

  it("end-to-end with TelegramFeedbackAdapter: present → Mark posted tap → send URL", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-mark-"));
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    const registry = new NotifyCardRegistry({ dataDir: dir });

    await seedAction(store, {
      id: "reddit-e2e",
      threadUrl: "https://www.reddit.com/r/test/comments/e2e/thread/",
    });

    const sent: string[] = [];
    let msgId = 200;
    const adapter = new TelegramFeedbackAdapter({
      botToken: "test",
      allowlistUserId: 7,
      client: {
        async sendMessage(params: { text: string; chat_id: number }) {
          sent.push(params.text);
          msgId += 1;
          return { message_id: msgId, chat: { id: params.chat_id }, date: 0 };
        },
        async getUpdates() {
          await new Promise((r) => setTimeout(r, 20));
          return [];
        },
        async answerCallbackQuery() {},
        async editMessageReplyMarkup() {},
      },
    });

    adapter.setOnCardSent(async ({ messageId, chatId, request }) => {
      if (!isNotifyOnlyDraft(request) || !request.context?.subjectId) return;
      await registry.recordCard({
        chatId,
        messageId,
        actionId: request.context.subjectId,
        threadUrl: request.context.url,
      });
    });
    adapter.setOnMarkPostedArm(async (actionId, info) => {
      await registry.armAwaiting(info.userId, actionId);
    });
    adapter.setOnIdleMessage(async (ctx) => {
      const marked = await tryMarkPostedFromTelegram(ctx, {
        registry,
        store,
        dataDir: dir,
      });
      if (marked.handled) return marked.reply;
      return "ops-fallback";
    });

    const req: FeedbackRequest = {
      id: "req-e2e",
      agentId: "agent",
      type: "approval",
      prompt: "Manual post",
      required: true,
      context: {
        subjectId: "reddit-e2e",
        title: "Thread",
        body: "Reply text",
        url: "https://www.reddit.com/r/test/comments/e2e/thread/",
        meta: { kind: "draft", postMode: "manual" },
      },
    };
    await adapter.present(req);

    // Tap Mark posted button, then send comment permalink
    await adapter.ingestAllowlistedCallback("m:reddit-e2e", { messageId: 201 });
    await adapter.ingestAllowlistedText(
      "https://www.reddit.com/r/test/comments/e2e/thread/c123/"
    );

    const deadline = Date.now() + 1000;
    while (sent.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.match(sent.at(-1) ?? "", /Marked posted · reddit-e2e/);
    assert.equal((await store.get("reddit-e2e"))?.status, "posted");
    await adapter.stop();
  });
});
