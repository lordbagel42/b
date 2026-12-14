import { Worker } from "node:worker_threads";

// ONNX runs native CPU work synchronously. One worker per warm instance keeps that work off
// the agent's event loop. Backpressure makes busy instances fall back instead of piling up.
const worker = new Worker(new URL("./inference.mjs", import.meta.url), { env: {}, execArgv: [] });
let stopped = false;
export let ready = false;
let serial = 0;
const pending = new Map<number, (vector?: number[]) => void>();
worker.on("message", (message) => {
  if (message.ready) ready = true;
  else pending.get(message.id)?.(message.vector);
});
function stop() {
  stopped = true;
  ready = false;
  for (const finish of pending.values()) finish();
}
worker.once("error", stop);
worker.once("exit", stop);
worker.unref();

export function embed(text: string, kind: "query" | "passage", signal = AbortSignal.timeout(5_000)) {
  return new Promise<number[]>((resolve, reject) => {
    signal.throwIfAborted();
    if (stopped || pending.size >= 8) throw new Error("BGE worker unavailable");
    const id = ++serial;
    // Native work continues after cancellation. Count it against capacity until it replies.
    const cancel = () => reject(signal.reason);
    function finish(vector?: number[]) {
      pending.delete(id);
      if (!pending.size) worker.unref();
      signal.removeEventListener("abort", cancel);
      if (vector) resolve(vector);
      else reject(signal.reason ?? new Error("BGE inference failed"));
    }
    worker.ref();
    pending.set(id, finish);
    signal.addEventListener("abort", cancel, { once: true });
    worker.postMessage({ id, text, kind });
  });
}
