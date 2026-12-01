import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { FileJsonActionStore } from "@relay/action-store";
import {
  markActionPostedAndWatch,
  normalizeCommentPermalink,
} from "../src/admin/mark-posted.js";
import { readPromoLedger } from "../src/policy/promo-ratio.js";
import { readWarmupState } from "../src/policy/warmup.js";
import { readPostWatchQueue } from "../src/stages/post-watch/post-watch.js";

describe("normalizeCommentPermalink", () => {
  it("accepts https comment links", () => {
    const u = normalizeCommentPermalink(
      "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/title/abc123/"
    );
    assert.match(u, /reddit\.com\/r\/capsulewardrobe/);
    assert.match(u, /abc123/);
    assert.doesNotMatch(u, /\/$/);
  });

  it("accepts /comment/<id> deep links", () => {
    const u = normalizeCommentPermalink(
      "https://www.reddit.com/r/fashion/comments/1xadcmv/comment/phy6av1"
    );
    assert.match(u, /phy6av1/);
  });

  it("rejects thread-only permalinks (no comment id)", () => {
    assert.throws(
      () =>
        normalizeCommentPermalink(
          "https://www.reddit.com/r/malefashionadvice/comments/1x6siei/how_can_i_tell/"
        ),
      /comment permalink with an id/
    );
  });

  it("rejects empty", () => {
    assert.throws(() => normalizeCommentPermalink("  "), /required/);
  });
});

describe("markActionPostedAndWatch", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("sets posted + enrolls first-look watch", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-mark-posted-"));
    const storePath = path.join(dir, "actions.json");
    const store = new FileJsonActionStore({ filePath: storePath });
    await store.put({
      id: "reddit-1xazz5s",
      appId: "community-engager",
      status: "approved",
      createdAt: "2026-10-20T20:00:00.000Z",
      updatedAt: "2026-10-20T20:00:00.000Z",
      payload: {
        id: "reddit-1xazz5s",
        subreddit: "capsulewardrobe",
        threadUrl:
          "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/",
        threadTitle: "Best trousers for flying",
        draftText: "Try M&S jersey…",
        status: "approved",
      },
    });

    const nowMs = Date.parse("2026-10-20T21:00:00.000Z");
    const result = await markActionPostedAndWatch(store, "reddit-1xazz5s", {
      postedUrl:
        "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/xyz789/",
      dataDir: dir,
      nowMs,
    });

    assert.equal(result.record.status, "posted");
    assert.equal(result.alreadyPosted, false);
    assert.equal(result.checkAfter, "2026-10-20T22:00:00.000Z");
    assert.ok(result.watchId.startsWith("watch-"));

    const again = await store.get("reddit-1xazz5s");
    const payload = again!.payload as Record<string, unknown>;
    assert.equal(payload.status, "posted");
    assert.match(String(payload.postedUrl), /xyz789/);
    assert.equal(payload.postMode, "manual");

    const queue = await readPostWatchQueue(dir);
    assert.equal(queue.watches.length, 1);
    assert.equal(queue.watches[0]!.draftId, "reddit-1xazz5s");
    assert.equal(queue.watches[0]!.subreddit, "capsulewardrobe");

    // Warmup + promo ledger recorded once for intensity 0
    const warmup = await readWarmupState(dir);
    assert.equal(warmup.helpCommentsPosted, 1);
    const ledger = await readPromoLedger(dir);
    assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.entries[0]!.intensity, 0);
    assert.equal(ledger.entries[0]!.subreddit, "capsulewardrobe");
    assert.equal(ledger.entries[0]!.kind, "help");

    // Re-marking an already-posted action must not double-count warmup or promo ledger
    const remarked = await markActionPostedAndWatch(store, "reddit-1xazz5s", {
      postedUrl:
        "https://www.reddit.com/r/capsulewardrobe/comments/1xazz5s/best_trousers/xyz789/",
      dataDir: dir,
      nowMs: nowMs + 60_000,
    });
    assert.equal(remarked.alreadyPosted, true);
    assert.equal((await readWarmupState(dir)).helpCommentsPosted, 1);
    assert.equal((await readPromoLedger(dir)).entries.length, 1);
  });

  it("records promo ledger (not warmup help count) for intensity >= 1", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ce-mark-posted-"));
    const store = new FileJsonActionStore({
      filePath: path.join(dir, "actions.json"),
    });
    await store.put({
      id: "reddit-promo1",
      appId: "community-engager",
      status: "edited",
      createdAt: "2026-10-20T20:00:00.000Z",
      updatedAt: "2026-10-20T20:00:00.000Z",
      payload: {
        id: "reddit-promo1",
        subreddit: "femalefashionadvice",
        threadUrl:
          "https://www.reddit.com/r/femalefashionadvice/comments/promo1/wardrobe/",
        threadTitle: "Wardrobe app recs",
        draftText: "Soft mention reply",
        intensity: 1,
        kind: "presence",
        jobId: "job-promo-1",
        status: "edited",
      },
    });

    const nowMs = Date.parse("2026-10-20T21:00:00.000Z");
    await markActionPostedAndWatch(store, "reddit-promo1", {
      postedUrl:
        "https://www.reddit.com/r/femalefashionadvice/comments/promo1/wardrobe/c1/",
      dataDir: dir,
      nowMs,
    });

    assert.equal((await readWarmupState(dir)).helpCommentsPosted, 0);
    const ledger = await readPromoLedger(dir);
    assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.entries[0]!.intensity, 1);
    assert.equal(ledger.entries[0]!.kind, "presence");
    assert.equal(ledger.entries[0]!.subreddit, "femalefashionadvice");
    assert.equal(ledger.entries[0]!.jobId, "job-promo-1");
  });
});
