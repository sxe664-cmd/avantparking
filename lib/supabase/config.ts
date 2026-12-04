export const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
export const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

export const authConfigurationMessage =
  "Staff sign-in is unavailable. Configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY.";
