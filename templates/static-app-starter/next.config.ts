import type { NextConfig } from "next";

/** Forces the static starter to prerender every route into deployable files. */
const nextConfig: NextConfig = {
  output: "export",
};

export default nextConfig;
