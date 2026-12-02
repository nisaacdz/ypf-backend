import "http";
import { AuthenticatedUser } from ".";

declare module "http" {
  interface IncomingMessage {
    User?: AuthenticatedUser;
    Body: any;
    Query: any;
    Params: any;
    File: any;
    Files: any;
    CacheKey: string;
    /** Exact request bytes, kept for webhook signature checks only. */
    rawBody?: Buffer;
  }
}
