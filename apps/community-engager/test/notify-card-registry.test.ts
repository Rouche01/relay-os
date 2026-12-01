import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_NOTIFY_CARD_TTL_DAYS,
  NotifyCardRegistry,
  notifyCardKey,
  notifyCardsPath,
} from "../src/telegram/notify-card-registry.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("NotifyCardRegistry", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("persists cards under {dataDir}/telegram/notify-cards.json and resolves by chatId + messageId", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-cards-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    const reg = new NotifyCardRegistry({ dataDir: dir });
    assert.equal(reg.filePath, notifyCardsPath(dir));
    assert.equal(reg.filePath, path.join(dir, "telegram", "notify-cards.json"));

    const saved = await reg.recordCard({
      chatId: 12345,
      messageId: 901,
      actionId: "reddit-1xazz5s",
      threadUrl:
        "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/",
      nowMs,
    });

    assert.equal(saved.actionId, "reddit-1xazz5s");
    assert.equal(
      saved.threadUrl,
      "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/"
    );
    assert.equal(saved.createdAt, "2026-12-01T12:00:00.000Z");

    // Durable across fresh instance
    const reloaded = new NotifyCardRegistry({ dataDir: dir });
    const found = await reloaded.resolveByMessageId(12345, 901, { nowMs });
    assert.deepEqual(found, saved);
    assert.equal(
      await reloaded.resolveByMessageId(12345, 999, { nowMs }),
      undefined
    );

    const raw = JSON.parse(await readFile(reg.filePath, "utf8")) as {
      cards: Record<string, unknown>;
    };
    assert.ok(raw.cards[notifyCardKey(12345, 901)]);
  });

  it("arms and consumes awaitingUrlActionId one-shot per user", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-cards-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const reg = new NotifyCardRegistry({ dataDir: dir });

    await reg.armAwaiting(777, "reddit-aaa", { nowMs });
    await reg.armAwaiting(888, "reddit-bbb", { nowMs });
    // Re-arming overwrites previous action for that user
    await reg.armAwaiting(777, "reddit-ccc", { nowMs: nowMs + 1000 });

    assert.equal(await reg.peekAwaiting(777, { nowMs: nowMs + 2000 }), "reddit-ccc");
    assert.equal(
      await reg.consumeAwaiting(777, { nowMs: nowMs + 2000 }),
      "reddit-ccc"
    );
    // Consumed once → subsequent consume returns undefined
    assert.equal(
      await reg.consumeAwaiting(777, { nowMs: nowMs + 3000 }),
      undefined
    );
    // Other user untouched
    assert.equal(
      await reg.consumeAwaiting(888, { nowMs: nowMs + 3000 }),
      "reddit-bbb"
    );
  });

  it("removeByActionId clears matching cards and awaiting arms without affecting others", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-cards-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const reg = new NotifyCardRegistry({ dataDir: dir });

    await reg.recordCard({
      chatId: 10,
      messageId: 1,
      actionId: "reddit-a",
      threadUrl: "https://www.reddit.com/r/test/comments/a/",
      nowMs,
    });
    await reg.recordCard({
      chatId: 10,
      messageId: 2,
      actionId: "reddit-a",
      threadUrl: "https://www.reddit.com/r/test/comments/a/",
      nowMs,
    });
    await reg.recordCard({
      chatId: 10,
      messageId: 3,
      actionId: "reddit-b",
      threadUrl: "https://www.reddit.com/r/test/comments/b/",
      nowMs,
    });
    await reg.armAwaiting(10, "reddit-a", { nowMs });
    await reg.armAwaiting(20, "reddit-b", { nowMs });

    const removed = await reg.removeByActionId("reddit-a", { nowMs });
    assert.equal(removed, 3);
    assert.equal(await reg.resolveByMessageId(10, 1, { nowMs }), undefined);
    assert.equal(await reg.resolveByMessageId(10, 2, { nowMs }), undefined);
    assert.equal(await reg.peekAwaiting(10, { nowMs }), undefined);

    // Unrelated action remains intact
    const kept = await reg.resolveByMessageId(10, 3, { nowMs });
    assert.equal(kept?.actionId, "reddit-b");
    assert.equal(await reg.peekAwaiting(20, { nowMs }), "reddit-b");
  });

  it("prunes cards and awaiting arms older than 14 days on write", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-cards-"));
    const baseMs = Date.parse("2026-12-01T12:00:00.000Z");
    const reg = new NotifyCardRegistry({ dataDir: dir });

    const staleMs = baseMs - (DEFAULT_NOTIFY_CARD_TTL_DAYS + 1) * DAY_MS;
    const freshMs = baseMs - 2 * DAY_MS;

    await reg.recordCard({
      chatId: 1,
      messageId: 100,
      actionId: "reddit-stale",
      threadUrl: "https://www.reddit.com/r/test/comments/stale/",
      createdAt: new Date(staleMs).toISOString(),
      nowMs: staleMs,
    });
    await reg.armAwaiting(1, "reddit-stale-arm", {
      armedAt: new Date(staleMs).toISOString(),
      nowMs: staleMs,
    });

    // Expired lookup returns undefined even before next write
    assert.equal(
      await reg.resolveByMessageId(1, 100, { nowMs: baseMs }),
      undefined
    );

    // Next write prunes stale entries from disk
    await reg.recordCard({
      chatId: 1,
      messageId: 200,
      actionId: "reddit-fresh",
      threadUrl: "https://www.reddit.com/r/test/comments/fresh/",
      createdAt: new Date(freshMs).toISOString(),
      nowMs: baseMs,
    });

    const state = await reg.readState();
    assert.deepEqual(Object.keys(state.cards), ["1:200"]);
    assert.deepEqual(Object.keys(state.awaitingByUser), []);
  });

  it("serializes concurrent writes without losing entries", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-cards-"));
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const reg = new NotifyCardRegistry({ dataDir: dir });

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        reg.recordCard({
          chatId: 42,
          messageId: 1000 + i,
          actionId: `reddit-${i}`,
          nowMs,
        })
      )
    );

    const state = await reg.readState();
    assert.equal(Object.keys(state.cards).length, 10);
  });

  it("recovers cleanly from corrupt JSON on disk", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-tg-cards-"));
    const file = notifyCardsPath(dir);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{not valid json", "utf8");

    const reg = new NotifyCardRegistry({ dataDir: dir });
    assert.equal(await reg.resolveByMessageId(1, 1), undefined);

    await reg.recordCard({
      chatId: 1,
      messageId: 2,
      actionId: "reddit-ok",
    });
    const entry = await reg.resolveByMessageId(1, 2);
    assert.equal(entry?.actionId, "reddit-ok");
  });
});
