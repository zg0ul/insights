import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";

await build({
  entryPoints: { s: "src/entry.ts", private: "src/private.ts" },
  outdir: "dist",
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2019"],
  legalComments: "none",
});

for (const file of ["dist/s.js", "dist/private.js"]) {
  const size = readFileSync(file);
  console.log(`${file} ${size.length} bytes, ${gzipSync(size).length} gzipped`);
}
