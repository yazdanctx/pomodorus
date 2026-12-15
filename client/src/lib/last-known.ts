/**
 * What the server last said about who this is and what their timer is, kept
 * on the device for when the server cannot be asked.
 *
 * On a line that drops requests, the read that says who you are fails as often
 * as any other — and the app used to take that failure as "nobody", sending a
 * signed-in person to the login screen, and take a failed timer read as "no
 * timer", showing a start button to somebody mid-pomodoro. Neither failure said
 * any such thing. So the last answer is kept, and stands in until the next one.
 *
 * This is the read half of the mirror ADR 0007 describes, and only that: it
 * holds answers, never a queue of unsent writes. A tap that needs the server
 * still needs it. The timer survives on its own because a session is absolute
 * instants — a kept one goes on counting down and rings on time with no
 * network at all.
 *
 * Bound to the account: a different person signing in on the device replaces
 * the identity and drops the timer, and signing out drops both.
 */

const ME = "pomodorus:last-me";
const TIMER = "pomodorus:last-timer";

export type KnownMe = { handle: string | null };

export function recallMe(): KnownMe | null {
  const value = read(ME);
  if (value && typeof value === "object" && "handle" in value) {
    const { handle } = value;
    if (handle === null || typeof handle === "string") return { handle };
  }
  return null;
}

export function rememberMe(me: KnownMe) {
  const before = recallMe();
  // Somebody else now, or a name just claimed: a timer kept for the previous
  // answer is not theirs to be shown.
  if (before && before.handle !== me.handle) remove(TIMER);
  write(ME, me);
}

/** The last timer payload, exactly as it arrived, for whoever is remembered. */
export function recallTimer(): unknown {
  return recallMe() ? read(TIMER) : null;
}

export function rememberTimer(payload: unknown) {
  if (recallMe()) write(TIMER, payload);
}

/** Signed out, or the server says this is nobody: nothing of theirs is kept. */
export function forgetAccount() {
  remove(ME);
  remove(TIMER);
}

function read(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode, or a full quota: the app works as it did before, asking
    // the server every time.
  }
}

function remove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // As above.
  }
}
