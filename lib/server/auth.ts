import "server-only";
import type { Staff } from "../types";

export async function requireStaff(): Promise<Staff> { throw new Error("not implemented"); }
