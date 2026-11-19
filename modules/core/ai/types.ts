/**
 * Provider-neutral shapes the AI gateway speaks. Providers (Anthropic today,
 * a fake for tests) translate to and from their own SDK types, so feature
 * code never depends on one vendor.
 */

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type AttachmentMediaType = "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "application/pdf";

export type ContentBlock =
  | { type: "text"; text: string }
  /** An image or PDF the model should read (e.g. a receipt photo). */
  | { type: "attachment"; mediaType: AttachmentMediaType; base64: string; label: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean };

export interface ChatMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
  /**
   * The provider's own assistant content, passed back unchanged on the next
   * request (e.g. Claude's thinking blocks must be returned as they came).
   */
  raw?: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool input (objects must set additionalProperties: false). */
  inputSchema: Record<string, unknown>;
}

export interface ProviderRequest {
  model: string;
  system: string;
  messages: ChatMessage[];
  maxTokens: number;
  effort: Effort;
  tools?: ToolSpec[];
  /** Constrain the final answer to this JSON Schema (structured output). */
  jsonSchema?: Record<string, unknown>;
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other";

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface ProviderResponse {
  /** Model that actually served the request (may differ after a refusal fallback). */
  model: string;
  stopReason: StopReason;
  /** Refusal category when stopReason is "refusal" (e.g. "cyber"), else null. */
  refusalCategory: string | null;
  content: ContentBlock[];
  /** Opaque assistant content to echo back in multi-turn tool loops. */
  rawAssistantContent: unknown;
  usage: ProviderUsage;
}

export interface AiProvider {
  readonly name: string;
  /** True when the provider has credentials and can be called. */
  isConfigured(): boolean;
  complete(request: ProviderRequest): Promise<ProviderResponse>;
}

/** Raised by providers for failures the gateway should map to HTTP errors. */
export class AiProviderError extends Error {
  constructor(
    message: string,
    readonly kind: "unavailable" | "busy" | "bad_request" | "upstream",
  ) {
    super(message);
    this.name = "AiProviderError";
  }
}
