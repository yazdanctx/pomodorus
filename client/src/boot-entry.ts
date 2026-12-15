/**
 * What `/boot.js` runs: the guard, installed on this window with its words.
 *
 * Imported relatively and by name, as the service worker does, because it is
 * bundled outside the app's module graph and needs four strings of copy.json.
 */
import { offline } from "./copy.json";
import { installBootGuard } from "./boot";

installBootGuard(window, {
  title: offline.bootTitle,
  body: offline.bootBody,
  slow: offline.bootSlow,
  retry: offline.bootRetry,
});
