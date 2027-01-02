import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  output: "standalone",
  // The app migrates its own database, and standalone output only carries files it is told about.
  outputFileTracingIncludes: { "/*": ["./drizzle/**/*"] },
  experimental: { serverSourceMaps: true },
};

export default nextConfig;
