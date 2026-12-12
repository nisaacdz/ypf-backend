/**
 * Read-only oversight of Studio, for the UMS super admin (core.oversight_admin).
 *
 * `holdsOversight(subject)` is true for someone who may SEE everything in Studio without holding a
 * Studio role. Reads treat them as a viewer with global scope. Writes never accept it: every action
 * that changes something still asks for its own permission, which oversight does not hold.
 * The one thing oversight never opens is a child's consent form (06-safeguarding §1.5).
 */
import { evaluate, type Subject } from "@/modules/core/public";
import { StudioPermissions } from "../policies";

export const holdsOversight = (subject: Subject): boolean => evaluate(subject, StudioPermissions.OVERSIGHT_READ).allowed;
