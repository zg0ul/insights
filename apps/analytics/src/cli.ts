// pnpm site add zg0ul.com "zg0ul.com" zg0ul.com www.zg0ul.com
// pnpm site add example.com "Example" example.com --mask "/join/*"
// pnpm site list
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { createDb, migrate } from "./db/client.ts";
import { sites } from "./db/schema.ts";
import { saveSite } from "./sites.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { mask: { type: "string", multiple: true } },
});
const [command, id, name, ...hosts] = positionals;
const { sql, db } = createDb(loadConfig().databaseUrl, { max: 1 });

try {
  await migrate(sql);
  if (command === "add" && id && name && hosts.length > 0) {
    await saveSite(db, { id, name, hosts, pathMasks: values.mask });
    console.log(`Saved ${id}: ${hosts.join(", ")}`);
  } else if (command === "list") {
    for (const s of await db.select().from(sites))
      console.log(
        `${s.id}\t${s.name}\t${s.hosts.join(", ")}\t${s.pathMasks.length ? `hides ${s.pathMasks.join(", ")}` : "hides nothing"}`,
      );
  } else {
    console.log(
      'Usage:\n  site add <id> "<name>" <host> [host...] [--mask "/join/*"]\n  site list',
    );
    process.exitCode = 1;
  }
} finally {
  await sql.end();
}
