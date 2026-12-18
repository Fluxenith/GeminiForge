//! What coding work costs Gemini in tool calls and in characters sent back.
//!
//! Not a test of right and wrong: it prints a table, so the same tasks can be
//! measured before and after a change. Run it with
//!
//!     cargo test --test bench_coding -- --ignored --nocapture
//!
//! `GF_BENCH_OUT=<file>` also writes the rows as JSON. It needs cargo and
//! python with pytest on this computer, and only runs on Windows (the commands
//! are PowerShell).
//!
//! Each task is done the way it can be done with the plain tools ("steps"),
//! and the way the one-call options do it ("one call"). A server without
//! those options shows "n/a" there.
#![cfg(windows)]

mod common;

use common::{backup_id, call, serial, show, TempDir};
use geminiforge::{backups, mcp};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

struct Row {
    task: String,
    way: &'static str,
    calls: usize,
    chars: usize,
    /// what of the needed text came back, or whether the task ended right
    kept: String,
    ms: u128,
}

/// `GF_BENCH_DUMP=<folder>` keeps what each task returned, to read it.
fn dump(task: &str, way: &str, text: &str) {
    if let Some(dir) = std::env::var_os("GF_BENCH_DUMP").filter(|d| !d.is_empty()) {
        let name: String = format!("{task} ({way}).txt").chars().map(|c| if c.is_alphanumeric() || " ().-_,".contains(c) { c } else { '_' }).collect();
        let _ = fs::create_dir_all(&dir);
        let _ = fs::write(Path::new(&dir).join(name), text);
    }
}

fn chars(s: &str) -> usize {
    s.chars().count()
}

fn kept(text: &str, needed: &[&str]) -> String {
    let n = needed.iter().filter(|s| text.contains(**s)).count();
    format!("{n}/{}", needed.len())
}

/// run, and job_status until the command has ended: (calls, all the text returned).
fn run_to_end(command: &str, extra: Value) -> (usize, String) {
    let mut args = json!({ "command": command, "timeout": 600 });
    for (k, v) in extra.as_object().cloned().unwrap_or_default() {
        args[k] = v;
    }
    let mut calls = 1;
    let mut text = call("run", args).unwrap();
    let mut all = text.clone();
    while text.contains("is still running in the background (job ") || text.contains(" running for ") {
        let id: i64 = text
            .split("[job ")
            .nth(1)
            .and_then(|s| s.split_whitespace().next())
            .and_then(|s| s.parse().ok())
            .expect("job id");
        text = call("job_status", json!({ "id": id, "seconds": 30 })).unwrap();
        calls += 1;
        all = format!("{all}\n{text}");
    }
    (calls, all)
}

const CARGO: &str = "$env:PATH = \"$env:USERPROFILE\\.cargo\\bin;$env:PATH\"; ";

/// A crate with 400 tests; with GF_FAIL set two of them fail.
fn noisy_crate(dir: &Path) {
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(dir.join("Cargo.toml"), "[package]\nname = \"noisy\"\nversion = \"0.1.0\"\nedition = \"2021\"\n").unwrap();
    let topics = ["parses_header_fields", "keeps_order_of_entries", "rejects_empty_input", "rounds_half_to_even", "merges_overlapping_ranges"];
    let mut src = String::from("pub fn half(x: i64) -> i64 {\n    x / 2\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n");
    for i in 1..=400 {
        let name = format!("case_{i:04}_{}", topics[i % topics.len()]);
        let body = match i {
            137 => "if std::env::var(\"GF_FAIL\").is_ok() {\n            assert_eq!(half(5), 3, \"half of 5 rounds up\");\n        }".to_string(),
            291 => "if std::env::var(\"GF_FAIL\").is_ok() {\n            let found: Option<i64> = [2, 4, 6].iter().copied().find(|v| *v == half(7));\n            found.expect(\"half of 7 is in the table\");\n        }".to_string(),
            _ => format!("assert_eq!(half({}), {});", i * 2, i),
        };
        src.push_str(&format!("    #[test]\n    fn {name}() {{\n        {body}\n    }}\n\n"));
    }
    src.push_str("}\n");
    fs::write(dir.join("src").join("lib.rs"), src).unwrap();
}

/// 150 pytest tests, three of them failing.
fn noisy_pytest(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join("shop.py"), "def total(prices, tax=0.05):\n    return round(sum(prices) * (1 + tax), 2)\n\n\ndef label(name, qty):\n    return f\"{qty} x {name}\"\n").unwrap();
    let mut src = String::from("from shop import total, label\n\n");
    for i in 1..=150 {
        let body = match i {
            41 => "    assert total([10, 20, 30]) == 60.0\n".to_string(),
            88 => "    assert label(\"apple\", 3) == \"3 apples\"\n".to_string(),
            123 => "    prices = {\"tea\": 4.5}\n    assert total([prices[\"coffee\"]]) == 4.73\n".to_string(),
            _ => format!("    assert total([{i}], tax=0) == {i}\n"),
        };
        src.push_str(&format!("def test_order_{i:03}_is_priced():\n{body}\n\n"));
    }
    fs::write(dir.join("test_shop.py"), src).unwrap();
}

/// A build script's output: coloured progress lines, with the one error in the middle.
fn noisy_build(dir: &Path) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    let script = dir.join("build.ps1");
    fs::write(
        &script,
        "$e = [char]27\n\
         1..320 | ForEach-Object { \"$e[36mDownloading$e[0m package-$_ v1.$_.0 ($($_ * 7) KB)\" }\n\
         \"$e[31merror$e[0m TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\"\n\
         \"  at src/app/main.ts:42:17\"\n\
         1..320 | ForEach-Object { \"$e[32m$([char]0x2713)$e[0m built module $_ in $($_ % 90 + 10) ms\" }\n\
         \"Build failed with 1 error\"\n\
         exit 1\n",
    )
    .unwrap();
    script
}

/// The line a function ends on, by counting braces from the line it starts on.
fn end_line(lines: &[&str], start: usize) -> usize {
    let mut depth = 0i64;
    let mut opened = false;
    for (i, line) in lines.iter().enumerate().skip(start - 1) {
        for c in line.chars() {
            match c {
                '{' => {
                    depth += 1;
                    opened = true;
                }
                '}' => depth -= 1,
                _ => {}
            }
        }
        if opened && depth <= 0 {
            return i + 1;
        }
    }
    lines.len()
}

fn timed<T>(f: impl FnOnce() -> T) -> (T, u128) {
    let t = Instant::now();
    let out = f();
    (out, t.elapsed().as_millis())
}

/// `call`, or None from a server that does not know the arguments.
fn try_call(name: &str, args: Value) -> Option<String> {
    match call(name, args) {
        Ok(text) => Some(text),
        Err(e) => {
            let msg = e.http_message();
            assert!(msg.contains("unexpected keyword argument"), "{name}: {msg}");
            None
        }
    }
}

fn na(task: &str) -> Row {
    Row { task: task.to_string(), way: "one call", calls: 0, chars: 0, kept: "n/a".to_string(), ms: 0 }
}

#[test]
#[ignore = "a measurement, not a test: run with --ignored --nocapture"]
fn coding_tasks() {
    let _g = serial();
    let tmp = TempDir::new("bench");
    backups::set_root(&tmp.join("backups"));
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let mut rows: Vec<Row> = Vec::new();

    // ------------------------------------------------ what every chat starts with
    let tools: Vec<Value> = mcp::catalogue()
        .iter()
        .map(|t| json!({ "name": t.name, "description": t.description, "inputSchema": t.schema }))
        .collect();
    let listed = serde_json::to_string(&tools).unwrap();
    rows.push(Row { task: "tool list (MCP)".into(), way: "-", calls: 0, chars: chars(&listed), kept: format!("{} tools", tools.len()), ms: 0 });
    rows.push(Row { task: "instructions (MCP)".into(), way: "-", calls: 0, chars: chars(mcp::INSTRUCTIONS), kept: String::new(), ms: 0 });
    for lang in ["en", "zh-TW"] {
        let prompt = fs::read_to_string(repo.join("..").join("extension").join("prompts").join(format!("{lang}.md"))).unwrap();
        rows.push(Row { task: format!("prompt (extension, {lang})"), way: "-", calls: 0, chars: chars(&prompt), kept: String::new(), ms: 0 });
    }

    // ------------------------------------------------ long command output
    let krate = tmp.join("noisy");
    noisy_crate(&krate);
    let cwd = json!({ "cwd": show(&krate) });
    run_to_end(&format!("{CARGO}cargo test --no-run"), cwd.clone()); // compiling is not what is measured
    let ((calls, text), ms) = timed(|| run_to_end(&format!("{CARGO}$env:GF_FAIL = '1'; cargo test"), cwd.clone()));
    let needed = [
        "half of 5 rounds up",
        "left: 2",
        "right: 3",
        "half of 7 is in the table",
        "tests::case_0137_rejects_empty_input",
        "tests::case_0291_keeps_order_of_entries",
        "398 passed; 2 failed",
    ];
    dump("cargo test, 2 of 400 fail", "run", &text);
    rows.push(Row { task: "cargo test, 2 of 400 fail".into(), way: "run", calls, chars: chars(&text), kept: kept(&text, &needed), ms });
    let ((calls, text), ms) = timed(|| run_to_end(&format!("{CARGO}cargo test"), cwd));
    dump("cargo test, 400 pass", "run", &text);
    rows.push(Row { task: "cargo test, 400 pass".into(), way: "run", calls, chars: chars(&text), kept: kept(&text, &["test result: ok. 400 passed"]), ms });

    let py = tmp.join("shop");
    noisy_pytest(&py);
    let ((calls, text), ms) = timed(|| run_to_end("python -m pytest -v -p no:cacheprovider", json!({ "cwd": show(&py) })));
    let needed = [
        "assert 63.0 == 60.0",
        "'3 x apple' == '3 apples'",
        "KeyError: 'coffee'",
        "test_order_041_is_priced",
        "test_order_088_is_priced",
        "test_order_123_is_priced",
        "3 failed, 147 passed",
    ];
    dump("pytest -v, 3 of 150 fail", "run", &text);
    rows.push(Row { task: "pytest -v, 3 of 150 fail".into(), way: "run", calls, chars: chars(&text), kept: kept(&text, &needed), ms });

    let script = noisy_build(&tmp.join("build"));
    let ((calls, text), ms) = timed(|| run_to_end(&format!("& '{}'", show(&script)), json!({})));
    let needed = ["TS2345: Argument of type 'string'", "src/app/main.ts:42:17", "Build failed with 1 error"];
    dump("build log, error in the middle", "run", &text);
    rows.push(Row { task: "build log, error in the middle".into(), way: "run", calls, chars: chars(&text), kept: kept(&text, &needed), ms });

    // ------------------------------------------------ reading one function
    let targets = [
        ("src/ui_tools.rs", "t_gui_batch", "fn t_gui_batch"),
        ("src/mcp.rs", "tools_list", "fn tools_list"),
        ("../extension/content.js", "watchModel", "function watchModel"),
    ];
    for (file, symbol, pattern) in targets {
        let path = fs::canonicalize(repo.join(file)).unwrap();
        let path = show(&path).trim_start_matches(r"\\?\").to_string();
        let source = fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = source.lines().collect();
        let task = format!("read {symbol} in {}", Path::new(file).file_name().unwrap().to_string_lossy());

        // search for it, then read 60 lines at a time until its last line is in
        let (found, ms1) = timed(|| call("search", json!({ "pattern": pattern, "path": path, "ignore_case": false })).unwrap());
        let ext = Path::new(file).extension().unwrap().to_string_lossy().into_owned();
        let start: usize = found
            .split(&format!(".{ext}:"))
            .nth(1)
            .and_then(|s| s.split(':').next())
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| panic!("no line number in: {found}"));
        let end = end_line(&lines, start);
        let (mut calls, mut total, mut at, mut ms) = (1, chars(&found), start, ms1);
        while at <= end {
            let (part, t) = timed(|| call("read_file", json!({ "path": path, "offset": at, "limit": 60 })).unwrap());
            calls += 1;
            total += chars(&part);
            ms += t;
            at += 60;
        }
        rows.push(Row { task: task.clone(), way: "steps", calls, chars: total, kept: format!("{} lines", end - start + 1), ms });

        let (got, ms) = timed(|| try_call("read_file", json!({ "path": path, "symbol": symbol })));
        rows.push(match got {
            Some(text) => {
                dump(&task, "one call", &text);
                let whole = text.contains(lines[start - 1].trim()) && text.contains(&format!("{end:>5}\t"));
                Row { task, way: "one call", calls: 1, chars: chars(&text), kept: if whole { "whole" } else { "NOT whole" }.into(), ms }
            }
            None => na(&task),
        });

        // what is in the file: read all of it, or ask for its outline
        if file == "src/ui_tools.rs" {
            let task = "what is in ui_tools.rs".to_string();
            let (mut calls, mut total, mut at, mut ms) = (0, 0, 1usize, 0);
            while at <= lines.len() {
                let (part, t) = timed(|| call("read_file", json!({ "path": path, "offset": at })).unwrap());
                calls += 1;
                total += chars(&part);
                ms += t;
                at += 400;
            }
            rows.push(Row { task: task.clone(), way: "steps", calls, chars: total, kept: format!("{} lines", lines.len()), ms });
            let (got, ms) = timed(|| try_call("read_file", json!({ "path": path, "outline": true })));
            rows.push(match got {
                Some(text) => {
                    dump(&task, "one call", &text);
                    let names = ["t_gui_batch", "t_wait_for", "t_scroll", "report_window", "watch_window"];
                    Row { task, way: "one call", calls: 1, chars: chars(&text), kept: kept(&text, &names), ms }
                }
                None => na(&task),
            });
        }
    }

    // ------------------------------------------------ edit, test, put back
    let proj = tmp.join("calc");
    fs::create_dir_all(&proj).unwrap();
    let original = "def add(a, b):\n    return a + b\n\n\ndef mean(xs):\n    total = sum(xs)\n    return total / len(xs)\n";
    let tests = "from calc import add, mean\n\n\ndef test_add():\n    assert add(2, 3) == 5\n\n\ndef test_add_negative():\n    assert add(-2, -3) == -5\n\n\ndef test_mean():\n    assert mean([1, 2, 3]) == 2\n";
    fs::write(proj.join("test_calc.py"), tests).unwrap();
    let file = proj.join("calc.py");
    let verify = "python -m pytest -q -p no:cacheprovider";
    call("cd", json!({ "path": show(&proj) })).unwrap();
    let cases = [
        ("edit breaks a test", "return a + b", "return a - b", true),
        ("edit keeps tests passing", "total = sum(xs)\n    return total / len(xs)", "return sum(xs) / len(xs)", false),
    ];
    for (task, old, new, breaks) in cases {
        let edit = json!({ "path": "calc.py", "old": old, "new": new });
        let ended_right = |text: &str| {
            let now = fs::read_to_string(&file).unwrap();
            let file_ok = if breaks { now == original } else { now.contains(new) };
            let told = text.contains(if breaks { "2 failed" } else { "3 passed" });
            if file_ok && told { "ok" } else { "WRONG" }.to_string()
        };

        fs::write(&file, original).unwrap();
        let ((calls, text), ms) = timed(|| {
            let edited = call("edit_file", edit.clone()).unwrap();
            let (n, ran) = run_to_end(verify, json!({}));
            let mut all = format!("{edited}\n{ran}");
            let mut calls = 1 + n;
            if ran.contains("failed") {
                let back = call("restore_backup", json!({ "backup_id": backup_id(&edited) })).unwrap();
                all = format!("{all}\n{back}");
                calls += 1;
            }
            (calls, all)
        });
        dump(task, "steps", &text);
        rows.push(Row { task: task.into(), way: "steps", calls, chars: chars(&text), kept: ended_right(&text), ms });

        fs::write(&file, original).unwrap();
        let mut one = edit.clone();
        one["verify"] = json!(verify);
        let (got, ms) = timed(|| try_call("edit_file", one));
        rows.push(match got {
            Some(text) => {
                dump(task, "one call", &text);
                Row { task: task.into(), way: "one call", calls: 1, chars: chars(&text), kept: ended_right(&text), ms }
            }
            None => na(task),
        });
    }

    // ------------------------------------------------ the table
    println!("\n{:<34} {:<9} {:>5} {:>8}  {:<10} {:>7}", "task", "way", "calls", "chars", "result", "ms");
    println!("{}", "-".repeat(80));
    for r in &rows {
        if r.kept == "n/a" {
            println!("{:<34} {:<9} {:>5} {:>8}  {:<10} {:>7}", r.task, r.way, "-", "-", "n/a", "-");
        } else {
            println!("{:<34} {:<9} {:>5} {:>8}  {:<10} {:>7}", r.task, r.way, r.calls, r.chars, r.kept, r.ms);
        }
    }
    println!();
    if let Some(out) = std::env::var_os("GF_BENCH_OUT").filter(|o| !o.is_empty()) {
        let list: Vec<Value> = rows
            .iter()
            .map(|r| json!({ "task": r.task, "way": r.way, "calls": r.calls, "chars": r.chars, "result": r.kept, "ms": r.ms as u64 }))
            .collect();
        fs::write(&out, serde_json::to_string_pretty(&list).unwrap()).unwrap();
    }
    call("cd", json!({ "path": show(&repo) })).unwrap();
}
