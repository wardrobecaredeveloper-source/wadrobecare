import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    // Polyfill Node.js Buffer/process/global for the BROWSER bundle only.
    // The jose JWT library (used by next-auth) references Buffer at module
    // evaluation time, and Buffer doesn't exist natively in browsers.
    // On Cloudflare Workers (SSR/RSC), Buffer already exists via nodejs_compat,
    // so the polyfill is a no-op there.
    nodePolyfills({
      include: ["buffer", "process"],
      globals: {
        Buffer: true,
        global: true,
        process: true,
      },
      protocolImports: true,
    }),
    vinext(),
    cloudflare({
      viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),
  ],
  resolve: {
    conditions: ["workerd", "node", "module"],
  },
  environments: {
    rsc: {
      resolve: {
        conditions: ["workerd", "node", "module"],
      },
    },
    ssr: {
      resolve: {
        conditions: ["workerd", "node", "module"],
      },
    },
  },
  build: {
    rolldownOptions: {
      external: ["cloudflare:workers", "cloudflare:sockets"],
    },
  },
  ssr: {
    external: ["cloudflare:workers", "cloudflare:sockets"],
  },
});
