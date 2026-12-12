/**
 * /api/v1/studio publishing: posts, review, scheduling, takedown, social accounts.
 *
 *   GET    /posts?from&to                  every post you may see            { rows, names }
 *   GET    /posts/:id                      one post with its consent check and media   { post, names }
 *   POST   /posts                          { title, subject{kind,id}, channels[{platform,caption,altText}], sensitive[], campaign }
 *   PATCH  /posts/:id                      { title, channels, sensitive, campaign, partnerRequired }  (edits after review start a new round)
 *   DELETE /posts/:id
 *   POST   /posts/:id/submit               { proposedAt }       author; consent gate runs
 *   POST   /posts/:id/review               { decision: approve | changes | decline, note }   reviewers, never the author; sensitive posts need two
 *   POST   /posts/:id/comments             { text, anchor{x,y}|null }
 *   POST   /posts/:id/comments/:commentId/resolve   { resolved }
 *   POST   /posts/:id/partner-approvals    { partner, email }   -> { token }
 *   POST   /posts/:id/schedule             { when }             consent gate + approval hash + accounts + partners
 *   POST   /posts/:id/publish                                    now; manual channels become ready-to-post packages
 *   POST   /posts/:id/channels/:platform/posted    { url }      a person posted a manual channel
 *   POST   /posts/:id/channels/:platform/removed                a person removed a manual takedown
 *   POST   /takedowns                      { ids, reason }      comms lead or safeguarding lead, authenticator step-up
 *   GET|POST /accounts   PATCH|DELETE /accounts/:id   POST /accounts/:id/connect|disconnect
 *   GET    /insights?days                  published counts and the numbers people entered (nothing else)
 *   GET|POST /posts/:id/channels/:platform/stats   DELETE .../stats/:date   record results by hand (studio.posts.publish)
 */
import { Router } from "express";
import { registerPublishing } from "../../../services/publishing";
import posts from "./posts";
import accounts from "./accounts";
import insights from "./insights";

registerPublishing();

const router = Router();
router.use(posts, accounts, insights);

export default router;
