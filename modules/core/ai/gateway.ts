/**
 * The AI gateway: the only way YPF code calls a language model.
 *
 *   const r = await generate({ prompt: "finance.receipt_extract", actor, input: "Extract the receipt",
 *                              documents: [{ label: "receipt.jpg (OCR)", content: ocrText }] });
 *   if (r.status === "OK") use(r.data);
 *
 *   const r = await runWithTools({ prompt: "finance.copilot", actor, input: question,
 *                                  tools: financeReadTools(actor), requireGrounding: true });
 *
 * Every call:
 *  1. checks the AI kill switch and the feature's on/off setting,
 *  2. enforces the person's daily token cap,
 *  3. redacts personal identifiers from the input and from tool results,
 *  4. wraps outside documents as untrusted data and flags injection attempts,
 *  5. validates structured output against the prompt's Zod schema,
 *  6. for tool loops, checks that every figure in the answer came from a tool,
 *  7. logs the interaction (redacted) with tokens, latency and status.
 *
 * AI never writes: tools passed to runWithTools must be read-only or create
 * drafts. Approving, posting and paying stay with people.
 */
import { createHash } from "crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import variables from "@/configs/env";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { AiFeatureSettings, AiInteractions } from "../db/schema";
import type { Actor, RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { checkGrounding } from "./grounding";
import { AnthropicProvider } from "./providers/anthropic";
import { redactDeep, redactPii } from "./redaction";
import { getAiFeature, getPrompt, toStrictJsonSchema, type PromptDef } from "./registry";
import { AiProviderError, type AiProvider, type AttachmentMediaType, type ChatMessage, type ContentBlock, type ProviderUsage } from "./types";
import { UNTRUSTED_CONTENT_RULES, wrapUntrusted, type UntrustedDocument } from "./untrusted";

// ─── Provider ───────────────────────────────────────────────────────────────

let provider: AiProvider | null = null;

export function getAiProvider(): AiProvider {
  provider ??= new AnthropicProvider({ apiKey: variables.services.ai.anthropicApiKey });
  return provider;
}

/** Swap the provider (tests, local dev with FakeProvider). Pass null to reset. */
export function setAiProvider(p: AiProvider | null): void {
  provider = p;
}

// ─── Feature switches ───────────────────────────────────────────────────────

const settingCache = new Map<string, { enabled: boolean; at: number }>();
const SETTING_TTL_MS = 30_000;

export async function isAiFeatureEnabled(key: string): Promise<boolean> {
  if (!variables.services.ai.enabled) return false;
  const def = getAiFeature(key);
  if (!def) return false;
  const hit = settingCache.get(key);
  if (hit && Date.now() - hit.at < SETTING_TTL_MS) return hit.enabled;
  const [row] = await dbClient.db.select().from(AiFeatureSettings).where(eq(AiFeatureSettings.feature, key));
  const enabled = row ? row.enabled : def.defaultEnabled;
  settingCache.set(key, { enabled, at: Date.now() });
  return enabled;
}

export async function setAiFeatureEnabled(
  key: string,
  enabled: boolean,
  reason: string,
  actor: Actor,
  request?: RequestContext,
): Promise<void> {
  if (!getAiFeature(key)) throw new ApiError(`Unknown AI feature "${key}"`, 404);
  const by = actor.type === "USER" ? actor.constituentId : null;
  await dbClient.db.transaction(async (tx) => {
    await tx
      .insert(AiFeatureSettings)
      .values({ feature: key, enabled, updatedBy: by, reason })
      .onConflictDoUpdate({
        target: AiFeatureSettings.feature,
        set: { enabled, updatedBy: by, reason, updatedAt: new Date() },
      });
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: enabled ? "ai_feature.enabled" : "ai_feature.disabled",
      resource: { type: "ai_feature", id: key },
      reason,
      request,
    });
  });
  settingCache.delete(key);
}

// ─── Quota ──────────────────────────────────────────────────────────────────

function startOfUtcDay(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export async function tokensUsedToday(actorId: string): Promise<number> {
  const [row] = await dbClient.db
    .select({ n: sql<number>`coalesce(sum(${AiInteractions.inputTokens} + ${AiInteractions.outputTokens}), 0)::int` })
    .from(AiInteractions)
    .where(and(eq(AiInteractions.actorId, actorId), gte(AiInteractions.createdAt, startOfUtcDay())));
  return row?.n ?? 0;
}

// ─── Shared plumbing ────────────────────────────────────────────────────────

export type AiStatus = "OK" | "REFUSED" | "TRUNCATED" | "INVALID_OUTPUT" | "UNGROUNDED" | "BLOCKED" | "ERROR";

export interface AiResult<T = unknown> {
  interactionId: string;
  status: AiStatus;
  /** Final answer text (with placeholders like [EMAIL_1] where PII was redacted). */
  text: string | null;
  /** Parsed structured output when the prompt defines an output schema. */
  data: T | null;
  model: string | null;
  usage: ProviderUsage;
  /** Outside content that looked like an attempt to instruct the model. */
  injectionSignals: { label: string; signals: string[] }[];
  /** Figures in the answer that no tool returned (tool loops with grounding). */
  ungrounded: string[];
  /** Placeholder → value map for restoring PII in the UI. Never persisted. */
  piiMap: Map<string, string>;
}

interface Prepared {
  prompt: PromptDef;
  system: string;
  firstMessage: string;
  redactions: Record<string, number>;
  injectionSignals: { label: string; signals: string[] }[];
  piiMap: Map<string, string>;
  inputHash: string;
}

async function prepare(
  promptRef: string,
  actor: Actor,
  input: string,
  documents: UntrustedDocument[] | undefined,
  attachmentCount = 0,
): Promise<Prepared> {
  const prompt = getPrompt(promptRef);
  if (!prompt) throw new ApiError(`Unknown AI prompt "${promptRef}"`, 500);
  if (!(await isAiFeatureEnabled(prompt.feature))) {
    throw new ApiError("This AI feature is switched off.", 403, "AI_FEATURE_DISABLED");
  }
  if (!getAiProvider().isConfigured()) {
    throw new ApiError("AI assistance isn't available right now.", 503, "AI_UNAVAILABLE");
  }
  if (actor.type === "USER") {
    const used = await tokensUsedToday(actor.constituentId);
    if (used >= variables.services.ai.userDailyTokenCap) {
      throw new ApiError("You've reached today's AI usage limit. It resets at midnight (GMT).", 429, "AI_QUOTA_EXCEEDED");
    }
  }

  // Wrap documents first (injection detection sees the original text), then
  // redact documents and request together so each placeholder means one value.
  let injectionSignals: Prepared["injectionSignals"] = [];
  let combined = input;
  if (documents && documents.length > 0) {
    const wrapped = wrapUntrusted(documents);
    injectionSignals = wrapped.injectionSignals;
    combined = `${wrapped.text}\n\n${input}`;
  }
  const redacted = redactPii(combined);
  const counts: Record<string, number> = { ...redacted.counts };
  const piiMap = redacted.map;
  const hasDocuments = (!!documents && documents.length > 0) || attachmentCount > 0;

  const systemParts = [prompt.system];
  if (hasDocuments) systemParts.push(UNTRUSTED_CONTENT_RULES);
  systemParts.push(
    "Personal details may appear as placeholders such as [EMAIL_1] or [PHONE_2]. Keep placeholders exactly as written; never guess the real values.",
  );

  const firstMessage = redacted.text;
  return {
    prompt,
    system: systemParts.join("\n\n"),
    firstMessage,
    redactions: counts,
    injectionSignals,
    piiMap,
    inputHash: createHash("sha256").update(firstMessage).digest("hex"),
  };
}

function textOf(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function addUsage(a: ProviderUsage, b: ProviderUsage): ProviderUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  };
}

const ZERO: ProviderUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

async function logInteraction(row: typeof AiInteractions.$inferInsert): Promise<string> {
  try {
    const [r] = await dbClient.db.insert(AiInteractions).values(row).returning({ id: AiInteractions.id });
    return r.id;
  } catch (err) {
    logger.error({ err, feature: row.feature }, "Failed to log AI interaction");
    return "unlogged";
  }
}

function mapProviderError(err: unknown): ApiError {
  if (err instanceof AiProviderError) {
    if (err.kind === "busy") return new ApiError("The AI service is busy. Please try again in a moment.", 503, "AI_BUSY");
    if (err.kind === "unavailable") return new ApiError("AI assistance isn't available right now.", 503, "AI_UNAVAILABLE");
    return new ApiError("The AI request failed.", 502, "AI_ERROR");
  }
  return new ApiError("The AI request failed.", 502, "AI_ERROR");
}

function parseStructured<T>(prompt: PromptDef, text: string): { data: T | null; ok: boolean } {
  if (!prompt.output) return { data: null, ok: true };
  try {
    const parsed = (prompt.output as z.ZodType<T>).safeParse(JSON.parse(text));
    return parsed.success ? { data: parsed.data, ok: true } : { data: null, ok: false };
  } catch {
    return { data: null, ok: false };
  }
}

// ─── Single call ────────────────────────────────────────────────────────────

export interface GenerateInput {
  /** Prompt id ("finance.receipt_extract") or exact version ("finance.receipt_extract@2"). */
  prompt: string;
  actor: Actor;
  /** The request text (redacted before sending). */
  input: string;
  /** Outside content: OCR text, emails, CVs. Delimited as untrusted data. */
  documents?: UntrustedDocument[];
  /**
   * Images or PDFs for the model to read (receipts, invoices). These can't be
   * redacted, so only send files that belong in the prompt's data class.
   * They are treated as untrusted, like documents.
   */
  attachments?: { label: string; mediaType: AttachmentMediaType; base64: string }[];
}

const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

function userContent(text: string, attachments: GenerateInput["attachments"]): ChatMessage["content"] {
  if (!attachments || attachments.length === 0) return text;
  if (attachments.length > MAX_ATTACHMENTS) throw new ApiError(`At most ${MAX_ATTACHMENTS} files per AI request`, 400);
  for (const a of attachments) {
    if (Buffer.byteLength(a.base64, "base64") > MAX_ATTACHMENT_BYTES) throw new ApiError("Files sent to AI must be 8 MB or smaller", 400);
  }
  return [
    ...attachments.map((a): ContentBlock => ({ type: "attachment", mediaType: a.mediaType, base64: a.base64, label: a.label })),
    { type: "text", text },
  ];
}

export async function generate<T = unknown>(args: GenerateInput): Promise<AiResult<T>> {
  const p = await prepare(args.prompt, args.actor, args.input, args.documents, args.attachments?.length ?? 0);
  const content = userContent(p.firstMessage, args.attachments);
  const started = Date.now();
  const base = {
    feature: p.prompt.feature,
    promptId: p.prompt.id,
    promptVersion: p.prompt.version,
    provider: getAiProvider().name,
    actorId: args.actor.type === "USER" ? args.actor.constituentId : null,
    actorType: args.actor.type,
    inputHash: p.inputHash,
    redactions: args.attachments?.length ? { ...p.redactions, UNREDACTED_ATTACHMENTS: args.attachments.length } : p.redactions,
    injectionSignals: p.injectionSignals.length ? p.injectionSignals : null,
  };

  let res;
  try {
    res = await getAiProvider().complete({
      model: p.prompt.model ?? variables.services.ai.defaultModel,
      system: p.system,
      messages: [{ role: "user", content }],
      maxTokens: p.prompt.maxTokens,
      effort: p.prompt.effort,
      jsonSchema: p.prompt.output ? toStrictJsonSchema(p.prompt.output) : undefined,
    });
  } catch (err) {
    const mapped = mapProviderError(err);
    await logInteraction({ ...base, status: "ERROR", error: (err as Error).message?.slice(0, 1000), latencyMs: Date.now() - started });
    throw mapped;
  }

  const text = textOf(res.content);
  let status: AiStatus = "OK";
  let data: T | null = null;
  if (res.stopReason === "refusal") status = "REFUSED";
  else if (res.stopReason === "max_tokens") status = "TRUNCATED";
  else {
    const parsed = parseStructured<T>(p.prompt, text);
    data = parsed.data;
    if (!parsed.ok) status = "INVALID_OUTPUT";
  }

  const interactionId = await logInteraction({
    ...base,
    model: res.model,
    status,
    stopReason: res.stopReason === "refusal" ? `refusal:${res.refusalCategory ?? "unspecified"}` : res.stopReason,
    output: data ?? (text ? { text } : null),
    inputTokens: res.usage.inputTokens,
    outputTokens: res.usage.outputTokens,
    cacheReadTokens: res.usage.cacheReadTokens,
    latencyMs: Date.now() - started,
  });

  return {
    interactionId,
    status,
    text: status === "REFUSED" ? null : text,
    data,
    model: res.model,
    usage: res.usage,
    injectionSignals: p.injectionSignals,
    ungrounded: [],
    piiMap: p.piiMap,
  };
}

// ─── Tool loop ──────────────────────────────────────────────────────────────

export interface AiTool<TIn = unknown> {
  name: string;
  description: string;
  input: z.ZodType<TIn>;
  /** Runs with the caller's own permissions. Must not approve, post or pay. */
  run(input: TIn, ctx: { actor: Actor }): Promise<unknown>;
}

export interface RunWithToolsInput extends GenerateInput {
  tools: AiTool<any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Hard cap on model turns (default 8). */
  maxIterations?: number;
  /** Require every figure in the answer to come from a tool result (default true). */
  requireGrounding?: boolean;
}

const MAX_TOOL_RESULT_CHARS = 50_000;

export async function runWithTools<T = unknown>(args: RunWithToolsInput): Promise<AiResult<T>> {
  const p = await prepare(args.prompt, args.actor, args.input, args.documents, args.attachments?.length ?? 0);
  const started = Date.now();
  const maxIterations = args.maxIterations ?? 8;
  const requireGrounding = args.requireGrounding ?? true;
  const toolsByName = new Map(args.tools.map((t) => [t.name, t]));
  const toolSpecs = args.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: toStrictJsonSchema(t.input) }));

  const messages: ChatMessage[] = [{ role: "user", content: userContent(p.firstMessage, args.attachments) }];
  const evidence: unknown[] = [];
  const toolCalls: { name: string; ok: boolean; ms: number; error?: string; resultChars?: number }[] = [];
  let usage = ZERO;
  let model: string | null = null;
  let status: AiStatus = "TRUNCATED";
  let finalText = "";
  let ungrounded: string[] = [];
  let correctedOnce = false;
  let stopReason: string | null = null;

  try {
    for (let i = 0; i < maxIterations; i++) {
      const res = await getAiProvider().complete({
        model: p.prompt.model ?? variables.services.ai.defaultModel,
        system: p.system,
        messages,
        maxTokens: p.prompt.maxTokens,
        effort: p.prompt.effort,
        tools: toolSpecs,
      });
      usage = addUsage(usage, res.usage);
      model = res.model;
      stopReason = res.stopReason;

      if (res.stopReason === "refusal") {
        status = "REFUSED";
        stopReason = `refusal:${res.refusalCategory ?? "unspecified"}`;
        break;
      }
      if (res.stopReason === "max_tokens") {
        status = "TRUNCATED";
        break;
      }

      messages.push({ role: "assistant", content: res.content, raw: res.rawAssistantContent });
      const uses = res.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use");

      if (uses.length === 0) {
        finalText = textOf(res.content);
        const g = requireGrounding ? checkGrounding(finalText, evidence, args.input) : { grounded: true, ungrounded: [] };
        if (g.grounded) {
          status = "OK";
          ungrounded = [];
          break;
        }
        ungrounded = g.ungrounded;
        if (correctedOnce) {
          status = "UNGROUNDED";
          break;
        }
        correctedOnce = true;
        messages.push({
          role: "user",
          content: `Your answer includes figures that no tool returned: ${g.ungrounded.join(", ")}. Use only figures from tool results (call a tool if you need more data), or say you couldn't confirm them. Answer again.`,
        });
        continue;
      }

      // Run every requested tool; return all results in one user message.
      const results: ContentBlock[] = [];
      for (const use of uses) {
        const t0 = Date.now();
        const tool = toolsByName.get(use.name);
        if (!tool) {
          toolCalls.push({ name: use.name, ok: false, ms: 0, error: "unknown tool" });
          results.push({ type: "tool_result", toolUseId: use.id, content: `Unknown tool "${use.name}"`, isError: true });
          continue;
        }
        const parsed = tool.input.safeParse(use.input);
        if (!parsed.success) {
          toolCalls.push({ name: use.name, ok: false, ms: 0, error: "invalid input" });
          results.push({ type: "tool_result", toolUseId: use.id, content: `Invalid input: ${parsed.error.issues[0]?.message ?? "invalid"}`, isError: true });
          continue;
        }
        try {
          const out = await tool.run(parsed.data, { actor: args.actor });
          evidence.push(out);
          const counts: Record<string, number> = {};
          let serialized = JSON.stringify(redactDeep(out, counts));
          for (const [k, n] of Object.entries(counts)) p.redactions[k] = (p.redactions[k] ?? 0) + n;
          if (serialized.length > MAX_TOOL_RESULT_CHARS) {
            serialized = `${serialized.slice(0, MAX_TOOL_RESULT_CHARS)}… [truncated: narrow the query for full results]`;
          }
          toolCalls.push({ name: use.name, ok: true, ms: Date.now() - t0, resultChars: serialized.length });
          results.push({ type: "tool_result", toolUseId: use.id, content: serialized });
        } catch (err) {
          const message = err instanceof ApiError ? err.message : "The tool failed";
          toolCalls.push({ name: use.name, ok: false, ms: Date.now() - t0, error: message });
          results.push({ type: "tool_result", toolUseId: use.id, content: message, isError: true });
        }
      }
      messages.push({ role: "user", content: results });
    }
  } catch (err) {
    const mapped = mapProviderError(err);
    await logInteraction({
      feature: p.prompt.feature,
      promptId: p.prompt.id,
      promptVersion: p.prompt.version,
      provider: getAiProvider().name,
      model,
      actorId: args.actor.type === "USER" ? args.actor.constituentId : null,
      actorType: args.actor.type,
      status: "ERROR",
      inputHash: p.inputHash,
      redactions: p.redactions,
      toolCalls,
      error: (err as Error).message?.slice(0, 1000),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      latencyMs: Date.now() - started,
    });
    throw mapped;
  }

  let data: T | null = null;
  if (status === "OK" && p.prompt.output) {
    const parsed = parseStructured<T>(p.prompt, finalText);
    data = parsed.data;
    if (!parsed.ok) status = "INVALID_OUTPUT";
  }

  const interactionId = await logInteraction({
    feature: p.prompt.feature,
    promptId: p.prompt.id,
    promptVersion: p.prompt.version,
    provider: getAiProvider().name,
    model,
    actorId: args.actor.type === "USER" ? args.actor.constituentId : null,
    actorType: args.actor.type,
    status,
    stopReason,
    inputHash: p.inputHash,
    redactions: p.redactions,
    injectionSignals: p.injectionSignals.length ? p.injectionSignals : null,
    toolCalls,
    output: data ?? (finalText ? { text: finalText } : null),
    ungrounded: ungrounded.length ? ungrounded : null,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    latencyMs: Date.now() - started,
  });

  return {
    interactionId,
    status,
    text: status === "REFUSED" || status === "TRUNCATED" ? null : finalText,
    data,
    model,
    usage,
    injectionSignals: p.injectionSignals,
    ungrounded,
    piiMap: p.piiMap,
  };
}

// ─── Feedback & reporting ───────────────────────────────────────────────────

export async function recordAiFeedback(
  interactionId: string,
  constituentId: string,
  rating: 1 | -1,
  comment?: string,
): Promise<void> {
  const rows = await dbClient.db
    .update(AiInteractions)
    .set({ feedbackRating: rating, feedbackComment: comment?.slice(0, 2000) ?? null, feedbackAt: new Date() })
    .where(and(eq(AiInteractions.id, interactionId), eq(AiInteractions.actorId, constituentId)))
    .returning({ id: AiInteractions.id });
  if (rows.length === 0) throw new ApiError("AI answer not found", 404);
}

export interface FeatureUsage {
  feature: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  errors: number;
  refusals: number;
  ungrounded: number;
  thumbsDown: number;
  avgLatencyMs: number | null;
}

export async function aiUsageSummary(days = 30): Promise<FeatureUsage[]> {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await dbClient.db
    .select({
      feature: AiInteractions.feature,
      calls: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${AiInteractions.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${AiInteractions.outputTokens}), 0)::int`,
      cacheReadTokens: sql<number>`coalesce(sum(${AiInteractions.cacheReadTokens}), 0)::int`,
      errors: sql<number>`count(*) FILTER (WHERE ${AiInteractions.status} = 'ERROR')::int`,
      refusals: sql<number>`count(*) FILTER (WHERE ${AiInteractions.status} = 'REFUSED')::int`,
      ungrounded: sql<number>`count(*) FILTER (WHERE ${AiInteractions.status} = 'UNGROUNDED')::int`,
      thumbsDown: sql<number>`count(*) FILTER (WHERE ${AiInteractions.feedbackRating} = -1)::int`,
      avgLatencyMs: sql<number | null>`round(avg(${AiInteractions.latencyMs}))::int`,
    })
    .from(AiInteractions)
    .where(gte(AiInteractions.createdAt, since))
    .groupBy(AiInteractions.feature)
    .orderBy(AiInteractions.feature);
  return rows;
}
