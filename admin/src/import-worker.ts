/**
 * The module Web Worker of the YOURLS import (docs/plan-phase-2.md, Task 12). Vite builds it
 * to a file of /admin/workers/, from the same origin as the page, and the admin CSP allows it
 * with `worker-src 'self'` (never a blob: URL; scripts/check-build.mjs checks the build).
 * It reads and parses the dump. It makes no request: the page sends the batches.
 */
import { createEngine, type FromWorker, type ToWorker } from "./import/engine";

const scope = self as unknown as {
  postMessage(message: FromWorker): void;
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
};

const handle = createEngine((message) => scope.postMessage(message));
scope.onmessage = (event) => {
  void handle(event.data);
};
