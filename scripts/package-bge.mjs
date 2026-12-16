import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Recall uses only BGE, so every Vercel build ships it. Local builds skip the download unless asked.
if (process.env.VERCEL || process.env.B_MEMORY_EMBEDDING === "bge") await packageBge();

async function packageBge() {
  const stage = resolve("node_modules/.cache/bge-base-v1.5");
  await mkdir(stage, { recursive: true });
  const source = "https://huggingface.co/Xenova/bge-base-en-v1.5/resolve/4d6cd88e18e51a5e020c2c305726d76ada9c03cf";
  const assets = {
    "onnx/model_quantized.onnx": "c9729cc84cbd0e9fecc759505d2be65916c9fe05222d7ea26c65fcb3382af38d",
    "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
    "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  };
  for (const [file, hash] of Object.entries(assets)) {
    const dest = join(stage, file.split("/").at(-1));
    const valid = (bytes) => createHash("sha256").update(bytes).digest("hex") === hash;
    if (await readFile(dest).then(valid, () => false)) continue;
    const response = await fetch(`${source}/${file}`, { signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error(`BGE download failed: ${file} (${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!valid(bytes)) throw new Error(`BGE checksum mismatch: ${file}`);
    await writeFile(dest, bytes);
  }

  // Vercel's function architecture can differ from the build machine's.
  const require = createRequire(import.meta.url);
  const ort = require.resolve("onnxruntime-node");
  for (const [name, root, files] of [
    ["onnxruntime-node", resolve(dirname(ort), ".."), ["dist", `bin/napi-v6/${process.platform}`]],
    ["onnxruntime-common", resolve(dirname(createRequire(ort).resolve("onnxruntime-common")), "../.."), ["dist/cjs"]],
    ["@huggingface/tokenizers", resolve(dirname(require.resolve("@huggingface/tokenizers")), ".."), ["dist/tokenizers.mjs"]],
  ]) {
    for (const file of ["package.json", ...files]) {
      await cp(join(root, file), join(stage, "node_modules", name, file), { recursive: true });
    }
  }
  await writeFile(join(stage, "inference.mjs"), stripTypeScriptTypes(await readFile("scripts/bge.ts", "utf8")));
  await writeFile(join(stage, "runtime.mjs"), stripTypeScriptTypes(await readFile("scripts/bge-runtime.ts", "utf8")));
  const { embed } = await import(pathToFileURL(join(stage, "runtime.mjs")));
  await embed("verify memory search", "query");
  if (process.env.VERCEL) {
    const root = ".vercel/output/functions";
    const functions = (await readdir(root, { recursive: true, withFileTypes: true })).filter(
      (f) => f.isDirectory() && f.name.endsWith(".func"),
    );
    if (!functions.length) throw new Error("No Eve Vercel functions found");
    for (const f of functions) await cp(stage, join(f.parentPath, f.name, "bge"), { recursive: true });
    console.log(`BGE inference verified and packaged in ${functions.length} Vercel functions`);
  }
}
