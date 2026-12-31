import { registeredProducts } from "../../src/products/index.ts";
import { parseExportRow } from "../../src/app-data/event.ts";

const products = registeredProducts();
const ids = products.flatMap((p) => p.streams.map((s) => s.id));
export function translate(row: unknown) {
  return parseExportRow(row, products, ids)?.event ?? null;
}
