import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";

for (const name of ["s", "private"])
  await build({
    entryPoints: { [name]: "src/entry.ts" },
    outdir: "dist",
    bundle: true,
    minify: true,
    format: "iife",
    target: ["es2019"],
    legalComments: "none",
    define: { PRIVATE: String(name === "private") },
  });

for (const file of ["dist/s.js", "dist/private.js"]) {
  const size = readFileSync(file);
  console.log(`${file} ${size.length} bytes, ${gzipSync(size).length} gzipped`);
}
