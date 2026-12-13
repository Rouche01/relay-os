/**
 * Minimal Telegram Bot API client (HTTP + long poll).
 * No Telegraf/Grammy — keeps Relay adapters thin.
 */

const API = "https://api.telegram.org";

/** Default timeout for sendMessage / setMyCommands / etc. */
export const TELEGRAM_HTTP_TIMEOUT_MS = 20_000;

/**
 * Extra budget beyond Bot API `timeout` for long-poll getUpdates
 * (TLS / scheduling slack). Total abort ≈ pollTimeoutSec*1000 + this.
 */
export const TELEGRAM_LONG_POLL_GRACE_MS = 15_000;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface TelegramClientOptions {
  /** Inject for tests; defaults to global fetch. */
  fetch?: FetchLike;
  /** Non-long-poll HTTP timeout (ms). */
  httpTimeoutMs?: number;
  /** Added to getUpdates long-poll timeout for AbortSignal (ms). */
  longPollGraceMs?: number;
}

export interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramMessage {
  message_id: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  reply_to_message?: TelegramMessage;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface SendMessageParams {
  chat_id: number;
  text: string;
  parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
  reply_markup?: unknown;
  disable_web_page_preview?: boolean;
}

/** Bot API BotCommand — command must match `[a-z0-9_]{1,32}`. */
export interface TelegramBotCommand {
  command: string;
  description: string;
}

export function longPollAbortMs(
  timeoutSec: number,
  graceMs: number = TELEGRAM_LONG_POLL_GRACE_MS
): number {
  const pollMs = Math.max(0, Math.floor(timeoutSec) * 1000);
  return pollMs + Math.max(0, graceMs);
}

export class TelegramClient {
  private readonly fetchImpl: FetchLike;
  private readonly httpTimeoutMs: number;
  private readonly longPollGraceMs: number;
  /** Promise chain so at most one getUpdates HTTP call runs at a time. */
  private getUpdatesTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly botToken: string,
    opts: TelegramClientOptions = {}
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.httpTimeoutMs = opts.httpTimeoutMs ?? TELEGRAM_HTTP_TIMEOUT_MS;
    this.longPollGraceMs =
      opts.longPollGraceMs ?? TELEGRAM_LONG_POLL_GRACE_MS;
  }

  async sendMessage(params: SendMessageParams): Promise<TelegramMessage> {
    return this.call<TelegramMessage>(
      "sendMessage",
      params as unknown as Record<string, unknown>
    );
  }

  /** Register the chat `/` command menu (replaces the previous list). */
  async setMyCommands(commands: TelegramBotCommand[]): Promise<void> {
    await this.call("setMyCommands", { commands });
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text,
    });
  }

  async editMessageReplyMarkup(
    chatId: number,
    messageId: number,
    replyMarkup: unknown = { inline_keyboard: [] }
  ): Promise<void> {
    await this.call("editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup,
    });
  }

  async getUpdates(offset: number, timeoutSec: number): Promise<TelegramUpdate[]> {
    // Serialize: never overlap long-polls (a hung prior call must finish/abort first).
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.getUpdatesTail;
    this.getUpdatesTail = prev.then(() => gate);
    await prev.catch(() => undefined);

    const abortMs = longPollAbortMs(timeoutSec, this.longPollGraceMs);
    try {
      return await this.call<TelegramUpdate[]>(
        "getUpdates",
        {
          offset,
          timeout: timeoutSec,
          allowed_updates: ["message", "callback_query"],
        },
        abortMs
      );
    } finally {
      release();
    }
  }

  private async call<T>(
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number = this.httpTimeoutMs
  ): Promise<T> {
    const url = `${API}/bot${this.botToken}/${method}`;
    const { signal, clear } = createTimeoutSignal(timeoutMs);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (isAbortError(err)) {
        throw new Error(
          `Telegram API ${method} timed out after ${timeoutMs}ms`
        );
      }
      throw err;
    } finally {
      clear();
    }

    const data = (await res.json()) as {
      ok: boolean;
      description?: string;
      result?: T;
    };
    if (!data.ok) {
      throw new Error(
        `Telegram API ${method} failed: ${data.description ?? res.statusText}`
      );
    }
    return data.result as T;
  }
}

/** AbortController + timer (keeps the event loop alive until cleared). */
function createTimeoutSignal(timeoutMs: number): {
  signal: AbortSignal;
  clear: () => void;
} {
  const controller = new AbortController();
  const ms = Math.max(1, Math.floor(timeoutMs));
  const timer = setTimeout(() => {
    controller.abort();
  }, ms);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "AbortError" || name === "TimeoutError";
}
