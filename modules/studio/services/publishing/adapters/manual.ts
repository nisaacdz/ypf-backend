/** The manual adapter: nothing is sent anywhere. It produces what a person needs to post by hand and says how to remove it. */
import type { PlatformName } from "../../../db/schema";
import type { PlatformAdapter } from "./types";

export const PLATFORM_LABEL: Record<PlatformName, string> = {
  instagram: "Instagram",
  facebook: "Facebook",
  linkedin: "LinkedIn",
  x: "X",
  tiktok: "TikTok",
  youtube: "YouTube",
  whatsapp: "WhatsApp",
};

export function manualAdapter(platform: PlatformName): PlatformAdapter {
  const label = PLATFORM_LABEL[platform];
  return {
    platform,
    mode: "manual",
    canDelete: false,
    async publish(account, input) {
      const where = platform === "whatsapp" ? "the WhatsApp broadcast or channel" : `the ${label} account ${account.handle}`;
      return {
        kind: "manual",
        package: {
          ...input.package,
          steps: [
            input.package.design ? `Open the ${input.package.design.kind} in Studio and download it.` : "Download the files below.",
            `Open ${where} and create a new post.`,
            "Paste the caption and hashtags, add the files, and paste the alt text where the app asks for a description.",
            ...(input.scheduledFor ? [`It was planned for ${input.scheduledFor.slice(0, 16).replace("T", " ")} (UTC).`] : []),
            "Post it, copy the link of the live post, and record it in Studio so the log is complete.",
          ],
        },
      };
    },
    async remove(account) {
      const where = platform === "whatsapp" ? "the WhatsApp broadcast or channel" : `${label} (${account.handle})`;
      return { kind: "manual", instructions: `Remove it by hand: open ${where}, delete the post, then mark it as removed in Studio.` };
    },
  };
}
