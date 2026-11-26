// Regenerates vectors/ from the built library (run `npm run vectors`):
//   vectors/rate-oracle.json        every suite, readable, with notes and feed quotes
//   vectors/foundry/<suite>.json    one compact file per suite for the Foundry template
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateVectors, suiteJsonCompact, vectorsJson } from "../dist/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = generateVectors();
const write = (rel, text) => {
  const out = join(root, rel);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  console.log(`wrote ${rel}`);
};
write("vectors/rate-oracle.json", vectorsJson(file));
for (const suite of file.suites) write(`vectors/foundry/${suite.name}.json`, suiteJsonCompact(suite));
