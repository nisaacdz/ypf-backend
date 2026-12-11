/** The creative area's public face for other Studio areas. */
export { designVersionHash, designsForRequest } from "./designs";
export { videoVersionHash, videosForRequest } from "./videos";
export { registerAssetFacts, registerAssetScope, registerEditListener, registerLiveUseGuard } from "./hooks";
export type { AssetFacts, EditEvent } from "./hooks";
export { STUDIO_POLICY_PROMPT } from "./policyPrompt";
export { assertNoBlockedAi, BLOCKED_AI_OPERATIONS } from "./blocked";
