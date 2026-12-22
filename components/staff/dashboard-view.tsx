import { setupHasPermits } from "@/app/staff/setup/actions";
import { StaffDashboardContent, type DashboardProps } from "./dashboard-content";

export async function StaffDashboardView(props: DashboardProps) {
  const initialHasPermits = props.initial.permits.length > 0 || (!props.view.paymentsTab && await setupHasPermits());
  return <StaffDashboardContent {...props} initialHasPermits={initialHasPermits} />;
}
