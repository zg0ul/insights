import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";

await build({
  entryPoints: ["src/entry.ts"],
  outfile: "dist/s.js",
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2019"],
  legalComments: "none",
});

const size = readFileSync("dist/s.js");
console.log(`dist/s.js ${size.length} bytes, ${gzipSync(size).length} gzipped`);
