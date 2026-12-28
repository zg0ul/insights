import { gameProduct } from "./suuuperxo/product.ts";
import * as gameReports from "./suuuperxo/routes.ts";

// Composition root for products sharing this PostHog project.
const products = [{ create: gameProduct, reports: gameReports }];
export function registeredProducts(env: NodeJS.ProcessEnv = {}) {
  return products.map((product) => product.create(env));
}
export const productReports = products.map((product) => product.reports);

export const allowsLegacyRead = gameReports.allowsLegacyRead;
