import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

import { ATTEMPTS_KEY, FALLBACK_ID, installBootGuard, type BootOptions } from "./boot";

const TEXT = { title: "title", body: "failed", slow: "slow", retry: "retry" };
const OPTIONS: BootOptions = { slowAfterMs: 10_000, retryBaseMs: 1_000, retryMaxMs: 8_000 };

type Guarded = Window & typeof globalThis & { __pomodorusBooted?: () => void };

/**
 * A fresh page per test, because the guard is installed on a window and stays
 * there: the shared test document would carry one test's listeners into the
 * next.
 */
function page() {
  const { window } = new JSDOM(
    "<!doctype html><html><head></head><body><div id=root></div></body></html>",
    { url: "https://pomodorus.test/app" },
  );
  const win = window as unknown as Guarded;
  const reload = vi.fn();
  installBootGuard(win, TEXT, { ...OPTIONS, reload });

  const fallback = () => win.document.getElementById(FALLBACK_ID);

  /** The app's own script failing to arrive, as the browser reports it. */
  const scriptFails = () => {
    const script = win.document.createElement("script");
    win.document.head.append(script);
    script.dispatchEvent(new win.Event("error"));
  };

  /** A script that arrived cut off, and threw on being run. */
  const scriptThrows = () =>
    win.dispatchEvent(new win.ErrorEvent("error", { message: "Unexpected end of input" }));

  return { win, reload, fallback, scriptFails, scriptThrows };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the boot guard", () => {
  it("puts up the fallback, not a black screen, when the app's script fails to load", () => {
    const { fallback, scriptFails } = page();

    scriptFails();

    expect(fallback()?.textContent).toContain(TEXT.title);
    expect(fallback()?.textContent).toContain(TEXT.body);
    expect(fallback()?.querySelector("button")?.textContent).toBe(TEXT.retry);
  });

  it("puts it up when the script arrived cut off and threw", () => {
    const { fallback, scriptThrows } = page();

    scriptThrows();

    expect(fallback()).not.toBeNull();
  });

  it("retries by itself, backing off with each failure in the tab", () => {
    const first = page();
    first.scriptFails();
    vi.advanceTimersByTime(OPTIONS.retryBaseMs - 1);
    expect(first.reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(first.reload).toHaveBeenCalledOnce();
    expect(first.win.sessionStorage.getItem(ATTEMPTS_KEY)).toBe("1");

    // The reload, as the next page sees it: same tab, one failure behind it.
    const second = page();
    second.win.sessionStorage.setItem(ATTEMPTS_KEY, "1");
    second.scriptFails();
    vi.advanceTimersByTime(OPTIONS.retryBaseMs);
    expect(second.reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(OPTIONS.retryBaseMs);
    expect(second.reload).toHaveBeenCalledOnce();
  });

  it("never waits longer than the ceiling between retries", () => {
    const { win, reload, scriptFails } = page();
    win.sessionStorage.setItem(ATTEMPTS_KEY, "20");

    scriptFails();
    vi.advanceTimersByTime(OPTIONS.retryMaxMs);

    expect(reload).toHaveBeenCalledOnce();
  });

  it("retries the moment the connection comes back", () => {
    const { win, reload, scriptFails } = page();
    scriptFails();

    win.dispatchEvent(new win.Event("online"));

    expect(reload).toHaveBeenCalledOnce();
  });

  it("retries on the button", () => {
    const { reload, fallback, scriptFails } = page();
    scriptFails();

    fallback()?.querySelector("button")?.click();

    expect(reload).toHaveBeenCalledOnce();
  });

  it("only offers a retry when a load is slow, and never reloads on its own", () => {
    const { reload, fallback } = page();

    vi.advanceTimersByTime(OPTIONS.slowAfterMs);
    expect(fallback()?.textContent).toContain(TEXT.slow);

    vi.advanceTimersByTime(OPTIONS.retryMaxMs * 4);
    expect(reload).not.toHaveBeenCalled();
  });

  it("stands down once the app has drawn, and forgets the failures behind it", () => {
    const { win, reload, fallback, scriptFails } = page();
    win.sessionStorage.setItem(ATTEMPTS_KEY, "2");

    vi.advanceTimersByTime(OPTIONS.slowAfterMs);
    win.__pomodorusBooted?.();

    expect(fallback()).toBeNull();
    expect(win.sessionStorage.getItem(ATTEMPTS_KEY)).toBeNull();

    // An error after boot is the app's to handle, not a failed load.
    scriptFails();
    vi.advanceTimersByTime(OPTIONS.retryMaxMs * 4);
    expect(fallback()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it("does nothing at all on a load that simply works", () => {
    const { win, reload, fallback } = page();

    win.__pomodorusBooted?.();
    vi.advanceTimersByTime(OPTIONS.slowAfterMs * 4);

    expect(fallback()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });
});
