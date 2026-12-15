import { Component, type ReactNode } from "react";
import { useLocation } from "react-router";

import { buttonVariants } from "@/components/ui/button-variants";
import { copy } from "@/lib/copy";
import { cn } from "@/lib/utils";

/**
 * Whether an error is a piece of the app that never arrived, rather than a
 * fault in it.
 *
 * Every engine words it differently. All of them mean the same thing: a chunk
 * the page asked for did not load — the line dropped it, or a deploy replaced
 * the build the page was started from. Either way a reload is the cure, since
 * it fetches the current page and, through the worker, the files it names.
 */
export function isLoadFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /dynamically imported module|Importing a module script failed|module script|Unable to preload|Failed to fetch|Load failed/i.test(
    message,
  );
}

/** When this tab last reloaded itself for a failed load. */
export const RELOADED_AT_KEY = "pomodorus:reloaded-at";

/**
 * How long after one reload another is refused. Longer than a page takes to
 * load on a bad line, so a chunk that is genuinely gone shows the retry screen
 * rather than reloading forever.
 */
export const RELOAD_COOLDOWN_MS = 30_000;

function reloadedRecently(now: number): boolean {
  try {
    const at = Number(sessionStorage.getItem(RELOADED_AT_KEY));
    return Number.isFinite(at) && now - at < RELOAD_COOLDOWN_MS;
  } catch {
    // Unable to count, so unable to promise this is not a loop: no reload.
    return true;
  }
}

function noteReload(now: number) {
  try {
    sessionStorage.setItem(RELOADED_AT_KEY, String(now));
  } catch {
    // reloadedRecently already said no for this case.
  }
}

type Props = {
  children: ReactNode;
  /** Whatever changing this means the next render is worth another try: the path. */
  resetKey?: string;
  /** What stands in for the children, with the way to try them again. */
  fallback: (retry: () => void) => ReactNode;
  /** How a reload happens. The page's own, except under test. */
  reload?: () => void;
};

type State = { failed: boolean };

/**
 * Catches what throws below it, so one broken screen is not a black one.
 *
 * Without this, any error in a render unmounts the whole tree, and what is
 * left is the body — black, with nothing on it. That is the screen people on a
 * bad line were refreshing their way out of.
 *
 * It tries again by itself when the connection comes back, and when the
 * person goes somewhere else; a piece of the app that failed to load is
 * answered with one reload rather than a screen.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    if (!isLoadFailure(error)) return;
    const now = Date.now();
    if (reloadedRecently(now)) return;
    noteReload(now);
    (this.props.reload ?? (() => window.location.reload()))();
  }

  componentDidMount() {
    window.addEventListener("online", this.retry);
  }

  componentWillUnmount() {
    window.removeEventListener("online", this.retry);
  }

  componentDidUpdate(previous: Props) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.retry();
    }
  }

  retry = () => {
    if (this.state.failed) this.setState({ failed: false });
  };

  render() {
    return this.state.failed ? this.props.fallback(this.retry) : this.props.children;
  }
}

/**
 * What a screen that broke shows instead: where it would have been, inside the
 * frame, with the nav bar and the bell still working above it.
 *
 * Laid out as the offline page is, which is v1 markup.
 */
export function CrashScreen({ retry }: { retry: () => void }) {
  return (
    <main
      role="alert"
      className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center"
    >
      <h1 className="text-2xl font-black tracking-tight">{copy.offline.crashTitle}</h1>
      <p className="text-sm leading-7 text-muted-foreground">{copy.offline.crashBody}</p>
      <button
        type="button"
        onClick={retry}
        className={cn(buttonVariants({ size: "lg" }), "mt-2")}
      >
        {copy.offline.crashRetry}
      </button>
    </main>
  );
}

/** The boundary around the routes, which starts over on every navigation. */
export function RouteBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <ErrorBoundary resetKey={pathname} fallback={(retry) => <CrashScreen retry={retry} />}>
      {children}
    </ErrorBoundary>
  );
}

/**
 * The last line, around everything: for a fault outside any route. Nothing of
 * the app is left standing to retry into, so its button reloads the page.
 */
export function RootBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary
      fallback={() => (
        <div className="flex min-h-screen flex-col bg-background text-foreground">
          <CrashScreen retry={() => window.location.reload()} />
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
