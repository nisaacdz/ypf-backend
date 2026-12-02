/**
 * Scripted provider for tests and local development without an API key.
 * Each call shifts the next scripted response (or calls the responder).
 */
import type { AiProvider, ContentBlock, ProviderRequest, ProviderResponse } from "../types";

export type FakeReply =
  | Partial<ProviderResponse>
  | ((req: ProviderRequest) => Partial<ProviderResponse> | Promise<Partial<ProviderResponse>>);

export class FakeProvider implements AiProvider {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  private queue: FakeReply[] = [];

  constructor(private readonly fallback?: FakeReply) {}

  isConfigured() {
    return true;
  }

  enqueue(...replies: FakeReply[]): this {
    this.queue.push(...replies);
    return this;
  }

  async complete(req: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(structuredClone(req));
    const next = this.queue.shift() ?? this.fallback;
    if (!next) throw new Error("FakeProvider: no scripted reply left");
    const partial = typeof next === "function" ? await next(req) : next;
    const content: ContentBlock[] = partial.content ?? [{ type: "text", text: "ok" }];
    return {
      model: partial.model ?? req.model,
      stopReason: partial.stopReason ?? (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
      refusalCategory: partial.refusalCategory ?? null,
      content,
      rawAssistantContent: partial.rawAssistantContent ?? content,
      usage: partial.usage ?? { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 },
    };
  }
}

export const text = (t: string): ContentBlock[] => [{ type: "text", text: t }];
