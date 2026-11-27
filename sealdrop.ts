/**
 * SealDrop — tenant-side script: register / store / grant / check.
 *
 * Standalone (repeats the Quickstart connect block at the top, per the
 * docs' "repeat the block in a new file" pattern). Run from my-t3n-app/:
 *
 *   npx tsx --env-file=.env sealdrop.ts                       # connect only, prints DIDs
 *   npx tsx --env-file=.env sealdrop.ts --register            # register contract + create map
 *   npx tsx --env-file=.env sealdrop.ts --fund-sealdrop-agent # 300 credits for the agent
 *   npx tsx --env-file=.env sealdrop.ts --store [--file <json>]
 *   npx tsx --env-file=.env sealdrop.ts --grant               # agent may call check
 *   npx tsx --env-file=.env sealdrop.ts --grant-self          # your own direct checks may use RPC
 *   npx tsx --env-file=.env sealdrop.ts --check [--program <id>]
 *   npx tsx --env-file=.env sealdrop.ts --check-self [--program <id>]
 *   npx tsx --env-file=.env sealdrop.ts --try-store           # expect 403: agent may not store
 *   npx tsx --env-file=.env sealdrop.ts --log                 # activity log (sealdrop checks)
 *
 * Every T3N SDK call goes through withRetry (3 attempts, transport /
 * timeout errors only — application errors like 403 or
 * InsufficientCreditError are thrown immediately, never retried).
 * NOTE on --fund-sealdrop-agent: a retry after a lost response could
 * fund twice (300 + 300 test credits). Harmless on testnet, but if a
 * fund call times out, check the agent balance before re-running.
 */
import {
  T3nClient,
  setEnvironment,
  loadWasmComponent,
  resolveTrustAnchor,
  eth_get_address,
  metamask_sign,
  createEthAuthInput,
  formatTokens,
  TenantClient,
  getNodeUrl,
  getContractVersion,
  fanOutGrant,
  invoke,
  toBaseUnits,
  type BoundGrant,
} from "@terminal3/t3n-sdk";
import { appendFile, readFile } from "node:fs/promises";

setEnvironment("testnet");

const T3N_API_KEY = process.env.T3N_API_KEY;
if (!T3N_API_KEY) throw new Error("T3N_API_KEY is not set");

const ORG_DID = process.env.ORG_DID;
const AGENT_DID = process.env.AGENT_DID;
const AGENT_API_KEY = process.env.AGENT_API_KEY;
if (!ORG_DID || !AGENT_DID) {
  throw new Error("ORG_DID / AGENT_DID missing from .env — run quickstart.ts first");
}

// ---------------------------------------------------------------------------
// Retry helper: 3 attempts, transport/timeout errors only.
// ---------------------------------------------------------------------------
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
      console.log(`${label}: attempt ${attempt} failed (${msg.slice(0, 120)}), retrying…`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw last;
}

// ---------------------------------------------------------------------------
// Connect + authenticate (same as Quickstart).
// ---------------------------------------------------------------------------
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

console.log("Connected as:", tenantDid);
console.log("My balance:", formatTokens((await withRetry("getBalance", () => t3n.getBalance())).available));
console.log("Org:", ORG_DID);
console.log("Agent (Vault Checker):", AGENT_DID);

// ---------------------------------------------------------------------------
// SealDrop constants.
// ---------------------------------------------------------------------------
const WASM_PATH = "./sealdrop/target/wasm32-wasip2/release/sealdrop.wasm";
const CONTRACT_TAIL = "sealdrop";
const CONTRACT_VERSION = "0.1.1";
const MAP_TAIL = "sealdrop";
/** Public RPC hosts the grant must allow — no API keys, no secrets. */
const RPC_HOSTS = ["bsc-dataseed.binance.org", "mainnet.base.org"];

const tenantId = tenantDid.slice("did:t3n:".length);
const contractName = `z:${tenantId}:${CONTRACT_TAIL}`;

const argv = process.argv.slice(2);
const flagValue = (name: string, fallback: string): string => {
  const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i === -1) return fallback;
  const eq = argv[i].indexOf("=");
  return eq === -1 ? (argv[i + 1] ?? fallback) : argv[i].slice(eq + 1);
};

async function currentVersion(): Promise<string> {
  return withRetry("getContractVersion", () => getContractVersion(getNodeUrl(), contractName));
}

// ---------------------------------------------------------------------------
// --register: upload the WASM + create the private map.
// ---------------------------------------------------------------------------
if (argv.includes("--register")) {
  let contractId: number | undefined;
  try {
    const result = await withRetry("contracts.register", () =>
      tenant.contracts.register({
        tail: CONTRACT_TAIL,
        version: CONTRACT_VERSION,
        wasm: readFile(WASM_PATH),
      }),
    );
    contractId = result.contract_id;
    console.log(`registered ${contractName} as contract id ${contractId} — save it: SEALDROP_CONTRACT_ID=${contractId}`);
    const envNow = await readFile(".env", "utf8");
    if (!/^SEALDROP_CONTRACT_ID=/m.test(envNow)) {
      await appendFile(".env", `SEALDROP_CONTRACT_ID=${contractId}\n`);
      console.log("Saved SEALDROP_CONTRACT_ID to .env");
    }
  } catch (err) {
    // Safe to re-run: this version is already registered, so there's nothing to do.
    if (!/not higher than current version/i.test(String((err as Error).message))) throw err;
    console.log(`${contractName} ${CONTRACT_VERSION} is already registered. To register a new build, raise CONTRACT_VERSION.`);
  }

  if (contractId !== undefined) {
    // Private map, readable and writable only by this contract id.
    const acl = { writers: { only: [contractId] }, readers: { only: [contractId] } };
    try {
      await withRetry("maps.create", () =>
        tenant.maps.create({ tail: MAP_TAIL, visibility: "private", ...acl }),
      );
      console.log(`created map z:${tenantId}:${MAP_TAIL} for contract id ${contractId}`);
    } catch (err) {
      // The map is left over from an earlier registration: point it at the new contract id.
      if (!/already.?exists/i.test(String((err as Error).message))) throw err;
      await withRetry("maps.update", () => tenant.maps.update(MAP_TAIL, acl));
      console.log(`map z:${tenantId}:${MAP_TAIL} already existed — now granted to contract id ${contractId}`);
    }
  }
}

// ---------------------------------------------------------------------------
// --store: seal your wallets + programs (as the customer, self call).
// ---------------------------------------------------------------------------
if (argv.includes("--store")) {
  const file = flagValue("--file", "./sealdrop/examples/wallets-example.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  const version = await currentVersion();
  const stored = await withRetry("store", () =>
    t3n.executeAndDecode({
      contract_id: contractName,
      contract_version: version,
      function_name: "store",
      input: record,
    }),
  );
  console.log("store:", stored); // { stored: true }
}

// ---------------------------------------------------------------------------
// --grant: let the agent call `check` — and nothing else (as the customer).
// Egress: the two public RPC hosts. No scopes: the contract reads only
// its own map.
// ---------------------------------------------------------------------------
if (argv.includes("--grant")) {
  if (!AGENT_API_KEY) throw new Error("AGENT_API_KEY missing from .env");
  await withRetry("updateMemberDelegation", () =>
    t3n.updateMemberDelegation(
      fanOutGrant<BoundGrant>(
        {
          grantee: AGENT_DID,
          contract_id: contractName,
          scopes: [],
          allowed_hosts: RPC_HOSTS,
        },
        ["check"],
      ),
    ),
  );
  console.log(`granted ${AGENT_DID} → ${contractName}:check (hosts: ${RPC_HOSTS.join(", ")})`);
}

// ---------------------------------------------------------------------------
// --grant-self: your own direct `check` calls also need an egress grant
// (a self-grant: the grantee is your own DID).
// ---------------------------------------------------------------------------
if (argv.includes("--grant-self")) {
  await withRetry("updateMemberDelegation(self)", () =>
    t3n.updateMemberDelegation(
      fanOutGrant<BoundGrant>(
        {
          grantee: tenantDid,
          contract_id: contractName,
          scopes: [],
          allowed_hosts: RPC_HOSTS,
        },
        ["check"],
      ),
    ),
  );
  console.log(`granted self ${tenantDid} → ${contractName}:check (hosts: ${RPC_HOSTS.join(", ")})`);
}

// ---------------------------------------------------------------------------
// --check: ask as the agent (stateless invoke, billed to the agent).
// ---------------------------------------------------------------------------
if (argv.includes("--check")) {
  if (!AGENT_API_KEY) throw new Error("AGENT_API_KEY missing from .env");
  const programId = flagValue("--program", "demo-bnb");
  const version = await currentVersion();
  const result = await withRetry("invoke check", () =>
    invoke({
      baseUrl: getNodeUrl(),
      apiKey: AGENT_API_KEY,
      request: {
        contract_id: contractName,
        contract_version: version,
        function_name: "check",
        pii_did: tenantDid,
        input: { program_id: programId },
      },
    }),
  );
  console.log("check:", JSON.stringify(result));
}

// ---------------------------------------------------------------------------
// --check-self: ask as yourself (session call; needs --grant-self first).
// ---------------------------------------------------------------------------
if (argv.includes("--check-self")) {
  const programId = flagValue("--program", "demo-bnb");
  const version = await currentVersion();
  const result = await withRetry("check-self", () =>
    t3n.executeAndDecode({
      contract_id: contractName,
      contract_version: version,
      function_name: "check",
      input: { program_id: programId },
    }),
  );
  console.log("check-self:", JSON.stringify(result));
}

// ---------------------------------------------------------------------------
// --try-store: the agent must NOT be able to store (expect 403).
// ---------------------------------------------------------------------------
if (argv.includes("--try-store")) {
  if (!AGENT_API_KEY) throw new Error("AGENT_API_KEY missing from .env");
  const version = await currentVersion();
  try {
    await withRetry("invoke store (should fail)", () =>
      invoke({
        baseUrl: getNodeUrl(),
        apiKey: AGENT_API_KEY,
        request: {
          contract_id: contractName,
          contract_version: version,
          function_name: "store",
          pii_did: tenantDid,
          input: {},
        },
      }),
    );
    console.log("unexpected: store succeeded");
  } catch (err) {
    console.log("store refused, as expected:", (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// --fund-sealdrop-agent: 300 credits for the agent, from your balance.
// An HTTP contract needs far more than the walkthrough's 5: one check is
// an outbound RPC call, and the flight-booking guide uses 100 credits
// for one search + one booking.
// ---------------------------------------------------------------------------
if (argv.includes("--fund-sealdrop-agent")) {
  const res = await withRetry("fundAgent", () => t3n.fundAgent(AGENT_DID, toBaseUnits(300)));
  console.log(`Funded ${AGENT_DID} with 300 credits`, res);
}

// ---------------------------------------------------------------------------
// --log: activity log for SealDrop checks.
// ---------------------------------------------------------------------------
if (argv.includes("--log")) {
  const page = await withRetry("getActivityLog", () =>
    t3n.getActivityLog({ limit: 20, custom: { sealdrop_op: "check" } }),
  );
  for (const e of page.entries) {
    console.log(e.caller_type, e.actor, "for", e.on_behalf_of, e.function, e.outcome, e.custom);
  }
}

if (
  !argv.some((a) =>
    ["--register", "--store", "--grant", "--grant-self", "--check", "--check-self", "--try-store", "--fund-sealdrop-agent", "--log"].includes(a),
  )
) {
  console.log("\nSealDrop ready. Next steps (each is one command):");
  console.log("  npx tsx --env-file=.env sealdrop.ts --register");
  console.log("  npx tsx --env-file=.env sealdrop.ts --fund-sealdrop-agent");
  console.log("  npx tsx --env-file=.env sealdrop.ts --store");
  console.log("  npx tsx --env-file=.env sealdrop.ts --grant");
  console.log("  npx tsx --env-file=.env sealdrop.ts --check");
}
