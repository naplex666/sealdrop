/* SealDrop — static front end for the T3N testnet vault contract.
 *
 * Honesty rules enforced here, not just documented:
 * - Every number on the page comes from data.json (last published snapshot).
 *   Nothing is invented, sampled, or mocked.
 * - The Seal & check button only enables when the snapshot says status === "live".
 * - A real contract_invalid error re-opens the paused banner, verbatim.
 * - No result is ever shown unless a real SDK call returned it.
 * - The user's claim key lives only in sessionStorage and is passed only to
 *   the T3N SDK (eth_get_address + the MetaMask signing handler).
 * - The agent API key is never used here: the agent-side check runs from the
 *   Node tenant script (sealdrop.ts --check). This page checks as yourself.
 */

const SDK_URL = "https://esm.sh/@terminal3/t3n-sdk@5.44.1";
const BSC_CHAIN_ID_HEX = "0x38"; // BSC mainnet, chain 56
const KEY_STORAGE = "sealdrop-t3n-key";

/* Demo programs, exactly as defined in sealdrop/README.md. */
const DEMO_PROGRAMS = {
  "demo-bnb": {
    chain: "bsc",
    kind: "native_balance",
    min_balance: "1000000000000000",
    label: "Demo: holds >= 0.001 BNB on BSC",
  },
  "demo-usdt": {
    chain: "bsc",
    kind: "erc20_balance",
    token: "0x55d398326f99059fF775485246999027B3197955",
    min_balance: "1000000",
    label: "Demo: holds >= 1 USDT on BSC",
  },
};

const $ = (id) => document.getElementById(id);

const state = {
  sdk: null,          // loaded @terminal3/t3n-sdk module, or null
  sdkFailed: false,
  snapshot: null,     // parsed data.json, or null
  snapshotFailed: false,
  t3n: null,          // authenticated T3nClient, or null
  tenantDid: null,
  walletAddress: null,
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function showError(message) {
  const el = $("error");
  el.textContent = message;
  el.hidden = false;
}

function clearError() {
  $("error").hidden = true;
  $("error").textContent = "";
}

function setResult(text) {
  $("result").textContent = text;
  $("result").classList.remove("muted");
}

function isContractInvalid(err) {
  return /contract_invalid/i.test(String((err && err.message) || err || ""));
}

function pauseWithBanner(reason) {
  // A real contract_invalid (or a non-live snapshot) means: paused, and
  // nothing on this page is a result.
  const banner = $("paused-banner");
  banner.hidden = false;
  if (reason) showError(reason);
  setResult("No check has run yet. Nothing here is a result until a real check completes.");
  $("result").classList.add("muted");
  updateGate();
}

/* ------------------------------------------------------------------ */
/* Live status: KPI strip + deployment table, straight from data.json  */
/* ------------------------------------------------------------------ */

function fmtInt(value) {
  if (value === null || value === undefined) return "—";
  return Number(value).toLocaleString("en-US");
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("en-GB", {
    year: "numeric", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  });
}

function renderStatus() {
  const s = state.snapshot;
  if (!s) return;

  // KPI cards — real numbers only. Zeros are real zeros.
  $("kpi-users").textContent = fmtInt(s.unique_user_dids);
  $("kpi-checks").textContent = fmtInt(s.total_checks);

  const total = Number(s.total_checks) || 0;
  const eligible = Number(s.eligible_checks) || 0;
  if (total > 0) {
    $("kpi-rate").textContent = `${((eligible / total) * 100).toFixed(1)}%`;
    $("kpi-rate-note").textContent = `${eligible} of ${total} eligible`;
  } else {
    $("kpi-rate").textContent = "—";
    $("kpi-rate-note").textContent = "no checks yet";
  }

  if (s.credits_consumed === null || s.credits_consumed === undefined) {
    $("kpi-credits").textContent = "—";
    $("kpi-credits-note").textContent = "not published yet";
  } else {
    $("kpi-credits").textContent = fmtInt(s.credits_consumed);
    $("kpi-credits-note").textContent = "credits consumed";
  }

  // Deployment table.
  $("deploy-contract").textContent = s.contract_name || "—";
  $("deploy-id").textContent =
    s.contract_id === null || s.contract_id === undefined
      ? "not assigned yet"
      : String(s.contract_id);
  if (s.vault_contract_id !== null && s.vault_contract_id !== undefined) {
    $("deploy-vault-row").hidden = false;
    $("deploy-vault-id").textContent = String(s.vault_contract_id);
  }
  $("deploy-version").textContent = s.contract_version || "—";
  $("deploy-status").textContent = s.status || "—";
  const agentDid = s.agent_did ? ` (${s.agent_did})` : "";
  $("deploy-agent").textContent = `${s.agent_name || "—"}${agentDid}`;
  $("deploy-tenant").textContent = s.tenant_did || "—";

  $("data-as-of").textContent = fmtTime(s.generated_at);

  // Wax seal follows the real status.
  const seal = $("seal");
  if (s.status === "live") {
    seal.classList.add("open");
    $("seal-word").textContent = "Open";
    $("seal-sub").textContent = "vault live";
    seal.setAttribute("aria-label", "Vault seal: open");
  } else {
    seal.classList.remove("open");
    $("seal-word").textContent = "Sealed";
    $("seal-sub").textContent = "vault closed";
    seal.setAttribute("aria-label", "Vault seal: closed");
  }
}

async function loadStatus() {
  try {
    const res = await fetch("data.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.snapshot = await res.json();
    renderStatus();
  } catch (err) {
    state.snapshotFailed = true;
    $("status-error").hidden = false;
    for (const id of ["kpi-users", "kpi-checks", "kpi-rate", "kpi-credits"]) {
      $(id).textContent = "—";
    }
    for (const id of ["deploy-contract", "deploy-id", "deploy-version", "deploy-status", "deploy-agent", "deploy-tenant"]) {
      $(id).textContent = "—";
    }
    $("data-as-of").textContent = "—";
    console.warn("SealDrop: could not load data.json:", err);
  }
  updateGate();
}

/* ------------------------------------------------------------------ */
/* Gating: the button only lives when the snapshot says "live"         */
/* ------------------------------------------------------------------ */

function updateGate() {
  const btn = $("seal-check");
  const banner = $("paused-banner");
  const note = $("gate-note");

  if (state.snapshotFailed) {
    btn.disabled = true;
    banner.hidden = true;
    note.textContent =
      "Checks are paused — the live status snapshot could not be loaded, so this page cannot confirm checks are running.";
    return;
  }
  if (!state.snapshot) {
    btn.disabled = true;
    note.textContent = "Checking live status…";
    return;
  }
  if (state.snapshot.status === "live") {
    btn.disabled = false;
    banner.hidden = true;
    note.textContent = state.sdkFailed
      ? "Status is live, but the browser SDK did not load — use the Node script below, or reload to retry the SDK."
      : "Status is live. Connect your wallet and show your ID to seal and check.";
    return;
  }
  btn.disabled = true;
  banner.hidden = false;
  note.textContent =
    `Checks are paused — status is “${state.snapshot.status}”. ` +
    "Your wallets are not stored. Nothing on this page is a result.";
}

/* ------------------------------------------------------------------ */
/* SDK: ESM CDN, dynamic import, honest fallback                       */
/* ------------------------------------------------------------------ */

async function loadSdk() {
  try {
    state.sdk = await import(SDK_URL);
    $("sdk-status").textContent =
      "Terminal 3 SDK loaded in this browser. Checks run through the SDK against the T3N testnet node.";
    updateGate();
  } catch (err) {
    state.sdkFailed = true;
    $("sdk-status").textContent =
      "Browser SDK unavailable here — the check runs via the Node tenant script (see repo README); " +
      "this page shows live contract status and setup steps.";
    console.warn("SealDrop: SDK import failed:", err);
    updateGate();
  }
}

/* ------------------------------------------------------------------ */
/* Wallet: MetaMask, BSC mainnet                                       */
/* ------------------------------------------------------------------ */

async function connectWallet() {
  clearError();
  const eth = window.ethereum;
  if (!eth) {
    showError("MetaMask is not installed in this browser. Install MetaMask to connect a wallet.");
    return;
  }
  try {
    const accounts = await eth.request({ method: "eth_requestAccounts" });
    if (!accounts || accounts.length === 0) {
      showError("No account was shared. Connect an account in MetaMask and try again.");
      return;
    }
    state.walletAddress = accounts[0];
    $("wallet-address").value = state.walletAddress;

    const chainId = await eth.request({ method: "eth_chainId" });
    if (chainId !== BSC_CHAIN_ID_HEX) {
      try {
        await eth.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: BSC_CHAIN_ID_HEX }],
        });
      } catch (switchErr) {
        if (switchErr && switchErr.code === 4902) {
          await eth.request({
            method: "wallet_addEthereumChain",
            params: [{
              chainId: BSC_CHAIN_ID_HEX,
              chainName: "BNB Smart Chain",
              nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
              rpcUrls: ["https://bsc-dataseed.binance.org"],
              blockExplorerUrls: ["https://bscscan.com"],
            }],
          });
        } else {
          throw switchErr;
        }
      }
    }
    $("wallet-note").textContent = `Connected on BSC mainnet (chain 56): ${state.walletAddress}`;
  } catch (err) {
    showError(`Wallet connection failed: ${err && err.message ? err.message : err}`);
  }
}

/* ------------------------------------------------------------------ */
/* DID: the user's own claim key -> SDK -> DID                         */
/* ------------------------------------------------------------------ */

async function deriveDid() {
  clearError();
  const key = $("claim-key").value.trim();
  if (!key) {
    showError("Paste your own T3N testnet claim key first — get a free one at terminal3.io/claim-page.");
    return;
  }
  if (!state.sdk) {
    showError(
      "Browser SDK unavailable here — the check runs via the Node tenant script (see repo README); " +
      "this page shows live contract status and setup steps.",
    );
    return;
  }
  if (!window.ethereum) {
    showError("MetaMask is not installed in this browser. The SDK signs through MetaMask.");
    return;
  }
  if (!state.walletAddress) {
    showError("Connect your wallet first — the SDK signs with the connected MetaMask account.");
    return;
  }

  // Session-only storage. Never persisted beyond this tab.
  sessionStorage.setItem(KEY_STORAGE, key);

  const btn = $("derive-did");
  btn.disabled = true;
  btn.textContent = "Showing your ID…";
  try {
    const sdk = state.sdk;
    sdk.setEnvironment("testnet");
    const wasmComponent = await sdk.loadWasmComponent();
    const address = sdk.eth_get_address(key);
    const t3n = new sdk.T3nClient({
      trustAnchor: await sdk.resolveTrustAnchor("testnet"),
      wasmComponent,
      handlers: { EthSign: sdk.metamask_sign(address, undefined, key) },
    });
    await t3n.handshake();
    const did = await t3n.authenticate(sdk.createEthAuthInput(address));
    state.t3n = t3n;
    state.tenantDid = did.value;
    $("did-value").textContent = state.tenantDid;
  } catch (err) {
    state.t3n = null;
    state.tenantDid = null;
    if (isContractInvalid(err)) {
      pauseWithBanner(`Contract execution was rejected by the node: ${err.message}`);
    } else {
      showError(`Could not show your ID: ${err && err.message ? err.message : err}`);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Show my ID";
  }
}

function forgetKey() {
  sessionStorage.removeItem(KEY_STORAGE);
  $("claim-key").value = "";
  $("did-value").textContent = "—";
  state.t3n = null;
  state.tenantDid = null;
  clearError();
}

/* ------------------------------------------------------------------ */
/* Seal & check: the real SDK flow, only when status is "live"         */
/* ------------------------------------------------------------------ */

function parseWallets() {
  const lines = $("wallets").value.split("\n").map((l) => l.trim()).filter(Boolean);
  const bad = lines.filter((a) => !/^0x[0-9a-fA-F]{40}$/.test(a));
  return { lines, bad };
}

async function sealAndCheck() {
  clearError();
  if (state.snapshot && state.snapshot.status !== "live") {
    pauseWithBanner();
    return;
  }
  if (!state.sdk) {
    showError(
      "Browser SDK unavailable here — the check runs via the Node tenant script (see repo README); " +
      "this page shows live contract status and setup steps.",
    );
    return;
  }
  if (!state.t3n || !state.tenantDid) {
    showError("Show your ID first — seal and check run as your DID.");
    return;
  }

  const { lines, bad } = parseWallets();
  if (lines.length === 0) {
    showError("Add at least one wallet address to seal (one per line).");
    return;
  }
  if (lines.length > 10) {
    showError("Seal at most 10 wallets.");
    return;
  }
  if (bad.length > 0) {
    showError(`These do not look like wallet addresses: ${bad.slice(0, 3).join(", ")}`);
    return;
  }

  const programIds = Object.keys(DEMO_PROGRAMS).filter(
    (id) => $(`prog-${id}`).checked,
  );
  if (programIds.length === 0) {
    showError("Pick at least one program to seal.");
    return;
  }
  const programId = $("program-to-check").value;
  if (!programIds.includes(programId)) {
    showError(`Program ${programId} is selected to check but not to seal — tick it above.`);
    return;
  }

  const sdk = state.sdk;
  const contractName = state.snapshot.contract_name;
  if (!contractName) {
    showError("The status snapshot has no contract name, so there is nothing to call.");
    return;
  }

  const btn = $("seal-check");
  btn.disabled = true;
  btn.textContent = "Sealing…";
  setResult("Sealing your wallets, then checking…");
  try {
    const version = await sdk.getContractVersion(sdk.getNodeUrl(), contractName);

    const programs = {};
    for (const id of programIds) programs[id] = DEMO_PROGRAMS[id];

    btn.textContent = "Sealing…";
    const stored = await state.t3n.executeAndDecode({
      contract_id: contractName,
      contract_version: version,
      function_name: "store",
      input: { wallets: lines, programs },
    });
    if (!stored || stored.stored !== true) {
      throw new Error(`Unexpected store reply: ${JSON.stringify(stored)}`);
    }

    btn.textContent = "Checking…";
    const result = await state.t3n.executeAndDecode({
      contract_id: contractName,
      contract_version: version,
      function_name: "check",
      input: { program_id: programId },
    });
    // Real result only: booleans back from the contract, nothing else.
    const answers = result && result.answers ? result.answers : result;
    setResult(`Check result for ${programId}: ${JSON.stringify(answers)}`);
  } catch (err) {
    if (isContractInvalid(err)) {
      pauseWithBanner(`Contract execution was rejected by the node: ${err.message}`);
    } else {
      showError(`Check failed: ${err && err.message ? err.message : err}`);
      setResult("No check has run yet. Nothing here is a result until a real check completes.");
      $("result").classList.add("muted");
    }
  } finally {
    btn.textContent = "Seal & check";
    updateGate();
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

$("connect-wallet").addEventListener("click", connectWallet);
$("derive-did").addEventListener("click", deriveDid);
$("clear-key").addEventListener("click", forgetKey);
$("seal-check").addEventListener("click", sealAndCheck);

// Restore a key kept for this tab only (sessionStorage clears on tab close).
const savedKey = sessionStorage.getItem(KEY_STORAGE);
if (savedKey) $("claim-key").value = savedKey;

loadStatus();
loadSdk();
