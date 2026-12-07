import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigFromEnv } from "../src/config.js";
import {
  isJsonObject,
  parseJsonObject,
  readArrayField,
  readBooleanField,
  readObjectField,
} from "../src/json.js";
import { LomiLedgerStore } from "../src/ledger/store.js";
import { reconcileCorridorState } from "../src/ops/reconcile.js";
import { RhyzaAdminClient } from "../src/rhyza/admin-client.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROOF_PATH = resolve(REPO_ROOT, "data/corridor-proof.json");

async function main(): Promise<void> {
  const config = loadConfigFromEnv();

  // Try live Rhyza Admin API first; if offline, verify committed corridor-proof.json.
  const adminClient = new RhyzaAdminClient({
    baseUrl: config.rhyzaAdminUrl,
    hmacSecret: config.rhyzaAdminHmacSecret,
    maxRetries: 0,
  });

  try {
    await adminClient.listAssets();
    const store = new LomiLedgerStore();
    const report = await reconcileCorridorState({
      store,
      adminClient,
      environment: config.moneyEnvironment,
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.healthy) process.exitCode = 1;
    return;
  } catch {
    // Offline mode: validate latest corridor proof artifact.
  }

  if (!existsSync(PROOF_PATH)) {
    console.error(
      `No live Rhyza at ${config.rhyzaAdminUrl} and no proof at ${PROOF_PATH}. Run "pnpm demo" first.`,
    );
    process.exitCode = 1;
    return;
  }

  const proof = parseJsonObject(readFileSync(PROOF_PATH, "utf8"));
  const reconcileObj = readObjectField(proof, "reconcile");
  const healthy = reconcileObj
    ? readBooleanField(reconcileObj, "healthy") === true
    : false;
  const liveUntouched =
    readBooleanField(proof, "liveBalanceUntouched") === true;
  const discrepancies = reconcileObj
    ? (readArrayField(reconcileObj, "discrepancies") ?? [])
    : [];

  console.log("=== Offline Corridor Proof Verification ===");
  console.log(`Proof file:          ${PROOF_PATH}`);
  console.log(`Healthy:             ${String(healthy)}`);
  console.log(`Live untouched:      ${String(liveUntouched)}`);
  console.log(
    `Discrepancies:       ${discrepancies.filter(isJsonObject).length}`,
  );

  if (!healthy || !liveUntouched) {
    process.exitCode = 1;
  }
}

void main();
