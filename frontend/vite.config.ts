import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The frontend imports the off-chain library from source, so the UI and the
// CLI build exactly the same transactions. `dedupe` makes Mesh and the
// ContractsLibrary package resolve from this folder even when imported from
// ../off-chain/src, so the browser bundle holds one copy of each.
const offChain = fileURLToPath(new URL("../off-chain", import.meta.url));

export default defineConfig({
  plugins: [
    react(),
    // Mesh uses Node built-ins (crypto, buffer, stream): polyfill them.
    nodePolyfills({
      include: ["crypto", "buffer", "stream", "events", "util", "process", "vm"],
      globals: { Buffer: true, process: true, global: true },
    }),
  ],
  resolve: {
    alias: { "recur-off-chain": `${offChain}/src/index.ts` },
    dedupe: ["react", "react-dom", "@meshsdk/core", "@contracts-library/meshjs"],
  },
  server: {
    port: 5173,
    fs: { allow: [".", offChain] },
    // Same route as public/vercel.json: the browser calls /koios, we forward.
    proxy: {
      "/koios": {
        target: "https://preprod.koios.rest",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/koios/, ""),
      },
    },
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 6000,
    // Mesh pulls in CommonJS packages with circular requires
    // (@harmoniclabs/cbor: SubCborRef <-> CborString). Keep every require
    // lazy and in order, or a class extends a module that is not loaded yet
    // and the production page is blank.
    commonjsOptions: { strictRequires: true },
  },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
