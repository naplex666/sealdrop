/**
 * SealDrop traction dashboard updater.
 *
 * Reads the org activity log (entries the SealDrop contract labelled with
 * `custom: { sealdrop_op: ... }`) and writes dashboard/data.json.
 * Read-only: no register / invoke / fund calls.
 *
 *   npx tsx --env-file=.env dashboard/update-stats.ts
 *
 * Counts: total checks, eligible checks, total stores, unique user DIDs
 * (distinct `on_behalf_of` values on check entries). Credits consumed is
 * filled from the org usage report when the SDK exposes it, else null.
 */
import {
  T3nClient,
  setEnvironment,
  loadWasmComponent,
  resolveTrustAnchor,
  eth_get_address,
  metamask_sign,
  createEthAuthInput,
  TenantClient,
  getNodeUrl,
  getContractVersion,
} from "@terminal3/t3n-sdk";
import { readFile, writeFile } from "node:fs/promises";

setEnvironment("testnet");

const T3N_API_KEY = process.env.T3N_API_KEY;
if (!T3N_API_KEY) throw new Error("T3N_API_KEY is not set");
const ORG_DID = process.env.ORG_DID;
const AGENT_DID = process.env.AGENT_DID;
if (!ORG_DID || !AGENT_DID) {
  throw new Error("ORG_DID / AGENT_DID missing from .env — run quickstart.ts first");
}

const RETRYABLE =
  /timeout|timed out|fetch failed|network|ECONNRESET|ECONNREFUSED|socket hang up|EAI_AGAIN|HTTP 5\d\d|503|504/i;

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const msg = String((err as Error)?.message ?? err);
      if (attempt === 3 || !RETRYABLE.test(msg)) throw err;
      console.log(`${label}: attempt ${attempt} failed, retrying…`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw last;
}

const wasmComponent = await loadWasmComponent();
const address = eth_get_address(T3N_API_KEY);
const t3n = new T3nClient({
  trustAnchor: await withRetry("resolveTrustAnchor", () => resolveTrustAnchor("testnet")),
  wasmComponent,
  handlers: { EthSign: metamask_sign(address, undefined, T3N_API_KEY) },
});
await withRetry("handshake", () => t3n.handshake());
const did = await withRetry("authenticate", () =>
  t3n.authenticate(createEthAuthInput(address)),
);
const tenantDid = did.value;
const tenant = new TenantClient({ t3n, baseUrl: getNodeUrl(), tenantDid });
await withRetry("tenant.me", () => tenant.tenant.me());

const tenantId = tenantDid.slice("did:t3n:".length);
const contractName = `z:${tenantId}:sealdrop`;

// Contract identity from the environment (registered ids), version live from the node.
const sealdropContractId = process.env.SEALDROP_CONTRACT_ID
  ? Number(process.env.SEALDROP_CONTRACT_ID)
  : null;
const vaultContractId = process.env.CONTRACT_ID ? Number(process.env.CONTRACT_ID) : null;
let contractVersion: string | null = null;
try {
  contractVersion = await withRetry("getContractVersion", () =>
    getContractVersion(getNodeUrl(), contractName),
  );
} catch (err) {
  console.log("getContractVersion failed, leaving version null:", String(err).slice(0, 120));
}

// Page the activity log for every SealDrop-labelled entry.
let totalChecks = 0;
let eligibleChecks = 0;
let totalStores = 0;
const users = new Set<string>();
let beforeSeq: number | undefined;
for (let page = 0; page < 20; page++) {
  const res = await withRetry("getActivityLog", () =>
    t3n.getActivityLog({ limit: 100, before_seq: beforeSeq, has_custom: true }),
  );
  let sawSealDrop = false;
  for (const e of res.entries) {
    const op = (e.custom as Record<string, string> | undefined)?.sealdrop_op;
    if (!op) continue;
    sawSealDrop = true;
    if (op === "check") {
      totalChecks++;
      if (e.custom?.eligible === "true") eligibleChecks++;
      if (typeof e.on_behalf_of === "string" && e.on_behalf_of) users.add(e.on_behalf_of);
    } else if (op === "store") {
      totalStores++;
    }
  }
  if (!sawSealDrop && res.entries.length === 0) break;
  beforeSeq = res.next_seq ?? undefined;
  if (res.next_seq == null) break;
}

// Credits consumed: best effort via the org usage report, when exposed.
let creditsConsumed: number | null = null;
try {
  const sdk = (await import("@terminal3/t3n-sdk")) as Record<string, unknown>;
  const createUsage = sdk.createUsageReportClientFromSession as
    | ((t3n: unknown, baseUrl: string) => { getOrgUsageReport: (i: unknown) => Promise<unknown> })
    | undefined;
  if (typeof createUsage === "function") {
    const client = createUsage(t3n, getNodeUrl());
    const now = Date.now();
    const report = (await withRetry("getOrgUsageReport", () =>
      client.getOrgUsageReport({ orgDid: ORG_DID, fromMs: 0, toMs: now }),
    )) as Record<string, unknown>;
    if (typeof report.totalCreditsConsumed === "number") {
      creditsConsumed = report.totalCreditsConsumed;
    } else if (typeof (report as Record<string, unknown>).creditsConsumed === "number") {
      creditsConsumed = (report as Record<string, unknown>).creditsConsumed as number;
    }
  }
} catch (err) {
  console.log("usage report unavailable, leaving credits_consumed null:", String(err).slice(0, 120));
}

const prev = JSON.parse(await readFile("./dashboard/data.json", "utf8")) as Record<string, unknown>;
const status =
  totalChecks + totalStores > 0
    ? "live"
    : sealdropContractId != null
      ? "awaiting-execution"
      : "awaiting-registration";
const data = {
  ...prev,
  status,
  generated_at: new Date().toISOString(),
  tenant_did: tenantDid,
  org_did: ORG_DID,
  agent_did: AGENT_DID,
  agent_name: "Vault Checker",
  contract_name: contractName,
  contract_version: contractVersion ?? (prev.contract_version as string | null) ?? null,
  contract_id: sealdropContractId ?? (prev.contract_id as number | null) ?? null,
  vault_contract_id: vaultContractId ?? (prev.vault_contract_id as number | null) ?? null,
  total_checks: totalChecks,
  eligible_checks: eligibleChecks,
  total_stores: totalStores,
  unique_user_dids: users.size,
  credits_consumed: creditsConsumed,
};
await writeFile("./dashboard/data.json", JSON.stringify(data, null, 2) + "\n");
console.log("dashboard data written:", JSON.stringify(data, null, 2));
