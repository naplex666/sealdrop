//! SealDrop — pure logic, no host calls.
//!
//! Everything in this module is unit-testable natively (`cargo test`).
//! It never sees a host value: validation, caller rules, JSON-RPC body
//! building/parsing and the yes/no evaluation live here. `lib.rs` only
//! wires these to the host interfaces.
//!
//! Privacy rule: this module returns booleans and error names only.
//! It never returns a wallet address, a balance, or any stored value.

use std::collections::BTreeMap;
use std::format;
use std::string::{String, ToString};
use std::vec::Vec;
use core::fmt;
use serde::{Deserialize, Serialize};

/// Maximum wallets a user may seal (keeps one `check` call bounded).
pub const MAX_WALLETS: usize = 10;
/// Maximum programs in one record.
pub const MAX_PROGRAMS: usize = 20;
/// Longest program id / label.
pub const MAX_PROGRAM_ID_LEN: usize = 64;
pub const MAX_LABEL_LEN: usize = 120;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealError {
    /// No DID was bound to this call.
    NoCaller,
    /// store/forget on a delegated (agent) call.
    DelegatedWrite,
    /// Input JSON is missing or malformed.
    BadInput,
    /// A named field failed validation (message names the field, never a value).
    InvalidField(&'static str),
    /// No record sealed for this caller yet.
    NoRecord,
    /// Stored record cannot be parsed (corrupt).
    CorruptRecord,
    /// The requested program is not in the sealed record.
    UnknownProgram,
    /// The upstream RPC call failed or answered badly.
    RpcFailed,
}

impl fmt::Display for SealError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = match self {
            SealError::NoCaller => "no caller did",
            SealError::DelegatedWrite => "delegated calls may not write",
            SealError::BadInput => "bad input",
            SealError::InvalidField(field) => field,
            SealError::NoRecord => "no record",
            SealError::CorruptRecord => "corrupt record",
            SealError::UnknownProgram => "unknown program",
            SealError::RpcFailed => "rpc failed",
        };
        f.write_str(s)
    }
}

impl From<SealError> for String {
    fn from(e: SealError) -> String {
        e.to_string()
    }
}

/// The chain a rule reads from. Only public RPCs, no API keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Chain {
    Bsc,
    Base,
}

impl Chain {
    /// Public JSON-RPC endpoint for this chain. No key needed.
    pub fn rpc_url(&self) -> &'static str {
        match self {
            Chain::Bsc => "https://bsc-dataseed.binance.org",
            Chain::Base => "https://mainnet.base.org",
        }
    }

    /// Host name the calling user's grant must allow for this chain.
    pub fn rpc_host(&self) -> &'static str {
        match self {
            Chain::Bsc => "bsc-dataseed.binance.org",
            Chain::Base => "mainnet.base.org",
        }
    }
}

/// What a rule measures. Both read public on-chain state only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleKind {
    /// Native coin balance (BNB on BSC, ETH on Base), in wei.
    NativeBalance,
    /// ERC-20 `balanceOf(wallet)`, in the token's smallest unit.
    Erc20Balance,
}

/// One eligibility program, sealed by the user with their wallets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProgramRule {
    pub chain: Chain,
    pub kind: RuleKind,
    /// ERC-20 contract address. Required for `erc20_balance`, forbidden otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// Minimum balance, decimal string in the smallest unit (wei / token base unit).
    pub min_balance: String,
    /// Human-readable name shown in the dashboard. Optional, never returned to the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// The sealed record: the user's wallets plus the programs to check them
/// against. The agent never sees this — it only gets booleans back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SealRecord {
    pub wallets: Vec<String>,
    pub programs: BTreeMap<String, ProgramRule>,
}

/// The `check` input: exactly one program id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckInput {
    pub program_id: String,
}

/// `0x` + 40 hex chars. Case is ignored — the address is validated, and
/// the RPC call uses the lowercased hex digits.
pub fn is_valid_address(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 42
        && b[0] == b'0'
        && (b[1] == b'x' || b[1] == b'X')
        && b[2..].iter().all(|c| c.is_ascii_hexdigit())
}

fn is_valid_program_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_PROGRAM_ID_LEN
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_')
}

/// Parse a `0x`-prefixed hex integer into u128, saturating at u128::MAX
/// when the value is wider than 16 bytes (larger than any threshold).
pub fn parse_hex_u128(s: &str) -> Result<u128, SealError> {
    let hex = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")).ok_or(SealError::BadInput)?;
    if hex.is_empty() || !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(SealError::BadInput);
    }
    if hex.len() > 32 {
        return Ok(u128::MAX);
    }
    u128::from_str_radix(hex, 16).map_err(|_| SealError::BadInput)
}

/// Parse a decimal string into u128.
pub fn parse_decimal_u128(s: &str) -> Result<u128, SealError> {
    if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) {
        return Err(SealError::BadInput);
    }
    s.parse::<u128>().map_err(|_| SealError::BadInput)
}

/// Validate a sealed record. Errors name the field, never the value.
pub fn validate_record(record: &SealRecord) -> Result<(), SealError> {
    if record.wallets.is_empty() || record.wallets.len() > MAX_WALLETS {
        return Err(SealError::InvalidField("wallets: 1..=10 required"));
    }
    for w in &record.wallets {
        if !is_valid_address(w) {
            return Err(SealError::InvalidField("wallets: bad address"));
        }
    }
    if record.programs.is_empty() || record.programs.len() > MAX_PROGRAMS {
        return Err(SealError::InvalidField("programs: 1..=20 required"));
    }
    for (id, rule) in &record.programs {
        if !is_valid_program_id(id) {
            return Err(SealError::InvalidField("programs: bad program id"));
        }
        let min = parse_decimal_u128(&rule.min_balance).map_err(|_| SealError::InvalidField("programs: bad min_balance"))?;
        if min == 0 {
            return Err(SealError::InvalidField("programs: min_balance must be > 0"));
        }
        match rule.kind {
            RuleKind::NativeBalance => {
                if rule.token.is_some() {
                    return Err(SealError::InvalidField("programs: token only for erc20_balance"));
                }
            }
            RuleKind::Erc20Balance => match &rule.token {
                Some(t) if is_valid_address(t) => {}
                _ => return Err(SealError::InvalidField("programs: bad token")),
            },
        }
        if let Some(label) = &rule.label {
            if label.len() > MAX_LABEL_LEN {
                return Err(SealError::InvalidField("programs: label too long"));
            }
        }
    }
    Ok(())
}

/// Parse + validate the `store` input bytes into a record.
pub fn parse_record(input: &[u8]) -> Result<SealRecord, SealError> {
    let record: SealRecord = serde_json::from_slice(input).map_err(|_| SealError::BadInput)?;
    validate_record(&record)?;
    Ok(record)
}

/// Parse the `check` input bytes.
pub fn parse_check_input(input: &[u8]) -> Result<CheckInput, SealError> {
    let parsed: CheckInput = serde_json::from_slice(input).map_err(|_| SealError::BadInput)?;
    if !is_valid_program_id(&parsed.program_id) {
        return Err(SealError::InvalidField("program_id"));
    }
    Ok(parsed)
}

/// Key a record by the caller's DID. `store`/`forget` refuse delegated
/// calls: only the user writes their own row.
pub fn self_only_key(calling: Option<&[u8]>, delegated: bool) -> Result<String, SealError> {
    if delegated {
        return Err(SealError::DelegatedWrite);
    }
    subject_key(calling)
}

/// Key for the subject of a call — on an agent's call, the customer who
/// granted it. The agent cannot name anyone else.
pub fn subject_key(calling: Option<&[u8]>) -> Result<String, SealError> {
    match calling {
        Some(did) if !did.is_empty() => Ok(hex_key(did)),
        _ => Err(SealError::NoCaller),
    }
}

/// Hex-encode raw DID bytes, exactly as the docs build `z:<tid>:` paths.
pub fn hex_key(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Build the JSON-RPC request body for one wallet balance read.
/// Native: `eth_getBalance`. ERC-20: `eth_call` with
/// `balanceOf(address)` calldata (`0x70a08231` + 24 zero bytes + address).
pub fn build_balance_body(rule: &ProgramRule, wallet: &str) -> Result<Vec<u8>, SealError> {
    if !is_valid_address(wallet) {
        return Err(SealError::InvalidField("wallets: bad address"));
    }
    let addr = wallet[2..].to_lowercase();
    let (method, params) = match rule.kind {
        RuleKind::NativeBalance => (
            "eth_getBalance",
            serde_json::json!([wallet, "latest"]),
        ),
        RuleKind::Erc20Balance => {
            let token = rule.token.as_ref().ok_or(SealError::InvalidField("programs: bad token"))?;
            let mut data = String::from("0x70a08231");
            data.push_str("000000000000000000000000");
            data.push_str(&addr);
            (
                "eth_call",
                serde_json::json!([{ "to": token, "data": data }, "latest"]),
            )
        }
    };
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
        "id": 1,
    });
    serde_json::to_vec(&body).map_err(|_| SealError::BadInput)
}

/// Parse an RPC response body into a balance. An upstream `"error"` or a
/// missing/malformed `"result"` is `RpcFailed` — the raw body is never
/// surfaced, so no value can leak through an error.
pub fn parse_rpc_result(payload: &[u8]) -> Result<u128, SealError> {
    let v: serde_json::Value = serde_json::from_slice(payload).map_err(|_| SealError::RpcFailed)?;
    if v.get("error").is_some() {
        return Err(SealError::RpcFailed);
    }
    match v.get("result").and_then(|r| r.as_str()) {
        Some(hex) => parse_hex_u128(hex).map_err(|_| SealError::RpcFailed),
        None => Err(SealError::RpcFailed),
    }
}

/// The yes/no answer: eligible when ANY sealed wallet meets the threshold.
/// Which wallet passed is never revealed.
pub fn eligible(balances: &[u128], min: u128) -> bool {
    balances.iter().any(|b| *b >= min)
}
