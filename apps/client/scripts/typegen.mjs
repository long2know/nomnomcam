import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createClient } from "@hey-api/openapi-ts";

const checking = process.argv.includes("--check");
const generated = new URL("../src/generated/", import.meta.url);
const output = checking ? new URL("../.cache/typegen/", import.meta.url) : generated;

await createClient({
  input: fileURLToPath(new URL("../../../contracts/openapi.v1.json", import.meta.url)),
  output: { path: fileURLToPath(output), indexFile: false },
  plugins: ["@hey-api/typescript"],
});

if (checking) {
  const expected = await readFile(new URL("types.gen.ts", output), "utf8");
  const actual = await readFile(new URL("types.gen.ts", generated), "utf8");
  if (actual !== expected) {
    console.error("OpenAPI types are out of date. Run npm run typegen.");
    process.exitCode = 1;
  }
}
