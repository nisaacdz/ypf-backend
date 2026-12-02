import { AuthenticatedUser } from "@/shared/types";
import { YPFConstituentDetail } from "../constituents/dtos";

export type AuthData = YPFConstituentDetail & {
  auth: AuthenticatedUser;
  /**
   * Sign-in security state. When `mfaEnrolled` is true, call
   * POST /api/v1/core/mfa/verify before using Finance/HR/admin features.
   */
  security?: { mfaEnrolled: boolean; aal: 1 | 2 };
};
