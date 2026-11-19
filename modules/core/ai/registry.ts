/**
 * Code-defined AI features and versioned prompts.
 *
 * A *feature* is something an admin can switch on or off (e.g.
 * "finance.receipt_extraction"). A *prompt* is a versioned template a
 * feature uses. Bumping the version is how prompt changes are tracked in the
 * interaction log and evals.
 */
import { z } from "zod";
import type { Effort } from "./types";

/**
 * What the prompt may contain. RESTRICTED data (bank numbers, IDs, salaries,
 * medical) is never allowed to reach an AI provider, so it has no level here.
 */
export type AiDataClass = "PUBLIC" | "INTERNAL" | "CONFIDENTIAL";

export interface AiFeatureDef {
  key: string;
  module: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

export interface PromptDef<TOut = unknown> {
  id: string;
  version: number;
  feature: string;
  system: string;
  effort: Effort;
  maxTokens: number;
  /** Override the default model only when a feature has a measured reason to. */
  model?: string;
  dataClass: AiDataClass;
  /** When set, the answer must be JSON matching this schema. */
  output?: z.ZodType<TOut>;
}

const FEATURE_KEY = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const PROMPT_ID = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*$/;

const features = new Map<string, AiFeatureDef>();
const prompts = new Map<string, PromptDef>();

export function defineAiFeature(def: AiFeatureDef): AiFeatureDef {
  if (!FEATURE_KEY.test(def.key) || !def.key.startsWith(`${def.module}.`)) {
    throw new Error(`AI feature "${def.key}" must look like "${def.module}.feature_name"`);
  }
  if (features.has(def.key)) throw new Error(`AI feature "${def.key}" already defined`);
  features.set(def.key, def);
  return def;
}

export function definePrompt<TOut>(def: PromptDef<TOut>): PromptDef<TOut> {
  if (!PROMPT_ID.test(def.id)) throw new Error(`Prompt id "${def.id}" must look like "module.prompt_name"`);
  if (!Number.isInteger(def.version) || def.version < 1) throw new Error("Prompt version must be a positive integer");
  if (!features.has(def.feature)) throw new Error(`Prompt "${def.id}" uses unknown AI feature "${def.feature}"`);
  if (def.maxTokens < 256 || def.maxTokens > 64000) throw new Error("maxTokens must be between 256 and 64000");
  const key = `${def.id}@${def.version}`;
  if (prompts.has(key)) throw new Error(`Prompt ${key} already defined`);
  prompts.set(key, def as PromptDef);
  return def;
}

/** Latest version of a prompt id, or an exact "id@version". */
export function getPrompt(ref: string): PromptDef | undefined {
  if (ref.includes("@")) return prompts.get(ref);
  let latest: PromptDef | undefined;
  for (const p of prompts.values()) if (p.id === ref && (!latest || p.version > latest.version)) latest = p;
  return latest;
}

export function getAiFeature(key: string): AiFeatureDef | undefined {
  return features.get(key);
}
export function listAiFeatures(): AiFeatureDef[] {
  return [...features.values()];
}

/** Test helper. */
export function resetAiRegistry(): void {
  features.clear();
  prompts.clear();
}

/**
 * JSON Schema for structured outputs from a Zod schema. Every object is
 * closed (additionalProperties: false), as strict structured outputs require.
 */
export function toStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-2020-12" }) as Record<string, unknown>;
  const close = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(close);
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj.type === "object") {
      obj.additionalProperties = false;
      if (obj.properties && !obj.required) obj.required = Object.keys(obj.properties as object);
    }
    delete obj.$schema;
    Object.values(obj).forEach(close);
  };
  close(json);
  return json;
}
