import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { getCommunityConfig } from "../reddit/config.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const DEFAULT_NOTIFY_CARD_TTL_DAYS = 14;

export interface NotifyCardEntry {
  actionId: string;
  threadUrl: string;
  createdAt: string;
}

export interface AwaitingUrlEntry {
  actionId: string;
  armedAt: string;
}

export interface NotifyCardRegistryState {
  version: 1;
  /** Keyed by `${chatId}:${messageId}`. */
  cards: Record<string, NotifyCardEntry>;
  /** Optional awaiting-URL arm keyed by allowlisted user id (stringified). */
  awaitingByUser: Record<string, AwaitingUrlEntry>;
  updatedAt: string;
}

export interface RecordNotifyCardInput {
  chatId: number | string;
  messageId: number | string;
  actionId: string;
  threadUrl?: string;
  createdAt?: string;
  nowMs?: number;
}

export interface NotifyCardRegistryOptions {
  /** Base Reddit data dir (defaults to REDDIT_DATA_DIR via getCommunityConfig). */
  dataDir?: string;
  /** Explicit JSON file path override (takes precedence over dataDir). */
  filePath?: string;
  /** Entries older than this many days are pruned on write (default 14). */
  ttlDays?: number;
}

export function notifyCardsPath(dataDir: string): string {
  return path.join(dataDir, "telegram", "notify-cards.json");
}

export function notifyCardKey(
  chatId: number | string,
  messageId: number | string
): string {
  const c = String(chatId).trim();
  const m = String(messageId).trim();
  if (!c || !m) {
    throw new Error("chatId and messageId are required");
  }
  return `${c}:${m}`;
}

function normalizeUserKey(userId: number | string): string {
  const key = String(userId).trim();
  if (!key) {
    throw new Error("userId is required");
  }
  return key;
}

function emptyState(): NotifyCardRegistryState {
  return {
    version: 1,
    cards: {},
    awaitingByUser: {},
    updatedAt: new Date(0).toISOString(),
  };
}

function isFresh(iso: string, ttlDays: number, nowMs: number): boolean {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  if (ttlDays <= 0) return true;
  const cutoff = nowMs - ttlDays * MS_PER_DAY;
  return ts >= cutoff;
}

function normalizeCardEntry(raw: unknown): NotifyCardEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const actionId = typeof row.actionId === "string" ? row.actionId.trim() : "";
  const createdAt = typeof row.createdAt === "string" ? row.createdAt : "";
  if (!actionId || !createdAt || !Number.isFinite(Date.parse(createdAt))) {
    return null;
  }
  const threadUrl =
    typeof row.threadUrl === "string" ? row.threadUrl.trim() : "";
  return { actionId, threadUrl, createdAt };
}

function normalizeAwaitingEntry(raw: unknown): AwaitingUrlEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const actionId = typeof row.actionId === "string" ? row.actionId.trim() : "";
  const armedAt = typeof row.armedAt === "string" ? row.armedAt : "";
  if (!actionId || !armedAt || !Number.isFinite(Date.parse(armedAt))) {
    return null;
  }
  return { actionId, armedAt };
}

/** Drop card and awaiting entries older than `ttlDays` relative to `nowMs`. */
export function pruneNotifyCardState(
  state: NotifyCardRegistryState,
  ttlDays = DEFAULT_NOTIFY_CARD_TTL_DAYS,
  nowMs = Date.now()
): NotifyCardRegistryState {
  const cards: Record<string, NotifyCardEntry> = {};
  for (const [key, entry] of Object.entries(state.cards)) {
    if (isFresh(entry.createdAt, ttlDays, nowMs)) {
      cards[key] = entry;
    }
  }
  const awaitingByUser: Record<string, AwaitingUrlEntry> = {};
  for (const [userKey, entry] of Object.entries(state.awaitingByUser)) {
    if (isFresh(entry.armedAt, ttlDays, nowMs)) {
      awaitingByUser[userKey] = entry;
    }
  }
  return {
    version: 1,
    cards,
    awaitingByUser,
    updatedAt: state.updatedAt,
  };
}

/**
 * Durable registry mapping Telegram manual-post notify cards (`chatId:messageId`)
 * to their owning actionId, plus an optional per-user awaiting-URL arm triggered
 * by the card's "Mark posted" inline button.
 *
 * Persisted under `{REDDIT_DATA_DIR}/telegram/notify-cards.json`.
 */
export class NotifyCardRegistry {
  readonly filePath: string;
  private readonly ttlDays: number;
  private writeNonce = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: NotifyCardRegistryOptions = {}) {
    if (options.filePath) {
      this.filePath = options.filePath;
    } else {
      const dataDir = options.dataDir ?? getCommunityConfig().reddit.dataDir;
      this.filePath = notifyCardsPath(dataDir);
    }
    this.ttlDays =
      options.ttlDays != null && Number.isFinite(options.ttlDays)
        ? options.ttlDays
        : DEFAULT_NOTIFY_CARD_TTL_DAYS;
  }

  /** Record a sent Telegram notify card for later reply-to resolution. */
  async recordCard(input: RecordNotifyCardInput): Promise<NotifyCardEntry> {
    const actionId = input.actionId.trim();
    if (!actionId) {
      throw new Error("actionId is required");
    }
    const key = notifyCardKey(input.chatId, input.messageId);
    const nowMs = input.nowMs ?? Date.now();
    const createdAt = input.createdAt ?? new Date(nowMs).toISOString();
    if (!Number.isFinite(Date.parse(createdAt))) {
      throw new Error(`Invalid createdAt timestamp: ${createdAt}`);
    }
    const entry: NotifyCardEntry = {
      actionId,
      threadUrl: (input.threadUrl ?? "").trim(),
      createdAt,
    };

    return this.enqueue(async () => {
      const state = await this.readStateFromDisk();
      state.cards[key] = entry;
      await this.writeStateToDisk(state, nowMs);
      return entry;
    });
  }

  /** Look up a previously recorded card by Telegram chat + message id. */
  async resolveByMessageId(
    chatId: number | string,
    messageId: number | string,
    opts?: { nowMs?: number }
  ): Promise<NotifyCardEntry | undefined> {
    const key = notifyCardKey(chatId, messageId);
    const nowMs = opts?.nowMs ?? Date.now();
    return this.enqueue(async () => {
      const state = await this.readStateFromDisk();
      const entry = state.cards[key];
      if (!entry) return undefined;
      if (!isFresh(entry.createdAt, this.ttlDays, nowMs)) return undefined;
      return entry;
    });
  }

  /** Arm the next Reddit URL message from `userId` to bind to `actionId`. */
  async armAwaiting(
    userId: number | string,
    actionId: string,
    opts?: { armedAt?: string; nowMs?: number }
  ): Promise<AwaitingUrlEntry> {
    const userKey = normalizeUserKey(userId);
    const trimmedAction = actionId.trim();
    if (!trimmedAction) {
      throw new Error("actionId is required");
    }
    const nowMs = opts?.nowMs ?? Date.now();
    const armedAt = opts?.armedAt ?? new Date(nowMs).toISOString();
    if (!Number.isFinite(Date.parse(armedAt))) {
      throw new Error(`Invalid armedAt timestamp: ${armedAt}`);
    }
    const entry: AwaitingUrlEntry = {
      actionId: trimmedAction,
      armedAt,
    };

    return this.enqueue(async () => {
      const state = await this.readStateFromDisk();
      state.awaitingByUser[userKey] = entry;
      await this.writeStateToDisk(state, nowMs);
      return entry;
    });
  }

  /** Inspect currently armed actionId for `userId` without consuming it. */
  async peekAwaiting(
    userId: number | string,
    opts?: { nowMs?: number }
  ): Promise<string | undefined> {
    const userKey = normalizeUserKey(userId);
    const nowMs = opts?.nowMs ?? Date.now();
    return this.enqueue(async () => {
      const state = await this.readStateFromDisk();
      const entry = state.awaitingByUser[userKey];
      if (!entry) return undefined;
      if (!isFresh(entry.armedAt, this.ttlDays, nowMs)) return undefined;
      return entry.actionId;
    });
  }

  /** Consume and return the armed actionId for `userId` (one-shot). */
  async consumeAwaiting(
    userId: number | string,
    opts?: { nowMs?: number }
  ): Promise<string | undefined> {
    const userKey = normalizeUserKey(userId);
    const nowMs = opts?.nowMs ?? Date.now();
    return this.enqueue(async () => {
      const state = await this.readStateFromDisk();
      const entry = state.awaitingByUser[userKey];
      if (!entry) return undefined;
      delete state.awaitingByUser[userKey];
      await this.writeStateToDisk(state, nowMs);
      if (!isFresh(entry.armedAt, this.ttlDays, nowMs)) return undefined;
      return entry.actionId;
    });
  }

  /**
   * Remove all card bindings and any awaiting-URL arms for `actionId`.
   * Returns the total number of removed entries (cards + awaiting arms).
   */
  async removeByActionId(
    actionId: string,
    opts?: { nowMs?: number }
  ): Promise<number> {
    const trimmed = actionId.trim();
    if (!trimmed) return 0;
    const nowMs = opts?.nowMs ?? Date.now();
    return this.enqueue(async () => {
      const state = await this.readStateFromDisk();
      let removed = 0;
      for (const [key, entry] of Object.entries(state.cards)) {
        if (entry.actionId === trimmed) {
          delete state.cards[key];
          removed += 1;
        }
      }
      for (const [userKey, entry] of Object.entries(state.awaitingByUser)) {
        if (entry.actionId === trimmed) {
          delete state.awaitingByUser[userKey];
          removed += 1;
        }
      }
      if (removed > 0) {
        await this.writeStateToDisk(state, nowMs);
      }
      return removed;
    });
  }

  /** Read the current persisted state (non-mutating). */
  async readState(): Promise<NotifyCardRegistryState> {
    return this.enqueue(() => this.readStateFromDisk());
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async readStateFromDisk(): Promise<NotifyCardRegistryState> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return emptyState();
      }
      const cards: Record<string, NotifyCardEntry> = {};
      if (
        parsed.cards &&
        typeof parsed.cards === "object" &&
        !Array.isArray(parsed.cards)
      ) {
        for (const [key, val] of Object.entries(
          parsed.cards as Record<string, unknown>
        )) {
          const entry = normalizeCardEntry(val);
          if (entry) cards[key] = entry;
        }
      }
      const awaitingByUser: Record<string, AwaitingUrlEntry> = {};
      if (
        parsed.awaitingByUser &&
        typeof parsed.awaitingByUser === "object" &&
        !Array.isArray(parsed.awaitingByUser)
      ) {
        for (const [userKey, val] of Object.entries(
          parsed.awaitingByUser as Record<string, unknown>
        )) {
          const entry = normalizeAwaitingEntry(val);
          if (entry) awaitingByUser[userKey] = entry;
        }
      }
      return {
        version: 1,
        cards,
        awaitingByUser,
        updatedAt:
          typeof parsed.updatedAt === "string"
            ? parsed.updatedAt
            : new Date(0).toISOString(),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return emptyState();
      }
      console.warn(
        "[telegram-card-registry] read failed; starting from empty state:",
        err
      );
      return emptyState();
    }
  }

  private async writeStateToDisk(
    state: NotifyCardRegistryState,
    nowMs: number
  ): Promise<void> {
    const pruned = pruneNotifyCardState(state, this.ttlDays, nowMs);
    const payload: NotifyCardRegistryState = {
      ...pruned,
      updatedAt: new Date(nowMs).toISOString(),
    };
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${++this.writeNonce}.tmp`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}
