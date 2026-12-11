/** The AI figures on the Studio home page: this month's spend against the cap, and the person's own. */
import { registerDashboardPart } from "../dashboard";
import { aiUsage } from "./admin";

registerDashboardPart("ai", async (v) => {
  const u = await aiUsage(v.constituentId, false);
  return { ai: { spent: u.spent, cap: u.budget.cap, mine: u.mine, perUser: u.budget.perUser } };
});
