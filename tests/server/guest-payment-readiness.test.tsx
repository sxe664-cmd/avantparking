import { beforeEach, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
const state = vi.hoisted(() => ({ minutes: 45, account: null as {chargesEnabled:boolean} | null }));
vi.mock("@/lib/server/stripe-account", () => ({getStripeAccount: async () => state.account}));
vi.mock("@/lib/server/property-scope", () => ({withPropertySlug: (_slug:string, fn:()=>unknown) => fn(), propertyBrand: async()=>({slug:"hotel",name:"Hotel",hasLogo:false})}));
vi.mock("@/lib/server/settings", () => ({getSettings: async()=>({payWithinMinutes:state.minutes,propertyName:"Hotel",capacity:20,hourlyRateCents:300,nightlyRateCents:2500,hourlyEnabled:true,overnightEnabled:true,hourlyDurations:[1],overnightDurations:[1],checkoutTime:"11:00",timezone:"UTC",reminderMinutes:30,notifyExpiring:true,notifyExpired:true})}));
vi.mock("@/components/guest/parking-form", () => ({ParkingForm:()=> <form><input name="plate" /></form>}));
vi.mock("@/app/(guest)/[property]/remembered-parking", () => ({RememberedParking:()=>null}));
vi.mock("@/app/(guest)/actions", () => ({registerAction:vi.fn()}));
import RegistrationPage from "@/app/(guest)/[property]/page";
beforeEach(()=>{state.account=null;});
test.each([null,{chargesEnabled:false}])("guest sees unavailable payments before any fields with account %j",async account=>{
  state.account=account;
  const html=renderToStaticMarkup(await RegistrationPage({params:Promise.resolve({property:"hotel"})}));
  expect(html).toContain("This lot is not taking payments yet.");
  expect(html).not.toContain('name="plate"');
});
test("a chargeable lot offers guest registration",async()=>{
  state.account={chargesEnabled:true};
  const html=renderToStaticMarkup(await RegistrationPage({params:Promise.resolve({property:"hotel"})}));
  expect(html).toContain('name="plate"');
  expect(html).not.toContain("This lot is not taking payments yet.");
});

test.each([15,90])("guest page and printed sign show this property's %i minute window", async minutes => {
  state.account={chargesEnabled:true}; state.minutes=minutes;
  const page=renderToStaticMarkup(await RegistrationPage({params:Promise.resolve({property:"hotel"})}));
  expect(page).toContain(`Pay within ${minutes} minutes of parking.`);
  const {ParkingSign}=await import("@/components/staff/parking-sign");
  const {getSettings}=await import("@/lib/server/settings");
  const sign=renderToStaticMarkup(<ParkingSign brand={{slug:"hotel",name:"Hotel",hasLogo:false}} qr={{png:"data:image/png;base64,AA",url:"https://parking.example/hotel"}} settings={await getSettings()} />);
  expect(sign).toContain(`Pay within ${minutes} minutes of parking.`);
});
