import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  webpack: (config) => {
    // The detection worker imports the WASM-only ORT build; webpack's
    // worker target otherwise resolves the package's "node" export
    // condition (null for ./wasm) and fails to compile.
    config.resolve.alias = {
      ...config.resolve.alias,
      "onnxruntime-web/wasm$": `${process.cwd()}/node_modules/onnxruntime-web/dist/ort.wasm.min.mjs`,
    };
    return config;
  },
  async headers() {
    return [
      {
        // Cross-origin isolation enables multi-threaded WASM inference
        // for the live detection worker.
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
        ],
      },
      {
        source: "/model/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
          { key: "Content-Type", value: "application/octet-stream" },
        ],
      },
      {
        source: "/detector/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
          { key: "Content-Type", value: "application/octet-stream" },
        ],
      },
      {
        source: "/ort/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};

export default nextConfig;
