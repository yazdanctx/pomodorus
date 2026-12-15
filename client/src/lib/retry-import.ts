/**
 * Loads a piece of the app, trying again before giving up.
 *
 * On a line that drops a request now and then, the first attempt failing says
 * little about the second. Only after the last does the failure reach the
 * error boundary, which reloads the page once and otherwise offers a retry.
 */
export async function retryImport<T>(
  load: () => Promise<T>,
  { attempts = 3, waitMs = 1_000 }: { attempts?: number; waitMs?: number } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await load();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs * attempt));
    }
  }
}
