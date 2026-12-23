// Local-only build step. Not published: it bundles the existing runner batch entry point
// into the single file that the public workflow downloads.
//
//   bun dispatch/build.ts
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

const root = dirname(import.meta.path);
const entry = join(root, "..", "runner", "src", "batch.ts");
const outFile = join(root, "public", "openci", "batch.js");

const built = await Bun.build({
  entrypoints: [entry],
  target: "bun",
  format: "esm",
  minify: false,
  sourcemap: "none",
});
const [artifact, ...extra] = built.outputs;
if (!built.success || !artifact || extra.length > 0) {
  console.error(built.logs.map(String).join("\n") || "expected exactly one bundled output");
  process.exit(1);
}

const text = await artifact.text();
await Bun.write(outFile, text);
console.log(`${outFile} ${text.length} bytes sha256=${createHash("sha256").update(text).digest("hex")}`);
