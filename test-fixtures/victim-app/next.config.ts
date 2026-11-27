import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Deliberately keeps X-Powered-By header enabled and defines zero security headers (Bug 11)
  poweredByHeader: true,
};

export default nextConfig;
