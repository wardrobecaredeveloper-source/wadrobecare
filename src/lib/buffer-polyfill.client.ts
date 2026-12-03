/**
 * Client-side Buffer polyfill.
 *
 * The `jose` JWT library (used by `next-auth`) references `Buffer` as a
 * global at module-evaluation time. Browsers don't have `Buffer`. The
 * `vite-plugin-node-polyfills` includes the polyfill module in the
 * bundle but, with the vinext/Cloudflare build, does not inject the
 * `globalThis.Buffer = ...` assignment before other modules evaluate.
 *
 * This file manually sets `globalThis.Buffer` from the bundled polyfill.
 * It MUST be imported before any module that uses Buffer (i.e. before
 * `next-auth/react`'s SessionProvider).
 */
import { Buffer } from 'buffer'

if (typeof globalThis !== 'undefined') {
  // Don't overwrite if already defined (e.g. on Workers with nodejs_compat).
  if (!(globalThis as any).Buffer) {
    ;(globalThis as any).Buffer = Buffer
  }
}

export { Buffer }
