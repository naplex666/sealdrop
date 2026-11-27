# SealDrop — Private Airdrop Eligibility Agent

SealDrop checks whether your wallets qualify for an airdrop — without ever
showing your wallet list to anyone. Your wallets are sealed inside a
Terminal 3 (T3N) confidential-computing enclave. The agent asks "eligible?"
and gets back a yes or no. It never sees a wallet address, a balance, or
which wallet passed.

Built for the **Terminal 3 Build+Scale Agent Micro Grant** (DoraHacks,
$1,800 pool, deadline 24 Dec 2026).

## Status — honest, 27 Nov 2026

- Contract **v0.1.1 registered** on the T3N public testnet as contract id
  **1214** (vault walkthrough contract: **1213**). Unit tests pass
  (SealDrop 18/18, vault 11/11).
- **Execution is currently blocked by the platform, not by this code.**
  The testnet node rejects every contract execution with
  `contract_invalid`: both contracts import `wasi:*@0.2.6` (built with
  Rust 1.96.0) / `@0.2.12` (Rust 1.99.1), which the node does not provide.
  Registration, grants, funding, and the 403 negative control all work —
  only instantiation fails. Escalated in
  [Terminal-3/agent-vault-starter#3](https://github.com/Terminal-3/agent-vault-starter/issues/3).
  **No eligibility check has run yet; the dashboard shows real zeros,
  not sample data.**
- The web app and dashboard degrade gracefully: while execution is paused
  they show the paused status and never display fake results.

## How it works

| Function | Who may call it | What it does |
| - | - | - |
| `store` | The user, for themselves | Validates + seals `{ wallets, programs }` under the user's DID |
| `check` | The user, or an agent they granted | Reads public on-chain balances via the granted RPC hosts, answers one boolean |
| `forget` | The user, for themselves | Deletes the sealed record |

`store` and `forget` refuse delegated calls. `check` reads only the record
of `calling_user_did()` — on an agent's call, the customer who granted it.
The agent cannot name anyone else. Eligible when **any** sealed wallet
meets the threshold; which wallet passed is never revealed.

Programs are `native_balance` / `erc20_balance` rules on BSC or Base
(chain `bsc` / `base`). Public JSON-RPC only, no API key, no secrets map:
BSC → `https://bsc-dataseed.binance.org`, Base → `https://mainnet.base.org`.
A wallet address is public chain data — the privacy guarantee is about
**linkage**: the agent never learns the wallet list, the balances, or
which wallet passed, and the RPC node sees isolated per-address queries,
never the sealed set.

## Repo layout

- `sealdrop/` — the TEE contract (Rust, `wasm32-wasip2` component) + its
  README with the full record schema. `sealdrop.wasm` is the exact
  registered binary (sha256
  `245934fc0b32fa1e62dddd17c1d562ab33e30c5423bad5f4e524323b52511a81`).
- `sealdrop.ts` — tenant-side script: register / store / grant / check /
  fund / log (Node, `@terminal3/t3n-sdk`).
- `dashboard/` — traction dashboard page + `update-stats.ts` (reads the org
  activity log, writes `data.json`) + `data.json` (live snapshot).
- `docs/` — the user-facing web app (static, GitHub Pages serves `/docs`):
  connect MetaMask (BSC) → paste your own free T3N testnet claim key
  (session only) → your DID → seal wallets → check. Checks are gated on
  the live contract status in `docs/data.json`; while paused, the check
  button is disabled and the page says so.

## Tenant script (Node, from `my-t3n-app/`)

```bash
npm install
cp .env.example .env   # then put your own T3N_API_KEY in .env (never commit it)
npx tsx --env-file=.env sealdrop.ts --register           # register + create map
npx tsx --env-file=.env sealdrop.ts --fund-sealdrop-agent # 300 credits for the agent
npx tsx --env-file=.env sealdrop.ts --store               # seal your wallets (you)
npx tsx --env-file=.env sealdrop.ts --grant               # agent may call check
npx tsx --env-file=.env sealdrop.ts --grant-self          # your own direct checks may use RPC
npx tsx --env-file=.env sealdrop.ts --check                # agent asks demo-bnb
npx tsx --env-file=.env sealdrop.ts --log                  # activity log
npx tsx --env-file=.env dashboard/update-stats.ts         # refresh dashboard/data.json
```

## Build the contract

```bash
rustup target add wasm32-wasip2
cargo build --target wasm32-wasip2 --release   # → target/wasm32-wasip2/release/sealdrop.wasm
cargo test   # native unit tests for src/logic.rs
```

Do **not** rebuild with an older toolchain to chase the WASI version —
the platform answer is pending (issue #3 above). The current binary was
built with Rust 1.96.0 and imports `wasi:*@0.2.6`.

## Security / keys

No secrets in this repo. `.env` is git-ignored; every user claims their
own free testnet key at <https://www.terminal3.io/claim-page>. The demo
record (`sealdrop/examples/wallets-example.json`) uses a public demo
wallet — replace it with your own wallets before any real use.

## Why this fits the grant brief

- **Traction 80%** — adoption measured in credits consumed across unique
  DIDs, with this dashboard as public proof. The web app is built for real
  users (connect wallet → DID → check), not a demo video.
- **Visibility 20%** — X posts + Terminal 3 dev Telegram group, tagged
  `@terminal3io`.
