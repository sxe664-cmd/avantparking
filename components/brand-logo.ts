import avantStayLogo from "@/components/guest/avantstay-logo.png";

export type Brand = { slug: string; name: string; hasLogo: boolean };

/** The logo to show and the label that describes it: a property without its own logo shows AvantStay's. */
export function brandLogo(brand?: Brand) {
  return brand?.hasLogo ? { src: `/${brand.slug}/logo`, alt: brand.name } : { src: avantStayLogo, alt: "AvantStay" };
}
