import { beforeEach, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
const state = vi.hoisted(() => ({ account: null as {chargesEnabled:boolean} | null }));
vi.mock("@/lib/server/stripe-account", () => ({getStripeAccount: async () => state.account}));
vi.mock("@/lib/server/property-scope", () => ({withPropertySlug: (_slug:string, fn:()=>unknown) => fn(), propertyBrand: async()=>({slug:"hotel",name:"Hotel",hasLogo:false})}));
vi.mock("@/lib/server/settings", () => ({getSettings: async()=>({lotDirections:"",propertyName:"Hotel",capacity:20,hourlyRateCents:300,nightlyRateCents:2500,hourlyEnabled:true,overnightEnabled:true,hourlyDurations:[1],overnightDurations:[1],checkoutTime:"11:00",timezone:"UTC",reminderMinutes:30,notifyExpiring:true,notifyExpired:true})}));
vi.mock("@/components/guest/parking-form", () => ({ParkingForm:({prefill}: {prefill?: {plate:string;email:string}})=> <form><input name="plate" defaultValue={prefill?.plate} /><input name="email" defaultValue={prefill?.email} /></form>}));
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

test("guest page no longer shows a pay window above the form", async () => {
  state.account={chargesEnabled:true};
  const page=renderToStaticMarkup(await RegistrationPage({params:Promise.resolve({property:"hotel"})}));
  expect(page).not.toContain("Pay within");
});

test("printed sign shows the code, rates and steps, without a title, the web address or a pay window", async () => {
  const {ParkingSign}=await import("@/components/staff/parking-sign");
  const {getSettings}=await import("@/lib/server/settings");
  const sign=renderToStaticMarkup(<ParkingSign brand={{slug:"hotel",name:"Hotel",hasLogo:false}} qr={{png:"data:image/png;base64,AA",url:"https://parking.example/hotel"}} settings={await getSettings()} />);
  const text=sign.replace(/<[^>]+>/g," ");
  expect(text).not.toContain("parking.example");
  expect(text).not.toContain("Pay within");
  expect(text).toContain("Scan the code");
  expect(text).not.toContain("Pay for parking");
});

 test.each([
 [{plate:"ab-123",email:"guest+parking@example.test"},"AB123","guest+parking@example.test"],
 [{plate:"<script>",email:"bad"},"",""],
 [{plate:["AB123","CD456"],email:["a@example.test"]},"",""],
 [{plate:"AB123",email:"bad"},"AB123",""],
 ])("booking prefills only valid query values %j", async (query,plate,email)=>{
 state.account={chargesEnabled:true};
 const html=renderToStaticMarkup(await RegistrationPage({params:Promise.resolve({property:"hotel"}),searchParams:Promise.resolve(query)}));
 expect(html).toContain(`name="plate" value="${plate}"`);
 expect(html).toContain(`name="email" value="${email}"`);
 });
