import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep server-only modules (pg, Asana client) out of client bundles.
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
};

export default nextConfig;
