# SealDrop — Private Airdrop Eligibility Agent (TEE contract)

A user seals their wallet list + eligibility programs inside a Terminal 3
enclave. The granted agent asks yes/no per program and gets booleans back.
It never sees a wallet address, a balance, or which wallet passed.

## Functions

| Function | Who may call it | What it does |
| - | - | - |
| `store` | The user, for themselves | Validates + seals `{ wallets, programs }` under the user's DID |
| `check` | The user, or an agent they granted | Reads public on-chain balances via the granted RPC hosts, answers one boolean |
| `forget` | The user, for themselves | Deletes the sealed record |

`store` and `forget` refuse delegated calls. `check` reads only the
record of `calling_user_did()` — on an agent's call, the customer who
granted it. The agent cannot name anyone else.

## Record schema (`store` input)

```json
{
  "wallets": ["0xE1F0379D23542E54e387d28811490a9bD8b33772"],
  "programs": {
    "demo-bnb": {
      "chain": "bsc",
      "kind": "native_balance",
      "min_balance": "1000000000000000",
      "label": "Demo: holds >= 0.001 BNB on BSC"
    },
    "demo-usdt": {
      "chain": "bsc",
      "kind": "erc20_balance",
      "token": "0x55d398326f99059fF775485246999027B3197955",
      "min_balance": "1000000",
      "label": "Demo: holds >= 1 USDT on BSC"
    }
  }
}
```

Rules: 1–10 wallets (each `0x` + 40 hex), 1–20 programs, program id
`[a-z0-9_-]{1,64}`, `chain` is `bsc` or `base`, `kind` is
`native_balance` or `erc20_balance`, `min_balance` is a decimal string
in the smallest unit and must be > 0, `token` is required only for
`erc20_balance`. Unknown fields are rejected.

## `check` input / output

Input: `{ "program_id": "demo-bnb" }`

Output: `{ "answers": { "demo-bnb": true } }` — booleans only.
Eligible when **any** sealed wallet meets the threshold; which wallet
passed is never revealed. The node also lifts
`custom: { "sealdrop_op": "check", "eligible": "true" }` into the
activity-log entry (used by the traction dashboard).

## How `check` reads the chain

Public JSON-RPC only, no API key, no secrets map:

- BSC → `https://bsc-dataseed.binance.org`
- Base → `https://mainnet.base.org`

Native: `eth_getBalance`. ERC-20: `eth_call` with
`balanceOf(address)` calldata. The calling user's grant must list the
RPC host in `allowed_hosts` (see `../sealdrop.ts --grant`); otherwise
the call fails with `host/http.egress_denied`. A wallet address is
public chain data — the privacy guarantee is about **linkage**: the
agent never learns the wallet list, the balances, or which wallet
passed, and the RPC node sees isolated per-address queries, never the
sealed set.

## World / capabilities

World `sealdrop` (`tenant-http-placeholders`): imports
`host:tenant/tenant-context@2.0.0`,
`host:interfaces/logging@2.4.0`, `host:interfaces/kv-store@2.4.0`,
`host:interfaces/http@2.4.0`,
`host:interfaces/http-with-placeholders@2.4.0`. The `wit/deps/`
interface files are hand-authored from the official docs
(docs.terminal3.io) — see the header comment in each file. They were
**not** copied from any starter repo.

## Build

```bash
rustup target add wasm32-wasip2
cargo build --target wasm32-wasip2 --release
# → target/wasm32-wasip2/release/sealdrop.wasm
cargo test   # native unit tests for src/logic.rs
```

## Register + use (from `my-t3n-app/`)

```bash
npx tsx --env-file=.env sealdrop.ts --register           # register + create map
npx tsx --env-file=.env sealdrop.ts --fund-sealdrop-agent # 300 credits for the agent
npx tsx --env-file=.env sealdrop.ts --store               # seal your wallets (you)
npx tsx --env-file=.env sealdrop.ts --grant               # agent may call check
npx tsx --env-file=.env sealdrop.ts --grant-self          # your own direct checks may use RPC
npx tsx --env-file=.env sealdrop.ts --check                # agent asks demo-bnb
npx tsx --env-file=.env sealdrop.ts --log                  # activity log
```

Contract tail `sealdrop` → `z:<tid>:sealdrop`; map tail `sealdrop` →
`z:<tid>:sealdrop` (private, only this contract id reads/writes).
Version `0.1.1` — raise it to register a new build. The registered binary
(`sealdrop.wasm`) was built with Rust 1.96.0 and imports `wasi:*@0.2.6`;
the testnet node currently rejects execution (`contract_invalid`, WASI
mismatch — see Terminal-3/agent-vault-starter issue #3). Do not rebuild
with an older toolchain to chase the WASI version until the platform
answers.
