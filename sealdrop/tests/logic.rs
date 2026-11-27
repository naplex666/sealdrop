//! Native unit tests for SealDrop logic (`cargo test`).
//! No host, no network — pure functions only.

use sealdrop::logic::*;
use std::collections::BTreeMap;

fn demo_record() -> SealRecord {
    let mut programs = BTreeMap::new();
    programs.insert(
        "demo-bnb".to_string(),
        ProgramRule {
            chain: Chain::Bsc,
            kind: RuleKind::NativeBalance,
            token: None,
            min_balance: "1000000000000000".to_string(), // 0.001 BNB
            label: Some("Demo: holds >= 0.001 BNB on BSC".to_string()),
        },
    );
    programs.insert(
        "demo-usdt".to_string(),
        ProgramRule {
            chain: Chain::Bsc,
            kind: RuleKind::Erc20Balance,
            token: Some("0x55d398326f99059fF775485246999027B3197955".to_string()),
            min_balance: "1000000".to_string(), // 1 USDT
            label: None,
        },
    );
    SealRecord {
        wallets: vec!["0xE1F0379D23542E54e387d28811490a9bD8b33772".to_string()],
        programs,
    }
}

#[test]
fn valid_record_passes() {
    assert!(validate_record(&demo_record()).is_ok());
}

#[test]
fn bad_wallet_address_rejected() {
    let mut r = demo_record();
    r.wallets[0] = "not-an-address".to_string();
    assert!(validate_record(&r).is_err());
    r.wallets[0] = "0x1234".to_string();
    assert!(validate_record(&r).is_err());
}

#[test]
fn empty_wallets_rejected() {
    let mut r = demo_record();
    r.wallets.clear();
    assert!(validate_record(&r).is_err());
}

#[test]
fn zero_min_balance_rejected() {
    let mut r = demo_record();
    r.programs.get_mut("demo-bnb").unwrap().min_balance = "0".to_string();
    assert!(validate_record(&r).is_err());
}

#[test]
fn erc20_without_token_rejected() {
    let mut r = demo_record();
    r.programs.get_mut("demo-usdt").unwrap().token = None;
    assert!(validate_record(&r).is_err());
}

#[test]
fn native_with_token_rejected() {
    let mut r = demo_record();
    r.programs.get_mut("demo-bnb").unwrap().token =
        Some("0x55d398326f99059fF775485246999027B3197955".to_string());
    assert!(validate_record(&r).is_err());
}

#[test]
fn bad_program_id_rejected() {
    let mut r = demo_record();
    let rule = r.programs.remove("demo-bnb").unwrap();
    r.programs.insert("Demo BNB!".to_string(), rule);
    assert!(validate_record(&r).is_err());
}

#[test]
fn parse_record_roundtrip() {
    let json = serde_json::to_vec(&demo_record()).unwrap();
    let back = parse_record(&json).unwrap();
    assert_eq!(back, demo_record());
}

#[test]
fn parse_record_rejects_unknown_fields() {
    let json = br#"{"wallets":["0xE1F0379D23542E54e387d28811490a9bD8b33772"],"programs":{},"evil":1}"#;
    assert!(parse_record(json).is_err());
}

#[test]
fn check_input_parses() {
    let input = parse_check_input(br#"{"program_id":"demo-bnb"}"#).unwrap();
    assert_eq!(input.program_id, "demo-bnb");
    assert!(parse_check_input(br#"{"program_id":"Bad Id!"}"#).is_err());
    assert!(parse_check_input(br#"{}"#).is_err());
}

#[test]
fn address_validation() {
    assert!(is_valid_address("0xE1F0379D23542E54e387d28811490a9bD8b33772"));
    assert!(is_valid_address("0xe1f0379d23542e54e387d28811490a9bd8b33772"));
    assert!(!is_valid_address("E1F0379D23542E54e387d28811490a9bD8b33772"));
    assert!(!is_valid_address("0xE1F0379D23542E54e387d28811490a9bD8b3377"));
    assert!(!is_valid_address("0xZZF0379D23542E54e387d28811490a9bD8b33772"));
}

#[test]
fn hex_u128_parsing() {
    assert_eq!(parse_hex_u128("0x0").unwrap(), 0);
    assert_eq!(parse_hex_u128("0x38d7ea4c68000").unwrap(), 1_000_000_000_000_000);
    assert_eq!(parse_hex_u128("0x38D7EA4C68000").unwrap(), 1_000_000_000_000_000);
    // Wider than 16 bytes saturates instead of erroring.
    assert_eq!(
        parse_hex_u128("0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff").unwrap(),
        u128::MAX
    );
    assert!(parse_hex_u128("1234").is_err()); // missing 0x
    assert!(parse_hex_u128("0xzz").is_err());
}

#[test]
fn native_balance_body() {
    let rule = demo_record().programs.remove("demo-bnb").unwrap();
    let body = build_balance_body(&rule, "0xE1F0379D23542E54e387d28811490a9bD8b33772").unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["jsonrpc"], "2.0");
    assert_eq!(v["method"], "eth_getBalance");
    assert_eq!(v["params"][0], "0xE1F0379D23542E54e387d28811490a9bD8b33772");
    assert_eq!(v["params"][1], "latest");
}

#[test]
fn erc20_balance_body_has_balance_of_calldata() {
    let rule = demo_record().programs.remove("demo-usdt").unwrap();
    let body = build_balance_body(&rule, "0xE1F0379D23542E54e387d28811490a9bD8b33772").unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["method"], "eth_call");
    let data = v["params"][0]["data"].as_str().unwrap();
    assert_eq!(
        data,
        "0x70a08231000000000000000000000000e1f0379d23542e54e387d28811490a9bd8b33772"
    );
    assert_eq!(
        v["params"][0]["to"],
        "0x55d398326f99059fF775485246999027B3197955"
    );
}

#[test]
fn rpc_result_parsing() {
    assert_eq!(
        parse_rpc_result(br#"{"jsonrpc":"2.0","id":1,"result":"0x38d7ea4c68000"}"#).unwrap(),
        1_000_000_000_000_000
    );
    assert_eq!(parse_rpc_result(br#"{"jsonrpc":"2.0","id":1,"result":"0x0"}"#).unwrap(), 0);
    // Upstream error / missing result never leaks the body.
    assert!(parse_rpc_result(br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"nope"}}"#).is_err());
    assert!(parse_rpc_result(br#"{"jsonrpc":"2.0","id":1}"#).is_err());
    assert!(parse_rpc_result(b"not json").is_err());
}

#[test]
fn eligibility_is_any_wallet() {
    assert!(eligible(&[0, 5], 5));
    assert!(!eligible(&[0, 4], 5));
    assert!(!eligible(&[], 1));
}

#[test]
fn caller_key_rules() {
    // Self-only: delegated store/forget refused.
    assert!(self_only_key(Some(b"did-bytes"), true).is_err());
    assert!(self_only_key(None, false).is_err());
    assert!(self_only_key(Some(b""), false).is_err());
    assert_eq!(
        self_only_key(Some(b"did-bytes"), false).unwrap(),
        "6469642d6279746573"
    );
    // Subject key: any caller with a DID, delegated or not.
    assert!(subject_key(Some(b"abc")).is_ok());
    assert_eq!(subject_key(Some(b"abc")).unwrap(), "616263");
}

#[test]
fn rpc_urls_are_public_no_key() {
    assert_eq!(Chain::Bsc.rpc_url(), "https://bsc-dataseed.binance.org");
    assert_eq!(Chain::Base.rpc_url(), "https://mainnet.base.org");
    assert_eq!(Chain::Bsc.rpc_host(), "bsc-dataseed.binance.org");
    assert_eq!(Chain::Base.rpc_host(), "mainnet.base.org");
}
