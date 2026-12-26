import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  output: "standalone",
  experimental: { serverSourceMaps: true },
};

export default nextConfig;
