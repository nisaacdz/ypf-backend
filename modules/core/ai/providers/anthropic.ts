/**
 * Claude via the official Anthropic SDK.
 *
 * - Default model: claude-opus-5-5 (AI_DEFAULT_MODEL). Thinking is always on
 *   for this model, so `thinking` is omitted; depth is set per prompt with
 *   `output_config.effort` (set explicitly, because this model defaults to "medium").
 * - Server-side refusal fallbacks are on (`fallbacks: "default"`, beta
 *   `server-side-fallback-2026-07-01`). If a safety classifier declines, the
 *   API re-runs the request on a suitable model inside the same call.
 * - Tools are sent with `strict: true` (forced tool_choice isn't allowed on
 *   this model, so tools are chosen by the model with `auto`).
 * - Top-level automatic prompt caching keeps repeated system prompts cheap.
 */
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming,
  BetaMessageParam,
  BetaTool,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  AiProviderError,
  type AiProvider,
  type ChatMessage,
  type ContentBlock,
  type ProviderRequest,
  type ProviderResponse,
  type StopReason,
} from "../types";

/** The slice of the SDK client this provider uses (lets tests inject a stub). */
export interface AnthropicLikeClient {
  beta: {
    messages: {
      create(params: BetaMessageCreateParamsNonStreaming): Promise<{
        model: string;
        stop_reason: string | null;
        stop_details?: { category?: string | null } | null;
        content: BetaContentBlock[];
        usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null };
      }>;
    };
  };
}

export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

function toParamContent(content: ChatMessage["content"]): string | BetaContentBlockParam[] {
  if (typeof content === "string") return content;
  return content.map((b): BetaContentBlockParam => {
    switch (b.type) {
      case "text":
        return { type: "text", text: b.text };
      case "attachment":
        return b.mediaType === "application/pdf"
          ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b.base64 }, title: b.label }
          : { type: "image", source: { type: "base64", media_type: b.mediaType, data: b.base64 } };
      case "tool_use":
        return { type: "tool_use", id: b.id, name: b.name, input: b.input as Record<string, unknown> };
      case "tool_result":
        return { type: "tool_result", tool_use_id: b.toolUseId, content: b.content, is_error: b.isError ?? false };
    }
  });
}

export function toAnthropicMessages(messages: ChatMessage[]): BetaMessageParam[] {
  return messages.map((m) => ({
    role: m.role,
    // Assistant turns are echoed back exactly as the API returned them (thinking blocks included).
    content: m.role === "assistant" && m.raw !== undefined ? (m.raw as BetaContentBlockParam[]) : toParamContent(m.content),
  }));
}

export function buildAnthropicParams(req: ProviderRequest): BetaMessageCreateParamsNonStreaming {
  const tools: BetaTool[] | undefined = req.tools?.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as BetaTool["input_schema"],
    strict: true,
  }));
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    system: req.system,
    messages: toAnthropicMessages(req.messages),
    cache_control: { type: "ephemeral" },
    output_config: {
      effort: req.effort,
      ...(req.jsonSchema ? { format: { type: "json_schema", schema: req.jsonSchema } } : {}),
    },
    ...(tools && tools.length > 0 ? { tools } : {}),
    betas: [FALLBACK_BETA],
    fallbacks: "default",
  };
}

function mapStop(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end_turn";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "other";
  }
}

export function fromAnthropicContent(content: BetaContentBlock[]): ContentBlock[] {
  const out: ContentBlock[] = [];
  for (const b of content) {
    if (b.type === "text") out.push({ type: "text", text: b.text });
    else if (b.type === "tool_use") out.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
    // thinking / fallback / other blocks stay only in rawAssistantContent
  }
  return out;
}

export class AnthropicProvider implements AiProvider {
  readonly name = "anthropic";
  private client: AnthropicLikeClient | null;

  constructor(options: { apiKey?: string; client?: AnthropicLikeClient }) {
    this.client = options.client ?? (options.apiKey ? (new Anthropic({ apiKey: options.apiKey }) as unknown as AnthropicLikeClient) : null);
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  async complete(req: ProviderRequest): Promise<ProviderResponse> {
    if (!this.client) throw new AiProviderError("The AI provider is not configured", "unavailable");
    try {
      const res = await this.client.beta.messages.create(buildAnthropicParams(req));
      return {
        model: res.model,
        stopReason: mapStop(res.stop_reason),
        refusalCategory: res.stop_reason === "refusal" ? (res.stop_details?.category ?? null) : null,
        content: fromAnthropicContent(res.content),
        rawAssistantContent: res.content,
        usage: {
          inputTokens: res.usage.input_tokens,
          outputTokens: res.usage.output_tokens,
          cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
        },
      };
    } catch (err) {
      // Most specific first; the SDK already retried 408/409/429/5xx twice.
      if (err instanceof Anthropic.RateLimitError) throw new AiProviderError("The AI service is busy; try again shortly", "busy");
      if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
        throw new AiProviderError("The AI provider rejected our credentials", "unavailable");
      }
      if (err instanceof Anthropic.BadRequestError) throw new AiProviderError(`AI request rejected: ${err.message}`, "bad_request");
      if (err instanceof Anthropic.APIConnectionError) throw new AiProviderError("Could not reach the AI service", "busy");
      if (err instanceof Anthropic.APIError) throw new AiProviderError(`AI service error (${err.status ?? "unknown"})`, "upstream");
      throw err;
    }
  }
}
