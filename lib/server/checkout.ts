import "server-only";
import type { GuestPermit, ParkingMode, RegistrationInput, SettlementOutcome } from "../types";

export async function startCheckout(registrationInput: RegistrationInput): Promise<{ url: string }> { throw new Error("not implemented"); }
export async function startExtension(token: string, quantity: number, mode: ParkingMode): Promise<{ url: string }> { throw new Error("not implemented"); }
export async function getPermitByToken(token: string): Promise<GuestPermit | null> { throw new Error("not implemented"); }
export async function settleCheckoutSession(sessionId: string): Promise<SettlementOutcome> { throw new Error("not implemented"); }
export async function releaseHold(token: string): Promise<void> { throw new Error("not implemented"); }
export async function resumeCheckout(token: string): Promise<{ url: string }> { throw new Error("not implemented"); }
