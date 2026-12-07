import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROOF_PATH = resolve(REPO_ROOT, "data/corridor-proof.json");

if (!existsSync(PROOF_PATH)) {
  console.error(
    `No corridor proof found at ${PROOF_PATH}. Run "pnpm demo" to generate it.`,
  );
  process.exit(1);
}

console.log(readFileSync(PROOF_PATH, "utf8").trim());
