import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { createCheckout } from "@polr-software/checkout";
import { neonHttpDatabase } from "@polr-software/checkout/database/neon-http";
import { przelewy24 } from "@polr-software/przelewy24";

const checkout = createCheckout({
  database: neonHttpDatabase("postgres://unused:unused@local.invalid/test"),
  expiresIn: 900,
  provider: przelewy24({ merchantId: 1, apiKey: "test", crcKey: "test", mode: "sandbox" }),
});
assert.equal((await checkout.handler(new Request("https://test.invalid/polr/orders"))).status, 404);
for (const name of ["checkout", "przelewy24"]) {
  const pkg = "@polr-software/" + name;
  const root = new URL("../", import.meta.resolve(pkg));
  const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  for (const [key, target] of Object.entries(manifest.exports) as [string, { types: string }][]) {
    await import(key === "." ? pkg : pkg + key.slice(1));
    await access(new URL(target.types, root));
  }
  await access(new URL("LICENSE", root));
  await access(new URL("README.md", root));
  if (name === "checkout") {
    const folder = new URL("dist/database/migrations/", root);
    await access(new URL("dist/migrations/review-0.0.7.sql", root));
    const journal = JSON.parse(await readFile(new URL("meta/_journal.json", folder), "utf8"));
    for (const entry of journal.entries) await access(new URL(entry.tag + ".sql", folder));
  } else assert.equal(manifest.dependencies["@polr-software/checkout"], manifest.version);
}
