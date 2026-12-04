import "server-only";
import type { Settings, SettingsInput } from "../types";

export async function getSettings(): Promise<Settings> { throw new Error("not implemented"); }
export async function updateSettings(input: SettingsInput, staffId: string): Promise<Settings> { throw new Error("not implemented"); }
