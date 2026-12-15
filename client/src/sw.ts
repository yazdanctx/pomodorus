/**
 * The service worker. It does two jobs: it keeps the app shell, so the app
 * opens on a connection that cannot fetch it, and it receives push, so the bell
 * reaches you with the app fully closed.
 *
 * The shell is the page and the build's scripts and styles. Which files those
 * are is decided at build time and compiled in as `__SHELL__`, so every deploy
 * is a byte-different worker: the browser installs it, it fetches the new build
 * into a new cache, and the old one is dropped. Fonts and pictures are kept the
 * first time they are shown rather than fetched ahead — they are most of the
 * weight, and the line this is for is metered. In development the list is empty and the worker touches no
 * request at all — a stale dev bundle is an afternoon nobody gets back.
 *
 * What it does not do is serve yesterday's app to somebody who can reach today's
 * — the fault v1's worker had. The page is always asked of the network first;
 * the cached copy answers only when the network fails, or is too slow to be
 * worth waiting for on a filtered line. See ADR 0007.
 *
 * It is bundled separately from the app and served at `/sw.js`, because a
 * worker's scope is the directory it is served from and this one has to see
 * the whole origin. The one thing it shares with the app is copy.json: the
 * words in a notification are the same words the in-tab one uses, and copy has
 * one home. It is imported by name rather than whole so that the bundler drops
 * the rest of the app's copy — the worker needs four strings out of it.
 *
 * Imported relatively rather than through the `@` alias, as the manifest is:
 * this module is bundled outside the app's own module graph, where that alias
 * does not resolve.
 */
import { notifications } from "./copy.json";

// `self` is typed as a plain worker scope by the lib; this is the same object,
// seen as what it actually is.
const sw = self as unknown as ServiceWorkerGlobalScope;

/**
 * One tag for every bell, so the platform replaces rather than stacks.
 *
 * It is deliberately the same string the in-tab notification uses. Whichever
 * of the two fires — and in one narrow case, a tab that is open but hidden,
 * both do — there is exactly one notification on screen.
 */
const TAG = "pomodorus";

/** Where a tap on the notification lands. The timer, and never a confirmation. */
const HOME = "/app";

/** What the server sends. No words: those are here, from copy.json. */
type Bell = {
  /** Which ring this was. Carried for tracing; nothing below reads it. */
  sessionId: string;
  kind: string;
};

/** The files fetched ahead at install, compiled in by the bundler. Absent in dev. */
declare const __SHELL__: string[] | undefined;
declare const __SHELL_VERSION__: string | undefined;

const SHELL: readonly string[] =
  typeof __SHELL__ === "undefined" ? [] : __SHELL__;

const PREFIX = "pomodorus-shell-";
export const CACHE =
  PREFIX + (typeof __SHELL_VERSION__ === "undefined" ? "dev" : __SHELL_VERSION__);

/** The page every route is, stored once. Routes differ only in link-preview tags. */
export const PAGE = "/";

/**
 * How long a page load waits on the network before the cached one answers.
 *
 * Long enough that a working connection always wins and nobody is handed an
 * old build for nothing; short enough that a line that is silently dropping
 * packets does not leave the app blank while it makes up its mind.
 */
export const PAGE_TIMEOUT_MS = 4_000;

// A new worker takes over immediately rather than waiting for every tab to
// close. A tab still running the previous build may ask for a chunk only the
// old cache held; that is a failed import, which the app answers by reloading
// into the new one.
sw.addEventListener("install", (event) => {
  void sw.skipWaiting();
  event.waitUntil(precache());
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(PREFIX) && key !== CACHE)
          .map((key) => caches.delete(key)),
      );
      await sw.clients.claim();
    })(),
  );
});

/**
 * Fills the new cache, one file at a time and forgiving of each.
 *
 * Installing on a line that drops a request now and then must still install:
 * a file that fails here is fetched, and kept, the first time the app asks for
 * it. A fingerprinted file the old cache already holds is taken from there
 * rather than downloaded again, since its name is its content.
 */
async function precache() {
  if (SHELL.length === 0) return;
  const cache = await caches.open(CACHE);
  await Promise.allSettled(
    [PAGE, ...SHELL].map(async (path) => {
      const kept = path.startsWith("/assets/") ? await caches.match(path) : undefined;
      const response = kept ?? (await fetch(path, { cache: "no-cache" }));
      if (response.ok) await cache.put(path, response);
    }),
  );
}

sw.addEventListener("fetch", (event) => {
  if (SHELL.length === 0) return;
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;
  // The API and the socket are live facts, never cached: a stale answer about
  // the timer is worse than no answer. And the worker is its own update check.
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws") return;
  if (url.pathname === "/sw.js") return;

  if (request.mode === "navigate") {
    event.respondWith(page(request));
  } else if (url.pathname.startsWith("/assets/")) {
    event.respondWith(fingerprinted(request));
  } else {
    event.respondWith(fixed(request, event));
  }
});

/** The network's page when it answers in time, the kept one when it does not. */
async function page(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(PAGE);

  const network = fetch(request).then(async (response) => {
    if (response.ok && response.headers.get("Content-Type")?.startsWith("text/html")) {
      await cache.put(PAGE, response.clone());
    }
    return response;
  });

  // Nothing kept yet: the network is all there is, error pages included.
  if (!kept) return network;

  // A server that answers with an error is no better than one that does not
  // answer: the proxy's 502 is a blank page of its own.
  return Promise.race([
    network.then(
      (response) => (response.ok ? response : kept),
      () => kept,
    ),
    new Promise<Response>((resolve) => setTimeout(() => resolve(kept), PAGE_TIMEOUT_MS)),
  ]);
}

/** A file named for its content never changes, so a kept copy is always right. */
async function fingerprinted(request: Request): Promise<Response> {
  const kept = await caches.match(request);
  if (kept) return kept;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(CACHE);
    await cache.put(request, response.clone());
  }
  return response;
}

/** Fonts, icons and the guard: the kept copy now, a fresh one for next time. */
async function fixed(request: Request, event: FetchEvent): Promise<Response> {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(request);
  const fresh = fetch(request).then(async (response) => {
    if (response.ok) await cache.put(request, response.clone());
    return response;
  });
  event.waitUntil(fresh.catch(() => {}));
  return kept ?? fresh;
}

sw.addEventListener("push", (event) => {
  event.waitUntil(announce(read(event.data)));
});

/**
 * Reads the payload, tolerating anything.
 *
 * A push that cannot be parsed still has to end in a notification — a browser
 * that is woken and shown nothing eventually shows its own "this site was
 * updated in the background", and repeats it. So an unreadable payload becomes
 * a pomodoro's bell, which is what the overwhelming majority of them are.
 */
function read(data: PushMessageData | null): Bell | null {
  if (!data) return null;
  try {
    return data.json() as Bell;
  } catch {
    return null;
  }
}

async function announce(bell: Bell | null) {
  // A tab that is on screen is already ringing — the alarm sounds, the title
  // counts up, and the tab posts its own notification. A second one from here
  // would be the same bell twice.
  //
  // Skipping is only allowed because something visible is showing the ring;
  // that is exactly the case the platforms carve out of "a push must be
  // user-visible", and it is why the check is for a *visible* client rather
  // than for any client at all.
  if (await isOnScreen()) return;

  const work = bell === null || bell.kind === "work";
  await sw.registration.showNotification(
    work ? notifications.workDoneTitle : notifications.breakDoneTitle,
    {
      body: work ? notifications.workDoneBody : notifications.breakDoneBody,
      tag: TAG,
      // The notification-shaped version of a bell that will not be ignored: it
      // stays until it is dismissed rather than fading after a few seconds.
      requireInteraction: true,
      icon: "/icon-192.png",
      lang: "fa",
      dir: "rtl",
    },
  );
}

async function isOnScreen(): Promise<boolean> {
  const windows = await sw.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  return windows.some((client) => client.visibilityState === "visible");
}

// Tapping brings the app forward. It does not confirm: ending a ring is a
// deliberate tap inside the app, and a notification dismissed by a sleeve in a
// pocket is not that.
sw.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(open());
});

async function open() {
  const windows = await sw.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const existing = windows[0];
  if (existing) {
    await existing.focus();
    return;
  }
  await sw.clients.openWindow(HOME);
}
