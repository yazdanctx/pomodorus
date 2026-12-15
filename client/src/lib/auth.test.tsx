import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthProvider, RETRY_FIRST_MS, useAuth } from "@/lib/auth";
import { recallMe, recallTimer, rememberMe, rememberTimer } from "@/lib/last-known";

/** Who the provider thinks this is, where a test can read it. */
function Probe() {
  const auth = useAuth();
  if (auth.status === "loading") return <p>loading</p>;
  if (auth.status === "anonymous") return <p>nobody</p>;
  return <p>signed in as {auth.handle ?? "(no handle)"}</p>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** `/api/me` answering however the test says, one answer per request. */
function server(...answers: Array<() => Response>) {
  const fetched = vi.fn(async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    return answer();
  });
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

const me = (handle: string | null) => () => json({ handle, serverNow: 1 });
const nobody = () => json({ error: "unauthorized", serverNow: 1 }, 401);
const unreachable = (): Response => {
  throw new TypeError("connection reset");
};
const badGateway = () => new Response("bad gateway", { status: 502 });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("who this is", () => {
  it("is the server's answer, kept for next time", async () => {
    server(me("yazdan"));

    render(<AuthProvider><Probe /></AuthProvider>);

    await screen.findByText("signed in as yazdan");
    expect(recallMe()).toEqual({ handle: "yazdan" });
  });

  it("is nobody only when the server says so, and then nothing of theirs is kept", async () => {
    rememberMe({ handle: "yazdan" });
    rememberTimer({ session: null });
    server(nobody);

    render(<AuthProvider><Probe /></AuthProvider>);

    await screen.findByText("nobody");
    expect(recallMe()).toBeNull();
    expect(recallTimer()).toBeNull();
  });

  it("is still the last person when the request never arrives — not a trip to the login screen", async () => {
    rememberMe({ handle: "yazdan" });
    server(unreachable);

    render(<AuthProvider><Probe /></AuthProvider>);

    await screen.findByText("signed in as yazdan");
  });

  it("is still the last person when the server is having a bad moment", async () => {
    rememberMe({ handle: "yazdan" });
    server(badGateway);

    render(<AuthProvider><Probe /></AuthProvider>);

    await screen.findByText("signed in as yazdan");
  });

  it("is nobody when the request never arrives and nobody was ever known here", async () => {
    server(unreachable);

    render(<AuthProvider><Probe /></AuthProvider>);

    await screen.findByText("nobody");
  });

  it("keeps asking until a real answer arrives", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    rememberMe({ handle: "yazdan" });
    const fetched = server(unreachable, nobody);
    render(<AuthProvider><Probe /></AuthProvider>);
    await screen.findByText("signed in as yazdan");

    await act(() => vi.advanceTimersByTimeAsync(RETRY_FIRST_MS));

    await screen.findByText("nobody");
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("asks again the moment the connection comes back", async () => {
    const fetched = server(unreachable, me("yazdan"));
    render(<AuthProvider><Probe /></AuthProvider>);
    await screen.findByText("nobody");

    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    await screen.findByText("signed in as yazdan");
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});

describe("the kept timer", () => {
  it("is dropped when somebody else signs in on the device", () => {
    rememberMe({ handle: "yazdan" });
    rememberTimer({ session: null });

    rememberMe({ handle: "anita" });

    expect(recallTimer()).toBeNull();
  });

  it("survives the same person being told who they are again", () => {
    rememberMe({ handle: "yazdan" });
    rememberTimer({ session: null });

    rememberMe({ handle: "yazdan" });

    expect(recallTimer()).toEqual({ session: null });
  });
});
