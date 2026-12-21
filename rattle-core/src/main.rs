//! Command-line front end for the Rattle-dialect browser core.
//!
//! Usage:
//!   rattle-browser-core resolve "<omnibox text>"   -> one TSV record
//!   rattle-browser-core batch                      -> one record per stdin line
//!   rattle-browser-core self-test                  -> exit 0 when tests pass
//!
//! Sync contract: everything between the `rattle-sync:begin` and
//! `rattle-sync:end` markers is copied into `rattle-core/rattle/src/main.rt`
//! by `chrome-clone/scripts/sync-rattle.mjs`, with `mod core;` rewritten to a
//! `use rattle_browser_core::{..};` import and `core::` paths unqualified.

// <rattle-sync:begin>
mod core;

use std::io::{self, BufRead, Write};

fn print_usage() {
    eprintln!("usage: rattle-browser-core resolve <text> | batch | self-test");
}

fn run_self_test() -> i32 {
    let checks: Vec<(&str, &str, &str)> = vec![
        ("", "internal", "rattle://newtab/"),
        ("chrome://history", "internal", "rattle://history/"),
        ("example.com", "url", "https://example.com"),
        ("hello world", "search", "https://www.google.com/search?q=hello%20world"),
    ];
    for (input, kind, url) in checks {
        let r = core::resolve_input(input);
        if r.kind.as_str() != kind || r.url != url {
            eprintln!("self-test failed for {:?}: got {} {}", input, r.kind.as_str(), r.url);
            return 1;
        }
    }
    println!("ok");
    0
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        print_usage();
        std::process::exit(2);
    }
    match args[1].as_str() {
        "resolve" => {
            let input = args[2..].join(" ");
            println!("{}", core::format_protocol(&core::resolve_input(&input)));
        }
        "batch" => {
            let stdin = io::stdin();
            let stdout = io::stdout();
            let mut out = io::BufWriter::new(stdout.lock());
            for line in stdin.lock().lines() {
                let line = match line {
                    Ok(value) => value,
                    Err(_) => break,
                };
                let input = core::unescape_field(&line);
                let _ = writeln!(out, "{}", core::format_protocol(&core::resolve_input(&input)));
            }
            let _ = out.flush();
        }
        "self-test" => {
            let code = run_self_test();
            std::process::exit(code);
        }
        _ => {
            print_usage();
            std::process::exit(2);
        }
    }
}
// <rattle-sync:end>
