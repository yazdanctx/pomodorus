import { defineConfig, type Plugin } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { fileURLToPath, URL } from "node:url";

import { manifestJSON } from "./src/manifest";

// The Go server's default port. Both are off the obvious numbers because this
// machine already has a native Postgres on 5432 and something on 8080.
const API = "http://localhost:8081";

const MANIFEST = "/manifest.webmanifest";

const WORKER = "/sw.js";

const BOOT = "/boot.js";

/** Bundles one entry into a classic script, with build-time constants defined. */
async function classicScript(entry: string, define: Record<string, string> = {}) {
  const built = await build({
    entryPoints: [entry],
    bundle: true,
    // A classic script, so neither the worker nor the guard needs
    // `type: "module"` and every browser can run them.
    format: "iife",
    target: "es2022",
    minify: true,
    write: false,
    define,
  });
  return built.outputFiles[0]?.text ?? "";
}

/**
 * Serves `/boot.js` and loads it ahead of the app — see src/boot.ts.
 *
 * Its own file rather than an inline script because the content security
 * policy allows none, and its own bundle for the reason the worker is: it has
 * to run before, and without, the app it guards.
 */
function bootGuard(): Plugin {
  const bundle = () => classicScript("src/boot-entry.ts");
  return {
    name: "pomodorus:boot-guard",
    transformIndexHtml() {
      // First in <head>, and blocking, so it is listening before the app's
      // script can fail. It is a couple of kilobytes and kept by the worker.
      return [{ tag: "script", attrs: { src: BOOT }, injectTo: "head-prepend" }];
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== BOOT) return next();
        bundle().then(
          (source) => {
            res.setHeader("Content-Type", "text/javascript");
            res.setHeader("Cache-Control", "no-cache");
            res.end(source);
          },
          (error: unknown) => next(error),
        );
      });
    },
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: BOOT.slice(1), source: await bundle() });
    },
  };
}

/**
 * Serves the manifest in dev and writes it into the build.
 *
 * It is generated rather than kept in `public/` because it is made of copy —
 * the app's name and description — and copy lives in copy.json. A static file
 * would be a second place for those two strings to drift.
 */
function webManifest(): Plugin {
  return {
    name: "pomodorus:web-manifest",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== MANIFEST) return next();
        res.setHeader("Content-Type", "application/manifest+json");
        res.end(manifestJSON);
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: MANIFEST.slice(1),
        source: manifestJSON,
      });
    },
  };
}

/**
 * Bundles the service worker to `/sw.js`, in dev and in the build.
 *
 * Its own bundle rather than a second Rollup entry, for two reasons. A worker
 * is registered from the root so that its scope is the whole origin, which
 * means one file at one unhashed path — not something Vite's asset pipeline
 * wants to produce. And it has to be a classic script: module workers are
 * still not everywhere, and the one thing this worker exists for is reaching
 * the browsers that are hardest to reach.
 *
 * esbuild rather than a hand-written copy in `public/`, because the worker
 * imports copy.json. The words in a notification are the same words the in-tab
 * one uses, and a second copy of them in a static file is a second place for
 * them to drift.
 */
function serviceWorker(): Plugin {
  return {
    name: "pomodorus:service-worker",
    // After every other plugin has emitted, so the bundle it lists is whole.
    enforce: "post",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== WORKER) return next();
        // Rebuilt per request rather than watched: it is one small file, and
        // a worker that is stale in dev is an afternoon nobody gets back.
        // With no shell compiled in, it caches nothing in dev.
        classicScript("src/sw.ts").then(
          (source) => {
            res.setHeader("Content-Type", "text/javascript");
            res.setHeader("Cache-Control", "no-cache");
            res.end(source);
          },
          (error: unknown) => next(error),
        );
      });
    },
    async generateBundle(_, bundle) {
      // What is fetched ahead, at install: what it takes for the app to run
      // at all — its scripts and styles, the guard and the manifest. Fonts
      // and pictures are kept the first time they are shown instead: they
      // are most of the weight, and a download of everything on a metered,
      // filtered line is a cost somebody pays for a banner they may never
      // see. Fingerprinted names change with their content, so the list is
      // its own version, along with the bytes of the two fixed files in it.
      const shell = [
        ...Object.keys(bundle)
          .filter((name) => /^assets\/.*\.(js|css)$/.test(name))
          .map((name) => "/" + name),
        BOOT,
        MANIFEST,
      ].sort();

      const version = createHash("sha256");
      for (const path of shell) {
        version.update(path);
        const file = bundle[path.slice(1)];
        if (file?.type === "asset") version.update(file.source);
      }

      this.emitFile({
        type: "asset",
        fileName: WORKER.slice(1),
        source: await classicScript("src/sw.ts", {
          __SHELL__: JSON.stringify(shell),
          __SHELL_VERSION__: JSON.stringify(version.digest("hex").slice(0, 16)),
        }),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), webManifest(), bootGuard(), serviceWorker()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    // 5173 is taken on this machine.
    port: 5174,
    strictPort: true,
    // Proxying rather than pointing the client at another origin: the session
    // is an httpOnly cookie, and keeping the browser on one origin in dev
    // means cookies and the WebSocket upgrade behave exactly as they will in
    // production, where the Go binary serves the client itself.
    proxy: {
      "/api": { target: API, changeOrigin: true },
      "/ws": { target: API, ws: true, changeOrigin: true },
    },
  },
  test: {
    // Component tests render a route and read what is on screen; the seam is
    // at `fetch` and the WebSocket, never at a component's internals.
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    restoreMocks: true,
  },
  build: {
    // Straight into the Go binary's embed directory, so `make build` produces
    // one deployable artifact with no copy step to forget.
    outDir: "../server/internal/web/dist",
    emptyOutDir: true,
  },
});
