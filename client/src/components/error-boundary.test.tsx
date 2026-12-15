import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  CrashScreen,
  ErrorBoundary,
  RELOAD_COOLDOWN_MS,
  RouteBoundary,
} from "@/components/error-boundary";
import { copy } from "@/lib/copy";
import { retryImport } from "@/lib/retry-import";

/** A screen that throws for as long as `broken.now` says so. */
const broken = { now: true, error: new Error("render fault") as Error };
function Fragile() {
  if (broken.now) throw broken.error;
  return <p>the screen</p>;
}

function boundary(reload = vi.fn()) {
  render(
    <>
      <p>the nav bar</p>
      <ErrorBoundary reload={reload} fallback={(retry) => <CrashScreen retry={retry} />}>
        <Fragile />
      </ErrorBoundary>
    </>,
  );
  return reload;
}

beforeEach(() => {
  sessionStorage.clear();
  broken.now = true;
  broken.error = new Error("render fault");
  // React reports every caught error to the console; the error is the point.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("a screen that breaks", () => {
  it("shows the retry screen in its place, and leaves the rest of the app standing", () => {
    boundary();

    expect(screen.getByRole("alert").textContent).toContain(copy.offline.crashTitle);
    expect(screen.queryByText("the nav bar")).not.toBeNull();
  });

  it("comes back on the button", async () => {
    boundary();
    broken.now = false;

    await userEvent.click(screen.getByRole("button", { name: copy.offline.crashRetry }));

    expect(screen.queryByText("the screen")).not.toBeNull();
  });

  it("comes back by itself when the connection does", () => {
    boundary();
    broken.now = false;

    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    expect(screen.queryByText("the screen")).not.toBeNull();
  });

  it("does not reload the page for an ordinary fault", () => {
    const reload = boundary();

    expect(reload).not.toHaveBeenCalled();
  });
});

describe("a piece of the app that never arrived", () => {
  it("reloads the page, once", () => {
    broken.error = new TypeError("Failed to fetch dynamically imported module: /assets/x.js");

    const reload = boundary();

    expect(reload).toHaveBeenCalledOnce();
  });

  it("does not reload again straight after, so a chunk that is truly gone cannot loop", () => {
    broken.error = new TypeError("Importing a module script failed.");
    boundary();

    const again = boundary();

    expect(again).not.toHaveBeenCalled();
  });

  it("reloads again once the cooldown has passed", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      broken.error = new TypeError("Importing a module script failed.");
      boundary();
      vi.setSystemTime(Date.now() + RELOAD_COOLDOWN_MS + 1);

      const again = boundary();

      expect(again).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the route boundary", () => {
  it("starts over when somebody navigates away from the broken screen", async () => {
    function Shell() {
      const [, rerender] = useState(0);
      return (
        <>
          <Link to="/fine" onClick={() => rerender((n) => n + 1)}>
            go
          </Link>
          <RouteBoundary>
            <Routes>
              <Route path="/broken" element={<Fragile />} />
              <Route path="/fine" element={<p>another screen</p>} />
            </Routes>
          </RouteBoundary>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={["/broken"]}>
        <Shell />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("alert")).not.toBeNull();

    await userEvent.click(screen.getByText("go"));

    expect(screen.queryByText("another screen")).not.toBeNull();
  });
});

describe("loading a piece of the app", () => {
  it("tries again before giving up", async () => {
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce("chunk");

    await expect(retryImport(load, { waitMs: 1 })).resolves.toBe("chunk");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last attempt, with the real error", async () => {
    const failure = new TypeError("Failed to fetch");
    const load = vi.fn(async () => {
      throw failure;
    });

    await expect(retryImport(load, { attempts: 3, waitMs: 1 })).rejects.toBe(failure);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
