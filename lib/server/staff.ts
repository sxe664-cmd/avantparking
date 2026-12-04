import "server-only";
import type { Dashboard, PaymentRecord, Permit, PermitDetail, PermitListFilters, PermitListItem, Refund, StaffCreateInput, StaffExtendInput, VehicleUpdateInput } from "../types";

export async function getDashboard(): Promise<Dashboard> { throw new Error("not implemented"); }
export async function listPermits(filters: PermitListFilters = {}): Promise<PermitListItem[]> { throw new Error("not implemented"); }
export async function getPermitDetail(id: string): Promise<PermitDetail | null> { throw new Error("not implemented"); }
export async function createStaffPermit(input: StaffCreateInput, staffId: string): Promise<Permit> { throw new Error("not implemented"); }
export async function updateVehicle(id: string, input: VehicleUpdateInput, staffId: string): Promise<void> { throw new Error("not implemented"); }
export async function staffExtend(id: string, input: StaffExtendInput, staffId: string): Promise<void> { throw new Error("not implemented"); }
export async function cancelPermit(id: string, reason: string, staffId: string): Promise<void> { throw new Error("not implemented"); }
export async function refundOrder(orderId: string, amountCents: number, reason: string, staffId: string): Promise<Refund> { throw new Error("not implemented"); }
export async function listPayments(): Promise<PaymentRecord[]> { throw new Error("not implemented"); }
