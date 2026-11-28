import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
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
    alias: [
      {
        find: /^@prisma\/client$/,
        replacement: resolve(__dirname, "node_modules/.prisma/client/wasm.js"),
      },
    ],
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
