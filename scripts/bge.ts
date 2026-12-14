// Packaged separately from Eve so ONNX can resolve its native binding relative to its own module.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parentPort } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";

const asset = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const json = async (name: string) => JSON.parse(await readFile(asset(name), "utf8"));
const [vocab, config, model] = await Promise.all([
  json("tokenizer.json"),
  json("tokenizer_config.json"),
  InferenceSession.create(asset("model_quantized.onnx"), { executionProviders: ["cpu"], intraOpNumThreads: 1, interOpNumThreads: 1 }),
]);
const tokenizer = new Tokenizer(vocab, config);
parentPort!.postMessage({ ready: true });

parentPort!.on("message", async ({ id, text, kind }) => {
  try {
    parentPort!.postMessage({ id, vector: await embed(text, kind) });
  } catch {
    parentPort!.postMessage({ id });
  }
});

async function embed(text: string, kind: "query" | "passage") {
  const { ids } = tokenizer.encode(kind === "query" ? `Represent this sentence for searching relevant passages: ${text}` : text);
  // Never silently drop a qualification at the end of a long message.
  if (ids.length <= 512) return encode(ids);
  if (kind === "query") throw new RangeError("BGE input exceeds 512 tokens");
  // A single long line can span several windows. Keep CLS and SEP around each window.
  const mean = Array.from({ length: 768 }, () => 0);
  for (let i = 1; i < ids.length - 1; i += 510) {
    const part = ids.slice(i, Math.min(i + 510, ids.length - 1));
    const vector = await encode([ids[0], ...part, ids[ids.length - 1]]);
    vector.forEach((x, j) => (mean[j] += x * part.length));
  }
  const norm = Math.hypot(...mean);
  return mean.map((x) => x / norm);
}

async function encode(ids: number[]) {
  const tensor = (values: BigInt64Array) => new Tensor("int64", values, [1, ids.length]);
  const { last_hidden_state } = await model.run({
    input_ids: tensor(BigInt64Array.from(ids, BigInt)),
    attention_mask: tensor(new BigInt64Array(ids.length).fill(1n)),
    token_type_ids: tensor(new BigInt64Array(ids.length)),
  });
  try {
    // BGE uses the CLS token, not mean pooling. pgvector uses cosine distance.
    const cls = (last_hidden_state.data as Float32Array).subarray(0, 768);
    const norm = Math.hypot(...cls);
    if (cls.length !== 768 || !Number.isFinite(norm) || !norm) throw new Error("Invalid BGE vector");
    return Array.from(cls, (value) => value / norm);
  } finally {
    last_hidden_state.dispose();
  }
}
