import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";

import "./globals.css";
import { App } from "./App";
import { RootBoundary } from "./components/error-boundary";
import { registerWorker } from "./lib/push";

const root = document.getElementById("root");
if (!root) throw new Error("#root is missing from index.html");

// The service worker, which keeps the app shell so the app opens on a line that
// cannot fetch it, and receives a push with no tab open. Registered here rather
// than on the first start because it asks the user nothing — the permission,
// which does, is asked for from the gesture that starts a session.
void registerWorker();

/**
 * Tells the boot guard (src/boot.ts) the app is on screen, so it stands down.
 * An effect, because an effect runs only once a frame has been committed: a
 * render that threw never gets here, and the guard is still watching.
 */
function Booted() {
  useEffect(() => {
    (window as { __pomodorusBooted?: () => void }).__pomodorusBooted?.();
  }, []);
  return null;
}

createRoot(root).render(
  <StrictMode>
    {/* Outside the boundary, so a first render that breaks still counts as
        drawn: the boundary's screen is on it, and that is the app's to show. */}
    <Booted />
    <RootBoundary>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </RootBoundary>
  </StrictMode>,
);
