import { beforeEach, describe, expect, it, vi } from "vitest";

import copy from "./copy.json";

type Listener = (event: unknown) => void;

type Window = { visibilityState: string; focus: () => Promise<void> };

/**
 * Stands up the worker's globals and loads it, which is the only way to reach
 * the handlers: a service worker's whole interface is what it registered on
 * `self`, so a test drives it by firing the events a browser would.
 */
async function worker(windows: Window[] = []) {
  const listeners = new Map<string, Listener>();
  const showNotification = vi.fn(async () => {});
  const openWindow = vi.fn(async () => null);
  const claim = vi.fn(async () => {});
  const skipWaiting = vi.fn(async () => {});

  vi.stubGlobal("self", {
    addEventListener: (type: string, listener: Listener) =>
      listeners.set(type, listener),
    skipWaiting,
    registration: { showNotification },
    clients: {
      matchAll: vi.fn(async () => windows),
      openWindow,
      claim,
    },
  });

  vi.resetModules();
  await import("./sw");

  /** Fires an event at the worker and waits for whatever it took on. */
  const fire = async (type: string, event: Record<string, unknown> = {}) => {
    const waited: Promise<unknown>[] = [];
    listeners.get(type)?.({
      ...event,
      waitUntil: (promise: Promise<unknown>) => waited.push(promise),
    });
    await Promise.all(waited);
  };

  /** A push carrying a payload the server would have sent. */
  const push = (bell: unknown) =>
    fire("push", {
      data: bell === undefined ? null : { json: () => bell },
    });

  return { fire, push, showNotification, openWindow, claim, skipWaiting };
}

const bell = (kind: string) => ({
  sessionId: "6f1e0f0e-0000-4000-8000-000000000000",
  kind,
  endsAt: 1_773_566_700_000,
});

const hidden: Window = { visibilityState: "hidden", focus: vi.fn(async () => {}) };
const visible: Window = {
  visibilityState: "visible",
  focus: vi.fn(async () => {}),
};

beforeEach(() => vi.unstubAllGlobals());

describe("a push at the bell", () => {
  it("announces a pomodoro with no tab on screen", async () => {
    const { push, showNotification } = await worker([hidden]);

    await push(bell("work"));

    expect(showNotification).toHaveBeenCalledOnce();
    const [title, options] = showNotification.mock.calls[0] as unknown as [
      string,
      NotificationOptions,
    ];
    expect(title).toBe(copy.notifications.workDoneTitle);
    expect(options.body).toBe(copy.notifications.workDoneBody);
    // It stays until it is dismissed rather than fading after a few seconds:
    // the whole point of it is not being missed.
    expect(options.requireInteraction).toBe(true);
    expect(options.dir).toBe("rtl");
  });

  it("says a break ended when a break ended", async () => {
    const { push, showNotification } = await worker([hidden]);

    await push(bell("shortBreak"));

    const [title] = showNotification.mock.calls[0] as unknown as [string];
    expect(title).toBe(copy.notifications.breakDoneTitle);
  });

  it("stands down when a tab is on screen", async () => {
    const { push, showNotification } = await worker([hidden, visible]);

    await push(bell("work"));

    // That tab is already ringing — the alarm sounds, the title counts up, and
    // it posts its own notification. A second one here is the same bell twice.
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("announces something even when the payload is unreadable", async () => {
    const { fire, showNotification } = await worker([hidden]);

    await fire("push", {
      data: {
        json: () => {
          throw new Error("not JSON");
        },
      },
    });

    // A browser that is woken and shown nothing eventually posts its own "this
    // site was updated in the background", and keeps doing it.
    expect(showNotification).toHaveBeenCalledOnce();
    const [title] = showNotification.mock.calls[0] as unknown as [string];
    expect(title).toBe(copy.notifications.workDoneTitle);
  });

  it("uses one tag, so bells replace rather than stack", async () => {
    const { push, showNotification } = await worker([hidden]);

    await push(bell("work"));
    await push(bell("shortBreak"));

    const tags = showNotification.mock.calls.map(
      (call) => (call as unknown as [string, NotificationOptions])[1].tag,
    );
    expect(tags).toEqual(["pomodorus", "pomodorus"]);
  });
});

describe("tapping the notification", () => {
  it("brings an open window forward rather than opening a second one", async () => {
    const existing = { visibilityState: "hidden", focus: vi.fn(async () => {}) };
    const { fire, openWindow } = await worker([existing]);
    const close = vi.fn();

    await fire("notificationclick", { notification: { close } });

    expect(close).toHaveBeenCalledOnce();
    expect(existing.focus).toHaveBeenCalledOnce();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("opens the timer when nothing is open", async () => {
    const { fire, openWindow } = await worker([]);

    await fire("notificationclick", { notification: { close: vi.fn() } });

    // The timer, and never a confirmation: ending a ring is a deliberate tap
    // inside the app, and a notification dismissed by a sleeve is not that.
    expect(openWindow).toHaveBeenCalledWith("/app");
  });
});

/** The worker's view of a cache: a request, or a path, to a stored response. */
class FakeCache {
  readonly entries = new Map<string, Response>();
  match = async (request: RequestInfo) => this.entries.get(key(request))?.clone();
  put = async (request: RequestInfo, response: Response) => {
    // A put reads the body, as a real one does; a response handed over
    // already read would be a bug the real Cache API refuses.
    const body = await response.arrayBuffer();
    this.entries.set(key(request), new Response(body, response));
  };
}

const ORIGIN = "https://pomodorus.test";

function key(request: RequestInfo): string {
  const url = new URL(typeof request === "string" ? request : request.url, ORIGIN);
  return url.pathname;
}

function html(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

/**
 * The worker as a deploy builds it: a list of files compiled in, a network
 * that answers however the test says, and the caches a previous build left.
 */
async function deployed(
  network: (path: string) => Promise<Response>,
  previous: Record<string, FakeCache> = {},
  { built = true } = {},
) {
  vi.unstubAllGlobals();
  const stores = new Map<string, FakeCache>(Object.entries(previous));
  const fetch = vi.fn(async (request: RequestInfo) => network(key(request)));
  if (built) {
    vi.stubGlobal("__SHELL__", ["/assets/index-new.js", "/fonts/peyda.woff2"]);
    vi.stubGlobal("__SHELL_VERSION__", "v2");
  }
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("caches", {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new FakeCache());
      return stores.get(name);
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (request: RequestInfo) => {
      for (const store of stores.values()) {
        const hit = await store.match(request);
        if (hit) return hit;
      }
      return undefined;
    },
  });

  const listeners = new Map<string, Listener>();
  vi.stubGlobal("self", {
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: vi.fn(async () => {}),
    location: { origin: ORIGIN },
    registration: { showNotification: vi.fn() },
    clients: { claim: vi.fn(async () => {}), matchAll: vi.fn(async () => []) },
  });
  vi.resetModules();
  const sw = await import("./sw");

  const fire = async (type: string) => {
    const waited: Promise<unknown>[] = [];
    listeners.get(type)?.({ waitUntil: (p: Promise<unknown>) => waited.push(p) });
    await Promise.all(waited);
  };

  /** A request as the page makes it; undefined when the worker lets it pass. */
  const request = (path: string, mode: RequestMode = "no-cors") => {
    let answer: Promise<Response> | undefined;
    listeners.get("fetch")?.({
      request: { url: ORIGIN + path, method: "GET", mode },
      respondWith: (response: Promise<Response>) => (answer = response),
      waitUntil: () => {},
    });
    return answer;
  };

  const cache = () => stores.get(sw.CACHE);

  return { fire, request, fetch, stores, cache, sw };
}

const working = async (path: string) =>
  path === "/" || !path.includes(".") ? html(`<page ${path}>`) : new Response(`file ${path}`);

describe("the app shell", () => {
  it("is kept at install: the page and every file of the build", async () => {
    const { fire, cache } = await deployed(working);

    await fire("install");

    expect([...cache()!.entries.keys()].sort()).toEqual(
      ["/", "/assets/index-new.js", "/fonts/peyda.woff2"].sort(),
    );
  });

  it("still installs on a line that drops some of the files", async () => {
    const { fire, cache } = await deployed(async (path) => {
      if (path === "/fonts/peyda.woff2") throw new TypeError("connection reset");
      return working(path);
    });

    await fire("install");

    expect(cache()!.entries.has("/assets/index-new.js")).toBe(true);
    expect(cache()!.entries.has("/fonts/peyda.woff2")).toBe(false);
  });

  it("takes a fingerprinted file the last build already kept rather than downloading it", async () => {
    const old = new FakeCache();
    await old.put("/assets/index-new.js", new Response("kept"));
    const { fire, fetch } = await deployed(working, { "pomodorus-shell-v1": old });

    await fire("install");

    expect(fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("/assets/"),
      expect.anything(),
    );
  });

  it("drops the previous build's cache on taking over, and nothing else", async () => {
    const { fire, stores } = await deployed(working, {
      "pomodorus-shell-v1": new FakeCache(),
      "somebody-else": new FakeCache(),
    });

    await fire("install");
    await fire("activate");

    expect([...stores.keys()].sort()).toEqual(["pomodorus-shell-v2", "somebody-else"]);
  });
});

describe("opening a page", () => {
  it("is the network's page whenever the network answers", async () => {
    const { fire, request } = await deployed(working);
    await fire("install");

    const response = await request("/app", "navigate");

    expect(await response!.text()).toBe("<page /app>");
  });

  it("is the kept page when the network is cut off, never a blank screen", async () => {
    let online = true;
    const { fire, request } = await deployed(async (path) => {
      if (!online) throw new TypeError("connection reset");
      return working(path);
    });
    await fire("install");
    online = false;

    const response = await request("/app", "navigate");

    expect(await response!.text()).toBe("<page />");
  });

  it("is the kept page when the server answers with an error page of its own", async () => {
    let up = true;
    const { fire, request } = await deployed(async (path) =>
      up ? working(path) : html("bad gateway", 502),
    );
    await fire("install");
    up = false;

    const response = await request("/app", "navigate");

    expect(response!.status).toBe(200);
  });

  it("is the kept page when the network hangs past the timeout", async () => {
    let hang = false;
    const { fire, request, sw } = await deployed((path) =>
      hang ? new Promise<Response>(() => {}) : working(path),
    );
    await fire("install");
    hang = true;
    vi.useFakeTimers();
    try {
      const answer = request("/app", "navigate")!;
      await vi.advanceTimersByTimeAsync(sw.PAGE_TIMEOUT_MS);
      expect(await (await answer).text()).toBe("<page />");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the newest page the network gave, for next time", async () => {
    let build = "one";
    const { fire, request, cache } = await deployed(async (path) =>
      path.includes(".") ? working(path) : html(`<page ${build}>`),
    );
    await fire("install");
    build = "two";

    await request("/app", "navigate");

    expect(await (await cache()!.match("/"))!.text()).toBe("<page two>");
  });
});

describe("the build's files", () => {
  it("are answered from the cache with no network at all", async () => {
    let online = true;
    const { fire, request } = await deployed(async (path) => {
      if (!online) throw new TypeError("offline");
      return working(path);
    });
    await fire("install");
    online = false;

    const response = await request("/assets/index-new.js");

    expect(await response!.text()).toBe("file /assets/index-new.js");
  });

  it("are kept the first time they are fetched, when install missed them", async () => {
    const { request, cache } = await deployed(working);

    await (await request("/assets/profile-abc.js"))!.text();

    expect(cache()!.entries.has("/assets/profile-abc.js")).toBe(true);
  });

  it("include fonts and pictures once they have been shown, though install skips them", async () => {
    let online = true;
    const { fire, request } = await deployed(async (path) => {
      if (!online) throw new TypeError("offline");
      return working(path);
    });
    await fire("install");
    await (await request("/fonts/other.woff2"))!.text();
    online = false;

    const response = await request("/fonts/other.woff2");

    expect(await response!.text()).toBe("file /fonts/other.woff2");
  });

  it("never include the API, which is live", async () => {
    const { fire, request } = await deployed(working);
    await fire("install");

    expect(request("/api/session")).toBeUndefined();
    expect(request("/api/me", "navigate")).toBeUndefined();
  });
});

describe("in development", () => {
  it("touches no request at all", async () => {
    const { fire, request, fetch } = await deployed(working, {}, { built: false });

    await fire("install");

    expect(request("/app", "navigate")).toBeUndefined();
    expect(request("/assets/index-new.js")).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});
