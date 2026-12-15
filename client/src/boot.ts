/**
 * The guard that stands between a broken load and a black screen.
 *
 * The page itself is a kilobyte and the app is a script a hundred times that
 * size. On a filtered connection, or a VPN that drops mid-transfer, the first
 * arrives and the second does not — or arrives cut off — and what is left is
 * an empty root on a black body: no error, no button, nothing to do but guess.
 * That is the failure this exists for.
 *
 * It is a classic script of its own, served at `/boot.js` and loaded before the
 * app, because it has to be running before the thing it watches fails, and the
 * content security policy allows no inline script to do it with. It knows
 * nothing about React: the app reports in through `__pomodorusBooted` once it
 * has drawn its first frame, and until then any script that fails to load, or
 * throws on arrival, puts up the fallback and schedules a reload.
 *
 * The fallback is plain DOM with inline styles, because the stylesheet may be
 * one of the things that did not arrive. Its words come from copy.json, bundled
 * in at build time like the service worker's.
 */

export type BootText = {
  title: string;
  /** Something failed: said while a retry is already on its way. */
  body: string;
  /** Nothing failed, it is only taking long: said with a button and no reload. */
  slow: string;
  retry: string;
};

export type BootOptions = {
  /** How long a load may take before it is called slow. */
  slowAfterMs: number;
  /** The first automatic retry's wait; each one after doubles it. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** How a retry happens. The page reloading, except under test. */
  reload?: () => void;
};

export const BOOT_DEFAULTS: BootOptions = {
  slowAfterMs: 12_000,
  retryBaseMs: 3_000,
  retryMaxMs: 30_000,
};

/** Consecutive failed loads in this tab, so retries back off instead of spinning. */
export const ATTEMPTS_KEY = "pomodorus:boot-attempts";

export const FALLBACK_ID = "boot-fallback";

export type Guarded = Window & typeof globalThis & { __pomodorusBooted?: () => void };

export function installBootGuard(
  win: Guarded,
  text: BootText,
  options: BootOptions = BOOT_DEFAULTS,
): void {
  const doc = win.document;
  let booted = false;
  let shown: HTMLElement | null = null;
  let message: HTMLElement | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const attempts = (): number => {
    try {
      return Number(win.sessionStorage.getItem(ATTEMPTS_KEY)) || 0;
    } catch {
      return 0;
    }
  };
  const remember = (n: number) => {
    try {
      if (n === 0) win.sessionStorage.removeItem(ATTEMPTS_KEY);
      else win.sessionStorage.setItem(ATTEMPTS_KEY, String(n));
    } catch {
      // Private mode. Retries then never back off past the first wait, which
      // is the cost of not being able to count.
    }
  };

  const reload = () => {
    remember(attempts() + 1);
    if (options.reload) options.reload();
    else win.location.reload();
  };

  const show = (body: string, autoRetry: boolean) => {
    if (booted) return;
    if (!shown) {
      shown = fallback(doc, text, reload);
      message = shown.querySelector("p");
    }
    if (message) message.textContent = body;
    if (autoRetry && retry === undefined) {
      const wait = Math.min(
        options.retryBaseMs * 2 ** attempts(),
        options.retryMaxMs,
      );
      retry = setTimeout(reload, wait);
    }
  };

  // Capture phase, because a <script> that fails to load fires its error on
  // the element and it does not bubble. A script that arrived cut off loads
  // fine and then throws a SyntaxError, which arrives here as an ErrorEvent.
  win.addEventListener(
    "error",
    (event) => {
      if (booted) return;
      const target = event.target as Element | null;
      const failedScript = target?.tagName === "SCRIPT";
      if (failedScript || event instanceof win.ErrorEvent) {
        show(text.body, true);
      }
    },
    true,
  );

  // The connection coming back is the best moment to try again, rather than
  // waiting out whatever is left of the back-off.
  win.addEventListener("online", () => {
    if (shown && !booted) reload();
  });

  const slow = setTimeout(() => show(text.slow, false), options.slowAfterMs);

  win.__pomodorusBooted = () => {
    if (booted) return;
    booted = true;
    clearTimeout(slow);
    if (retry !== undefined) clearTimeout(retry);
    shown?.remove();
    remember(0);
  };
}

function fallback(doc: Document, text: BootText, reload: () => void) {
  const root = doc.createElement("div");
  root.id = FALLBACK_ID;
  root.setAttribute("role", "alert");
  root.setAttribute("dir", "rtl");
  root.setAttribute("lang", "fa");
  // The design tokens, written out: the stylesheet that defines them may be
  // what failed. Monochrome, square, no shadow.
  root.style.cssText = [
    "position:fixed",
    "inset:0",
    "z-index:2147483647",
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "justify-content:center",
    "gap:1rem",
    "padding:1.5rem",
    "text-align:center",
    "background:#000",
    "color:#fff",
    "font-family:inherit",
  ].join(";");

  const title = doc.createElement("h1");
  title.textContent = text.title;
  title.style.cssText = "margin:0;font-size:1.5rem;font-weight:900;letter-spacing:-0.025em";

  const body = doc.createElement("p");
  body.style.cssText =
    "margin:0;max-width:20rem;font-size:0.875rem;line-height:1.75rem;color:oklch(0.65 0 0)";

  const button = doc.createElement("button");
  button.type = "button";
  button.textContent = text.retry;
  button.style.cssText = [
    "margin-top:0.5rem",
    "height:2.5rem",
    "padding:0 1.5rem",
    "border:0",
    "border-radius:0",
    "background:#fff",
    "color:#000",
    "font:inherit",
    "font-size:0.875rem",
    "font-weight:500",
    "cursor:pointer",
  ].join(";");
  button.addEventListener("click", reload);

  root.append(title, body, button);
  (doc.body ?? doc.documentElement).append(root);
  return root;
}
