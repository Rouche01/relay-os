import type {
  CreateLlmClientOptions,
  LlmClient,
  LlmJsonRequest,
  LlmJsonResult,
  LlmMessage,
} from "./types.js";
import { DEFAULT_ANTHROPIC_MODEL } from "./types.js";
import {
  asPartArray,
  parseDataUrl,
  splitSystemMessages,
} from "./content-parts.js";

type AnthropicMediaType =
  | "image/jpeg"
  | "image/png"
  | "image/gif"
  | "image/webp";

type AnthropicTextBlock = { type: "text"; text: string };
type AnthropicImageBlock = {
  type: "image";
  source:
    | { type: "base64"; media_type: AnthropicMediaType; data: string }
    | { type: "url"; url: string };
};
type AnthropicContent = string | Array<AnthropicTextBlock | AnthropicImageBlock>;

function toAnthropicMediaType(mime: string): AnthropicMediaType {
  const m = mime.trim().toLowerCase();
  if (m === "image/png") return "image/png";
  if (m === "image/gif") return "image/gif";
  if (m === "image/webp") return "image/webp";
  return "image/jpeg";
}

function toAnthropicContent(content: LlmMessage["content"]): AnthropicContent {
  if (typeof content === "string") return content;
  const blocks: Array<AnthropicTextBlock | AnthropicImageBlock> = [];
  for (const p of asPartArray(content)) {
    if (p.type === "text") {
      const t = p.text.trim();
      if (t) blocks.push({ type: "text", text: t });
      continue;
    }
    if (p.type === "image_url") {
      const url = p.url.trim();
      if (!url) continue;
      const data = parseDataUrl(url);
      if (data) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: toAnthropicMediaType(data.mimeType),
            data: data.data,
          },
        });
      } else {
        blocks.push({
          type: "image",
          source: { type: "url", url },
        });
      }
    }
  }
  if (blocks.length === 0) return "";
  if (blocks.length === 1 && blocks[0]!.type === "text") {
    return blocks[0]!.text;
  }
  return blocks;
}

function splitMessages(messages: LlmMessage[]): {
  system?: string;
  messages: Array<{ role: "user" | "assistant"; content: AnthropicContent }>;
} {
  const { system, messages: rest } = splitSystemMessages(messages);
  const out: Array<{ role: "user" | "assistant"; content: AnthropicContent }> =
    [];
  for (const m of rest) {
    const content = toAnthropicContent(m.content);
    if (typeof content === "string" && !content.trim()) continue;
    if (Array.isArray(content) && content.length === 0) continue;
    out.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content,
    });
  }
  // Anthropic requires messages to start with user; merge consecutive same roles
  // only when both sides are plain strings (multimodal stays as separate turns).
  const merged: Array<{
    role: "user" | "assistant";
    content: AnthropicContent;
  }> = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (
      last &&
      last.role === m.role &&
      typeof last.content === "string" &&
      typeof m.content === "string"
    ) {
      last.content = `${last.content}\n\n${m.content}`;
    } else {
      merged.push({ ...m });
    }
  }
  if (merged.length === 0) {
    throw new Error("AnthropicLlmClient: no user/assistant content in messages");
  }
  if (merged[0]!.role !== "user") {
    merged.unshift({ role: "user", content: "(continue)" });
  }
  return { system, messages: merged };
}

function asObjectSchema(
  schema: Record<string, unknown>
): Record<string, unknown> & { type: "object" } {
  // Anthropic JSON-schema output expects a top-level object schema.
  if (schema.type === "object") {
    return schema as Record<string, unknown> & { type: "object" };
  }
  return { type: "object", ...schema };
}

/**
 * Text content when the SDK could not populate `parsed_output` (rare).
 * Prefer structured `output_config` parse results.
 */
function textFromMessageContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: string }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const t = (block as { text: string }).text.trim();
      if (t) texts.push(t);
    }
  }
  return texts.length ? texts.join("\n") : undefined;
}

export class AnthropicLlmClient implements LlmClient {
  readonly provider = "anthropic" as const;
  private readonly apiKey: string;
  private readonly defaultModel: string;

  constructor(opts: { apiKey: string; model?: string }) {
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.model?.trim() || DEFAULT_ANTHROPIC_MODEL;
  }

  async completeJson(req: LlmJsonRequest): Promise<LlmJsonResult> {
    const Anthropic = (await import("@anthropic-ai/sdk")).default;
    const { jsonSchemaOutputFormat } = await import(
      "@anthropic-ai/sdk/helpers/json-schema"
    );
    const client = new Anthropic({ apiKey: this.apiKey });
    const model = req.model?.trim() || this.defaultModel;
    const { system, messages } = splitMessages(req.messages);
    const schema = asObjectSchema(req.schema);

    // Sonnet 5.5+ rejects forced tool_choice for structured JSON; use
    // output_config / messages.parse instead. (SDK 1.x dropped `temperature`
    // from MessageCreateParams — sampling knobs live elsewhere now.)
    const message = await client.messages.parse({
      model,
      max_tokens: 2048,
      ...(system ? { system } : {}),
      messages,
      output_config: {
        // Runtime schemas are dynamic Records; helper types want const JSON Schema.
        format: jsonSchemaOutputFormat(schema as never),
      },
    });

    if (message.parsed_output != null) {
      return {
        text: JSON.stringify(message.parsed_output),
        provider: "anthropic",
        model,
      };
    }

    const raw = textFromMessageContent(message.content);
    if (raw) {
      // Validate it is JSON before returning.
      JSON.parse(raw);
      return { text: raw, provider: "anthropic", model };
    }

    throw new Error("AnthropicLlmClient: missing parsed_output in response");
  }
}

export function resolveAnthropicApiKey(explicit?: string): string | undefined {
  const key = (explicit ?? process.env.ANTHROPIC_API_KEY ?? "").trim();
  return key || undefined;
}

export function createAnthropicLlmClient(
  opts: CreateLlmClientOptions
): AnthropicLlmClient {
  const apiKey = resolveAnthropicApiKey(opts.apiKey);
  if (!apiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY unset (required for provider=anthropic)"
    );
  }
  return new AnthropicLlmClient({ apiKey, model: opts.model });
}
