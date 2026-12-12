/**
 * The seam between Publishing and a social platform.
 *
 * YPF has no paid platform API and no OAuth credentials yet, so every platform runs on the
 * `manual` adapter: Studio prepares a ready-to-post package and a task, a person posts it, and
 * records the link. A real adapter (Meta, LinkedIn, YouTube, TikTok, X) is added by writing a file
 * in this folder that implements `PlatformAdapter` and calling `registerAdapter(...)` from
 * `adapters/index.ts`. Nothing else in Publishing changes: scheduling, the consent gate, review,
 * takedown and the audit trail are the same for every adapter.
 *
 * Adapters must be idempotent on `publishKey`: the sweeper may call `publish` again after a crash.
 */
import type { ManualPackageJson, PlatformName } from "../../../db/schema";

export interface AdapterAccount {
  id: string;
  platform: PlatformName;
  name: string;
  handle: string;
  /** Only set for "oauth" accounts; decrypted by the caller just before the call. */
  accessToken?: string;
}

export interface PublishInput {
  /** Send to the platform as its idempotency key. */
  publishKey: string;
  caption: string;
  altText: string;
  hashtags: string[];
  scheduledFor: string | null;
  /** The ready-to-post package (words, files and steps). Built by Publishing from the approved post. */
  package: ManualPackageJson;
}

export type PublishOutcome =
  | { kind: "published"; externalId: string; url: string }
  /** The adapter can't post by itself: a person must. The package is what they need. */
  | { kind: "manual"; package: ManualPackageJson };

export type RemoveOutcome =
  | { kind: "deleted" }
  /** The adapter can't delete: a person must. */
  | { kind: "manual"; instructions: string };

export interface PlatformAdapter {
  platform: PlatformName;
  /** "manual" adapters never hold a token. */
  mode: "manual" | "oauth";
  /** True when `remove` can delete by itself. Shown to the team as `canDelete`. */
  canDelete: boolean;
  publish(account: AdapterAccount, input: PublishInput): Promise<PublishOutcome>;
  remove(account: AdapterAccount, channel: { externalPostId: string | null; url: string | null }): Promise<RemoveOutcome>;
}
