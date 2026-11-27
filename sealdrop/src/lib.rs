//! SealDrop — private airdrop-eligibility agent (TEE contract).
//!
//! A user seals their wallet list + eligibility programs in the enclave.
//! The granted agent asks yes/no per program and gets booleans back.
//! It never sees a wallet address, a balance, or which wallet passed.
//!
//! Functions:
//!   store  — the user, for themselves. Refused on a delegated call.
//!   check  — the user, or an agent they granted. Reads public on-chain
//!            balances through the user's granted RPC hosts and answers
//!            one boolean per program asked.
//!   forget — the user, for themselves. Deletes the sealed record.
//!
//! The pure logic lives in `logic.rs` (unit-tested natively); this file
//! only wires it to the host interfaces.
//!
//! NOTE: this crate links std (wasm32-wasip2 provides it — that is where
//! the `wasi:*` imports in the built component come from). The `alloc`
//! features on the dependencies only keep the dependency tree small.

pub mod logic;

#[cfg(target_arch = "wasm32")]
mod guest {
    wit_bindgen::generate!({
        world: "sealdrop",
        path: "wit",
        generate_all,
    });

    use std::format;
    use std::string::{String, ToString};
    use std::vec::Vec;
    use exports::z::sealdrop::contracts::{GenericInput, Guest};
    use host::interfaces::{http, kv_store, logging};
    use host::tenant::tenant_context;
    use serde_json::json;

    use crate::logic;

    /// kv-store calls take the FULL map name: z:<hex tenant DID>:sealdrop.
    fn seal_map() -> String {
        format!("z:{}:sealdrop", logic::hex_key(&tenant_context::tenant_did()))
    }

    fn input(req: &GenericInput) -> Result<Vec<u8>, String> {
        req.input.clone().ok_or_else(|| "missing input".to_string())
    }

    fn reply(value: serde_json::Value) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&value).map_err(|e| e.to_string())
    }

    fn format_http_error(e: http::HttpError) -> String {
        match e {
            http::HttpError::EgressDenied(host) => format!("egress denied for host {host}"),
            http::HttpError::PlaceholderDenied(marker) => {
                format!("placeholder not permitted: {marker}")
            }
            http::HttpError::PlaceholderUnknown(field) => {
                format!("user profile missing field: {field}")
            }
            http::HttpError::PlaceholderNoUserContext => {
                "no user context bound for placeholder resolution".to_string()
            }
            http::HttpError::UpstreamError(reason) => format!("upstream: {reason}"),
        }
    }

    /// One public RPC balance read. Never includes a secret; the wallet
    /// address is public chain data, and the caller never learns it.
    fn read_balance(rule: &logic::ProgramRule, wallet: &str) -> Result<u128, String> {
        let body = logic::build_balance_body(rule, wallet).map_err(|e| e.to_string())?;
        let resp = http::call(&http::Request {
            method: http::Verb::Post,
            url: rule.chain.rpc_url().to_string(),
            headers: Some(Vec::from([(
                "Content-Type".to_string(),
                "application/json".to_string(),
            )])),
            payload: Some(body),
        })
        .map_err(format_http_error)?;
        if resp.code != 200 {
            return Err("rpc failed".to_string());
        }
        logic::parse_rpc_result(&resp.payload).map_err(|e| e.to_string())
    }

    struct Component;

    impl Guest for Component {
        fn store(req: GenericInput) -> Result<Vec<u8>, String> {
            // Refused on a delegated call: only the user writes their own row.
            let key = logic::self_only_key(
                tenant_context::calling_user_did().as_deref(),
                tenant_context::is_delegated(),
            )
            .map_err(|e| e.to_string())?;

            let record = logic::parse_record(&input(&req)?).map_err(|e| e.to_string())?;
            let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;

            kv_store::put(&seal_map(), &key, &bytes)?;
            logging::info("store: sealdrop record saved")?; // never log a value
            reply(json!({ "stored": true, "custom": { "sealdrop_op": "store" } }))
        }

        fn check(req: GenericInput) -> Result<Vec<u8>, String> {
            // The record of whoever is being acted for — on an agent's call,
            // the customer who granted it. The agent cannot name anyone else.
            let key = logic::subject_key(tenant_context::calling_user_did().as_deref())
                .map_err(|e| e.to_string())?;
            let asked = logic::parse_check_input(&input(&req)?).map_err(|e| e.to_string())?;

            let bytes = kv_store::get(&seal_map(), &key)?
                .ok_or_else(|| logic::SealError::NoRecord.to_string())?;
            let record: logic::SealRecord = serde_json::from_slice(&bytes)
                .map_err(|_| logic::SealError::CorruptRecord.to_string())?;
            let rule = record
                .programs
                .get(&asked.program_id)
                .ok_or_else(|| logic::SealError::UnknownProgram.to_string())?;
            let min = logic::parse_decimal_u128(&rule.min_balance)
                .map_err(|_| logic::SealError::InvalidField("programs: bad min_balance").to_string())?;

            // Eligible when ANY sealed wallet meets the threshold.
            // Which wallet passed is never revealed.
            let mut balances = Vec::new();
            for wallet in &record.wallets {
                match read_balance(rule, wallet) {
                    Ok(balance) => balances.push(balance),
                    Err(e) => return Err(e),
                }
                if logic::eligible(&balances, min) {
                    break;
                }
            }
            let answer = logic::eligible(&balances, min);

            let mut answers = serde_json::Map::new();
            answers.insert(asked.program_id.clone(), serde_json::Value::Bool(answer));

            reply(json!({
                "answers": answers,
                // Lifted off the response by the node and stored as labels
                // on this call's activity-log entry.
                "custom": { "sealdrop_op": "check", "eligible": answer.to_string() },
            }))
        }

        fn forget(_req: GenericInput) -> Result<Vec<u8>, String> {
            let key = logic::self_only_key(
                tenant_context::calling_user_did().as_deref(),
                tenant_context::is_delegated(),
            )
            .map_err(|e| e.to_string())?;

            let deleted = kv_store::delete(&seal_map(), &key)?;
            logging::info("forget: sealdrop record deleted")?;
            reply(json!({ "deleted": deleted, "custom": { "sealdrop_op": "forget" } }))
        }
    }

    export!(Component);
}
