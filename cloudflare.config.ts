import { bindings, defineConfig, defineWorker } from "cf/config";

export default defineConfig({
  worker: defineWorker({
    name: "wardrobecare",
    entrypoint: "vinext/server/fetch-handler",
    compatibilityDate: "2026-11-24",
    // `nodejs_compat` is required for `pg` to talk to Hyperdrive over
    // Cloudflare's socket API. Without it, the PrismaPg driver adapter
    // throws on first query.
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      // KV namespace for vinext ISR (Incremental Static Regeneration) cache.
      // Used by the kvDataAdapter() in vite.config.ts to persist rendered
      // page data across requests. This is what makes /shop, /, product
      // pages etc. cacheable — the first request renders + caches the HTML,
      // subsequent requests within the revalidate window (60-300s) are served
      // from KV without hitting the Prisma Wasm engine.
      VINEXT_KV_CACHE: bindings.kv({
        id: "9a525ff6aa95403e9b77071753fc2531",
      }),
      // Hyperdrive binding — pools + caches queries to Neon Postgres.
      HYPERDRIVE: bindings.hyperdrive({
        id: process.env.HYPERDRIVE_ID ?? "",
      }),
    },
  }),
});
