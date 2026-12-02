import { workerFenceRequest } from "./code-highlighter";

const waiting = new Set<() => void>();
const WORKER_LINE_LENGTH = 1024;
let busy = false;

function nextJob(): void {
  if (busy) return;
  const start = waiting.values().next().value;
  if (!start) return;
  waiting.delete(start);
  busy = true;
  start();
}

export function needsBackgroundHighlight(code: string): boolean {
  if (code.length < WORKER_LINE_LENGTH) return false;
  let start = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "\n" || code[i] === "\r") start = i + 1;
    else if (i - start + 1 >= WORKER_LINE_LENGTH) return true;
  }
  return false;
}

export function backgroundHighlight(code: string, lang: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted || typeof Worker === "undefined") return Promise.resolve(null);
  return new Promise(resolve => {
    let worker: Worker | undefined;
    let running = false;
    function finish(html: string | null) {
      waiting.delete(start);
      signal.removeEventListener("abort", cancel);
      if (worker) {
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        worker.terminate();
      }
      resolve(html);
      if (running) {
        running = false;
        busy = false;
        nextJob();
      }
    }
    function cancel() { finish(null); }
    function start() {
      running = true;
      try {
        worker = new Worker(new URL("./code-highlight.worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = event => finish(typeof event.data === "string" ? event.data : null);
        worker.onerror = worker.onmessageerror = cancel;
        void workerFenceRequest(code, lang).then(request => {
          if (running) worker!.postMessage(request);
        }).catch(cancel);
      } catch {
        cancel();
      }
    }
    signal.addEventListener("abort", cancel, { once: true });
    waiting.add(start);
    nextJob();
  });
}
