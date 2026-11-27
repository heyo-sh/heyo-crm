import { cloudflare } from "@cloudflare/vite-plugin";
import type { PluginOption } from "vite";

/**
 * Cloudflare Workers, in development as well as in production.
 *
 * The plugin runs the dev server inside workerd with the bindings from
 * `wrangler.json`, so the local D1, R2 and queue are the same objects the
 * deployed Worker gets — no second code path, no mock. Nothing is external:
 * a Worker has no `node_modules` to require from at runtime.
 */
export const platformPlugins: PluginOption[] = [cloudflare({ viteEnvironment: { name: "ssr" } })];
