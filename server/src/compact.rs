//! Shortens the output of a command that printed a lot.
//!
//! Colour codes and progress drawn over itself go. A run of lines that only
//! say a test passed or a package was fetched becomes its first line and a
//! count, and so does a run of lines that differ in their numbers alone. If
//! that is still too long, what stays is the end, the start, and the lines
//! that say what went wrong with the lines around them. Everything left out
//! is counted where it was.

use crate::py;
use fancy_regex::Regex;
use std::sync::OnceLock;

/// run and job_status shorten output longer than this (characters) unless told not to.
pub const AUTO_OVER: usize = 8000;
/// A line longer than this is cut in the middle.
const MAX_LINE: usize = 600;
/// Passing or progress lines in a row before they are counted instead of shown.
const RUN_MIN: usize = 3;
/// Lines in a row alike but for their numbers before they are counted instead of shown.
const ALIKE_MIN: usize = 6;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Plain,
    /// a passing test, or progress: says nothing once the command has ended
    Noise,
    Warn,
    /// says what went wrong
    Bad,
}

fn matches(cell: &'static OnceLock<Regex>, pattern: &str, line: &str) -> bool {
    cell.get_or_init(|| Regex::new(pattern).expect("pattern")).is_match(line).unwrap_or(false)
}

fn kind(line: &str) -> Kind {
    static PASSED: OnceLock<Regex> = OnceLock::new();
    static BAD: OnceLock<Regex> = OnceLock::new();
    static WARN: OnceLock<Regex> = OnceLock::new();
    static PROGRESS: OnceLock<Regex> = OnceLock::new();
    // cargo, pytest, go test, jest and vitest saying a test passed; npm's deprecation notes
    let passed = concat!(
        r"^(?:test .* \.\.\. (?:ok|ignored.*)",
        r"|.*\s(?:PASSED|SKIPPED|XFAIL|XPASS)(?:\s+\[\s*\d+%\])?",
        r"|[.sxX]{2,}(?:\s+\[\s*\d+%\])?",
        r"|\s*[✓✔√]\s.*",
        r"|\s*--- (?:PASS|SKIP): .*",
        r"|=== (?:RUN|PAUSE|CONT)\s.*",
        r"|ok\s+\S+\s+(?:\(cached\)|[\d.]+s).*",
        r"|\?\s+\S+\s+\[no test files\]",
        r"|\s*PASS\s+\S+.*",
        r"|npm (?:warn|WARN) deprecated .*)$",
    );
    if matches(&PASSED, passed, line) {
        return Kind::Noise;
    }
    let bad = concat!(
        r"(?i)\b(?:\w*errors?|failed|failures?|fails?|panic|panicked|\w*exception|traceback|fatal|denied",
        r"|undefined|unresolved|cannot|unable|segfault|killed|abort(?:ed)?)\b",
        r"|not found|no such|timed out|assert|(?-i:^E\s+\S)",
    );
    if matches(&BAD, bad, line) {
        return Kind::Bad;
    }
    if matches(&WARN, r"(?i)\bwarn(?:ings?)?\b|deprecated", line) {
        return Kind::Warn;
    }
    let progress = concat!(
        r"^\s*(?:Compiling|Checking|Downloading|Downloaded|Fresh|Installing|Installed|Unpacking|Unpacked",
        r"|Fetching|Updating|Locking|Adding|Preparing|Collecting|Resolving|Extracting|Receiving|Counting",
        r"|Compressing|Processing|Copying|Linking|Bundling|Transforming|Rendering",
        r"|Requirement already satisfied|Using cached|Building wheel|Created wheel|Stored in directory)\b",
        r"|^npm (?:notice|http|timing|verb|sill)\b",
        r"|^remote: ",
        r"|^\s*\[\s*\d+\s*/\s*\d+\]",
        r"|^\s*\[\s*\d+%\]",
        r"|^\s*\d{1,3}(?:\.\d+)?\s*%",
        r"|^\s*[\[|(]?[#=>\-.\s]{8,}[\]|)]?\s*\d*%?\s*$",
    );
    if matches(&PROGRESS, progress, line) {
        return Kind::Noise;
    }
    Kind::Plain
}

/// Without the escape sequences terminals use for colour, cursor moves and titles.
pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match it.peek().copied() {
            Some('[') => {
                it.next();
                for d in it.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&d) {
                        break;
                    }
                }
            }
            Some(']') => {
                it.next();
                while let Some(d) = it.next() {
                    if d == '\u{7}' {
                        break;
                    }
                    if d == '\u{1b}' {
                        if it.peek() == Some(&'\\') {
                            it.next();
                        }
                        break;
                    }
                }
            }
            Some(_) => {
                it.next();
            }
            None => {}
        }
    }
    out
}

/// The error texts in the XML PowerShell writes to a redirected error stream
/// (its progress records, which are most of it, say nothing).
fn clixml_errors(line: &str) -> Vec<String> {
    const OPEN: &str = "<S S=\"Error\">";
    let mut text = String::new();
    let mut rest = line;
    while let Some(at) = rest.find(OPEN) {
        rest = &rest[at + OPEN.len()..];
        let Some(end) = rest.find("</S>") else { break };
        text.push_str(&rest[..end]);
        rest = &rest[end + 4..];
    }
    let text = text
        .replace("_x000D__x000A_", "\n")
        .replace("_x000A_", "\n")
        .replace("_x000D_", "")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    text.lines().map(|l| l.trim_end().to_string()).filter(|l| !l.is_empty()).collect()
}

fn cut_line(line: &str) -> String {
    let n = py::len(line);
    if n <= MAX_LINE {
        return line.to_string();
    }
    let (head, tail) = (MAX_LINE * 2 / 3, MAX_LINE / 4);
    format!("{} ...[{} characters left out]... {}", py::prefix(line, head), n - head - tail, py::suffix(line, tail))
}

/// The lines as a terminal would show them at the end, without colour.
fn clean_lines(text: &str) -> Vec<String> {
    let text = strip_ansi(text);
    let mut out: Vec<String> = Vec::new();
    for raw in text.split('\n') {
        // a line drawn over itself: what was written last is what shows
        let line = raw.rsplit('\r').find(|part| !part.trim().is_empty()).unwrap_or("").trim_end();
        let line = line.strip_prefix("#< CLIXML").unwrap_or(line);
        if line.starts_with("<Objs ") && line.contains("</Objs>") {
            out.extend(clixml_errors(line));
            continue;
        }
        if line.is_empty() && out.last().is_none_or(|l| l.is_empty()) {
            continue; // no empty line at the start, nor two in a row
        }
        out.push(cut_line(line));
    }
    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
    }
    out
}

/// The line with its numbers taken out, or None for a line without a letter.
fn shape(line: &str) -> Option<String> {
    if !line.chars().any(|c| c.is_alphabetic()) {
        return None;
    }
    let mut out = String::with_capacity(line.len());
    let mut in_number = false;
    for c in line.chars() {
        if c.is_ascii_digit() {
            if !in_number {
                out.push('#');
            }
            in_number = true;
        } else {
            in_number = false;
            out.push(c);
        }
    }
    Some(out)
}

/// Runs of passing and progress lines, and of lines alike but for their
/// numbers, as their first line and a count.
fn collapse(lines: Vec<String>) -> Vec<(String, Kind)> {
    let kinds: Vec<Kind> = lines.iter().map(|l| kind(l)).collect();
    let mut out: Vec<(String, Kind)> = Vec::with_capacity(lines.len());
    let mut i = 0;
    while i < lines.len() {
        if kinds[i] == Kind::Noise {
            let mut j = i;
            while j < lines.len() && kinds[j] == Kind::Noise {
                j += 1;
            }
            if j - i >= RUN_MIN {
                out.push((lines[i].clone(), Kind::Noise));
                out.push((format!("... ({} more lines like it left out)", j - i - 1), Kind::Noise));
            } else {
                out.extend(lines[i..j].iter().map(|l| (l.clone(), Kind::Noise)));
            }
            i = j;
            continue;
        }
        let mut j = i + 1;
        if let Some(first) = shape(&lines[i]) {
            while j < lines.len() && kinds[j] == kinds[i] && shape(&lines[j]).as_deref() == Some(first.as_str()) {
                j += 1;
            }
        }
        if j - i >= ALIKE_MIN {
            out.push((lines[i].clone(), kinds[i]));
            out.push((format!("... ({} more lines like it left out)", j - i - 2), Kind::Noise));
            out.push((lines[j - 1].clone(), kinds[i]));
        } else {
            out.extend((i..j).map(|k| (lines[k].clone(), kinds[k])));
        }
        i = j;
    }
    out
}

fn cost(line: &str) -> usize {
    py::len(line) + 1
}

fn take(i: usize, lines: &[(String, Kind)], keep: &mut [bool], left: &mut usize) -> bool {
    if keep[i] {
        return true;
    }
    let c = cost(&lines[i].0);
    if c > *left {
        return false;
    }
    keep[i] = true;
    *left -= c;
    true
}

/// The lines that fit in `budget` characters: the end, the start, then what
/// went wrong with the lines around it, then as much more of the end as fits.
fn fit(lines: &[(String, Kind)], budget: usize) -> String {
    let n = lines.len();
    let total: usize = lines.iter().map(|(l, _)| cost(l)).sum();
    let join = |keep: &[bool]| -> String {
        let mut out: Vec<String> = Vec::new();
        let mut gap = 0usize;
        for (i, (line, _)) in lines.iter().enumerate() {
            if keep[i] {
                if gap > 0 {
                    out.push(format!("... ({gap} lines left out)"));
                    gap = 0;
                }
                out.push(line.clone());
            } else {
                gap += 1;
            }
        }
        if gap > 0 {
            out.push(format!("... ({gap} lines left out)"));
        }
        out.join("\n")
    };
    if total <= budget + 1 {
        return join(&vec![true; n]);
    }
    let mut keep = vec![false; n];
    // room for the lines that say how much was left out
    let mut left = budget.saturating_sub(300);
    // the end, where the summary is
    let mut for_end = left * 4 / 10;
    for i in (0..n).rev().take(30) {
        if !take(i, lines, &mut keep, &mut for_end) {
            break;
        }
    }
    left -= left * 4 / 10 - for_end;
    for i in 0..n.min(5) {
        if !take(i, lines, &mut keep, &mut left) {
            break;
        }
    }
    for want in [Kind::Bad, Kind::Warn] {
        for i in 0..n {
            if lines[i].1 == want && take(i, lines, &mut keep, &mut left) {
                for k in i.saturating_sub(2)..=(i + 6).min(n - 1) {
                    take(k, lines, &mut keep, &mut left);
                }
            }
        }
    }
    for i in (0..n).rev() {
        if !take(i, lines, &mut keep, &mut left) {
            break;
        }
    }
    join(&keep)
}

/// `text` in at most about `budget` characters (see the top of this file).
pub fn compact(text: &str, budget: usize) -> String {
    fit(&collapse(clean_lines(text)), budget)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colour_and_overwritten_progress_go() {
        assert_eq!(strip_ansi("\u{1b}[31merror\u{1b}[0m: no\u{1b}]0;title\u{7} more"), "error: no more");
        assert_eq!(clean_lines("10%\r50%\r100%\r\ndone\r\n\r\n"), ["100%", "done"]);
        assert_eq!(clean_lines("\n\na\n\n\n\nb\n"), ["a", "", "b"]);
        let long = "x".repeat(2000);
        let cut = clean_lines(&long).remove(0);
        assert!(py::len(&cut) < 700 && cut.contains("[1450 characters left out]"), "{cut}");
    }

    #[test]
    fn powershell_progress_xml_goes_and_its_errors_stay() {
        let err = "#< CLIXML\r\n<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\"><Obj S=\"progress\" RefId=\"0\"><TN RefId=\"0\"><T>System.Management.Automation.PSCustomObject</T></TN></Obj><S S=\"Error\">Get-Item : Cannot find path 'C:\\nope' because it does not exist._x000D__x000A_</S><S S=\"Error\">At line:1 char:1_x000D__x000A_</S></Objs>";
        assert_eq!(clean_lines(err), ["Get-Item : Cannot find path 'C:\\nope' because it does not exist.", "At line:1 char:1"]);
        assert!(clean_lines("#< CLIXML\r\n<Objs Version=\"1.1.0.1\"><Obj S=\"progress\"></Obj></Objs>").is_empty());
    }

    #[test]
    fn passing_and_progress_lines_are_told_from_the_rest() {
        for line in [
            "test tests::reports_an_error ... ok",
            "test_shop.py::test_order_001 PASSED                                [  0%]",
            "........................................                                 [ 26%]",
            "    --- PASS: TestParse/empty (0.00s)",
            "ok  \texample.com/pkg\t0.412s",
            " ✓ renders the header (12 ms)",
            "   Compiling serde v1.0.210",
            "Downloading package-12 v1.12.0 (84 KB)",
            "[ 12/340] Building CXX object src/a.cc.o",
            " 45% [==========>            ]",
            "npm warn deprecated inflight@1.0.6: This module is not supported",
        ] {
            assert_eq!(kind(line), Kind::Noise, "{line}");
        }
        for line in [
            "test tests::rounds ... FAILED",
            "error[E0308]: mismatched types",
            "E       assert 63.0 == 60.0",
            "thread 'tests::x' panicked at src/lib.rs:9:5:",
            "ModuleNotFoundError: No module named 'shop'",
            "FAILED test_shop.py::test_order_041 - assert 63.0 == 60.0",
            "sh: 1: tsc: not found",
        ] {
            assert_eq!(kind(line), Kind::Bad, "{line}");
        }
        assert_eq!(kind("warning: unused variable: `x`"), Kind::Warn);
        for line in ["running 400 tests", "  left: 2", "======= test session starts =======", "test result: ok. 400 passed"] {
            assert_eq!(kind(line), Kind::Plain, "{line}");
        }
    }

    #[test]
    fn runs_become_their_first_line_and_a_count() {
        let mut text = String::from("running 9 tests\n");
        for i in 1..=5 {
            text.push_str(&format!("test tests::case_{i}_of_many ... ok\n"));
        }
        text.push_str("test tests::rounds ... FAILED\n");
        for i in 6..=7 {
            text.push_str(&format!("test tests::case_{i}_of_many ... ok\n"));
        }
        for i in 1..=8 {
            text.push_str(&format!("row {i}: {} bytes\n", i * 100));
        }
        text.push_str("1\n2\n3\n4\n5\n6\n7\n");
        assert_eq!(
            compact(&text, 10_000),
            "running 9 tests\n\
             test tests::case_1_of_many ... ok\n\
             ... (4 more lines like it left out)\n\
             test tests::rounds ... FAILED\n\
             test tests::case_6_of_many ... ok\n\
             test tests::case_7_of_many ... ok\n\
             row 1: 100 bytes\n\
             ... (6 more lines like it left out)\n\
             row 8: 800 bytes\n\
             1\n2\n3\n4\n5\n6\n7"
        );
        // nothing to leave out: the text as it was
        assert_eq!(compact("a\nb\n", 100), "a\nb");
    }

    #[test]
    fn too_long_keeps_the_end_the_start_and_what_went_wrong() {
        let mut lines: Vec<String> = (1..=400).map(|i| format!("line {i} of the listing says {}", "word ".repeat(i % 7))).collect();
        lines[200] = "error TS2345: Argument of type 'string' is not assignable".to_string();
        lines[201] = "  at src/app/main.ts:42:17".to_string();
        lines[399] = "Build failed with 1 error".to_string();
        let text = lines.join("\n");
        let short = compact(&text, 2000);
        assert!(py::len(&short) <= 2000, "{}", py::len(&short));
        for needed in ["line 1 of", "error TS2345", "src/app/main.ts:42:17", "Build failed with 1 error", "lines left out)"] {
            assert!(short.contains(needed), "{needed} in:\n{short}");
        }
        // the line before what went wrong, for where it happened
        assert!(short.contains("line 200 of"), "{short}");
    }
}
