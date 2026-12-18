//! The functions, classes and types of a source file, and the lines each
//! one takes, for read_file's `outline` and `symbol`.
//!
//! Nothing here understands a language. A declaration is known by the look of
//! its first line, and its end is found by counting brackets (comments and
//! strings skipped), by indentation in Python, or by the next heading in
//! Markdown. Code laid out in an unusual way can be missed or cut wrong, and
//! then offset and limit still read it.

use fancy_regex::Regex;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Lang {
    Rust,
    Js,
    Go,
    /// C, C++, C#, Java, Kotlin, Swift, PHP, Scala, Dart
    CLike,
    PowerShell,
    Shell,
    Python,
    Markdown,
}

/// The file types `symbols` knows, for messages.
pub const KNOWN: &str = ".rs .py .js .ts .jsx .tsx .go .c .cpp .h .cs .java .kt .swift .php .ps1 .sh .md";

pub fn lang_of(path: &Path) -> Option<Lang> {
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    Some(match ext.as_str() {
        "rs" => Lang::Rust,
        "py" | "pyi" | "pyw" => Lang::Python,
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "mts" | "cts" => Lang::Js,
        "go" => Lang::Go,
        "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "cs" | "java" | "kt" | "kts" | "swift" | "php" | "scala" | "dart" => Lang::CLike,
        "ps1" | "psm1" => Lang::PowerShell,
        "sh" | "bash" | "zsh" => Lang::Shell,
        "md" | "markdown" => Lang::Markdown,
        _ => return None,
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Symbol {
    /// "fn", "class", "impl", "h2" ...
    pub kind: String,
    pub name: String,
    /// the type a Go method belongs to
    pub owner: Option<String>,
    /// first line (1-based), with the comment and attribute lines right above
    pub start: usize,
    /// the line the declaration is on
    pub decl: usize,
    /// last line
    pub end: usize,
    /// how many symbols it is inside of
    pub depth: usize,
    /// the symbol it is inside of (index in the list)
    pub parent: Option<usize>,
}

// ------------------------------------------------------------ brackets

#[derive(Clone, Copy, PartialEq, Debug)]
enum St {
    Code,
    /// a block comment, and how deep (Rust nests them)
    Block(u32),
    /// a string closed by this character
    Str(char),
    /// a Rust raw string closed by a quote and this many #
    Raw(usize),
}

/// Reads code a line at a time and reports the brackets and semicolons that
/// are not inside a comment or a string.
struct Lexer {
    lang: Lang,
    st: St,
}

impl Lexer {
    fn new(lang: Lang) -> Lexer {
        Lexer { lang, st: St::Code }
    }

    fn hash_comments(&self) -> bool {
        matches!(self.lang, Lang::PowerShell | Lang::Shell)
    }

    fn line(&mut self, line: &str, on: &mut dyn FnMut(char)) {
        let c: Vec<char> = line.chars().collect();
        let n = c.len();
        let at = |i: usize| c.get(i).copied().unwrap_or('\0');
        let mut i = 0;
        while i < n {
            let ch = c[i];
            match self.st {
                St::Code => {
                    if !self.hash_comments() && ch == '/' && at(i + 1) == '/' {
                        break;
                    }
                    if !self.hash_comments() && ch == '/' && at(i + 1) == '*' {
                        self.st = St::Block(1);
                        i += 2;
                        continue;
                    }
                    if self.lang == Lang::PowerShell && ch == '<' && at(i + 1) == '#' {
                        self.st = St::Block(1);
                        i += 2;
                        continue;
                    }
                    if self.hash_comments() && ch == '#' && (i == 0 || c[i - 1].is_whitespace()) {
                        break;
                    }
                    if self.lang == Lang::Js && ch == '/' {
                        if let Some(end) = regex_end(&c, i) {
                            i = end + 1;
                            continue;
                        }
                    }
                    match ch {
                        '"' => {
                            let mut hashes = 0;
                            while i > hashes && c[i - 1 - hashes] == '#' {
                                hashes += 1;
                            }
                            let raw = self.lang == Lang::Rust && i > hashes && c[i - 1 - hashes] == 'r';
                            self.st = if raw { St::Raw(hashes) } else { St::Str('"') };
                        }
                        '\'' if matches!(self.lang, Lang::Rust | Lang::CLike | Lang::Go) => {
                            // 'x' and '\n' are characters; 'a alone is a Rust lifetime
                            if at(i + 1) == '\\' {
                                // the escaped character is never the closing quote
                                let close = (i + 3..n.min(i + 14)).find(|k| c[*k] == '\'');
                                i = close.unwrap_or(i + 1);
                            } else if at(i + 2) == '\'' {
                                i += 2;
                            }
                        }
                        '\'' => self.st = St::Str('\''),
                        '`' if matches!(self.lang, Lang::Js | Lang::Go) => self.st = St::Str('`'),
                        '{' | '}' | '(' | ')' | '[' | ']' | ';' => on(ch),
                        _ => {}
                    }
                }
                St::Block(depth) => {
                    let close = if self.lang == Lang::PowerShell { ('#', '>') } else { ('*', '/') };
                    if ch == close.0 && at(i + 1) == close.1 {
                        self.st = if depth > 1 { St::Block(depth - 1) } else { St::Code };
                        i += 1;
                    } else if self.lang == Lang::Rust && ch == '/' && at(i + 1) == '*' {
                        self.st = St::Block(depth + 1);
                        i += 1;
                    }
                }
                St::Str(q) => {
                    let escapes = !(self.lang == Lang::Go && q == '`') && !self.hash_comments();
                    if escapes && ch == '\\' {
                        i += 1;
                    } else if ch == q {
                        self.st = St::Code;
                    }
                }
                St::Raw(hashes) => {
                    if ch == '"' && (1..=hashes).all(|k| at(i + k) == '#') {
                        self.st = St::Code;
                        i += hashes;
                    }
                }
            }
            i += 1;
        }
        // only Rust strings and backtick strings go on to the next line
        if let St::Str(q) = self.st {
            if q != '`' && self.lang != Lang::Rust {
                self.st = St::Code;
            }
        }
    }
}

/// Where the JavaScript regular expression that starts at `c[i]` (a slash)
/// ends, or None when the slash is a division. Quotes and brackets inside one
/// are not code. It is one where a value may start: after an operator, an
/// opening bracket or a word like return.
fn regex_end(c: &[char], i: usize) -> Option<usize> {
    let before: String = c[..i].iter().collect();
    let before = before.trim_end();
    let starts_value = match before.chars().last() {
        None => true,
        Some(p) if "(,=:[!&|?{};+-*%<>~^".contains(p) => true,
        Some(p) if p.is_alphanumeric() || p == '_' || p == '$' => {
            let word: String = before.chars().rev().take_while(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$').collect();
            let word: String = word.chars().rev().collect();
            ["return", "typeof", "case", "in", "of", "delete", "void", "throw", "do", "else", "yield", "await"].contains(&word.as_str())
        }
        Some(_) => false,
    };
    if !starts_value {
        return None;
    }
    let mut in_class = false;
    let mut j = i + 1;
    while j < c.len() {
        match c[j] {
            '\\' => j += 1,
            '[' => in_class = true,
            ']' => in_class = false,
            '/' if !in_class => return Some(j),
            _ => {}
        }
        j += 1;
    }
    None
}

/// Which lines start in code (not inside a block comment or a string).
fn code_lines(lang: Lang, lines: &[&str]) -> Vec<bool> {
    let mut lexer = Lexer::new(lang);
    let mut out = Vec::with_capacity(lines.len());
    for line in lines {
        out.push(lexer.st == St::Code);
        lexer.line(line, &mut |_| {});
    }
    out
}

/// The line (index) a declaration starting on line `from` ends on, and
/// whether it had a body in braces.
fn brace_end(lang: Lang, lines: &[&str], from: usize, alone: Alone) -> (usize, bool) {
    let mut lexer = Lexer::new(lang);
    let (mut brace, mut paren, mut square) = (0i64, 0i64, 0i64);
    let mut body = false;
    let mut done = false;
    for (i, line) in lines.iter().enumerate().skip(from).take(20_000) {
        lexer.line(line, &mut |ch| {
            if done {
                return;
            }
            match ch {
                '(' => paren += 1,
                ')' => paren -= 1,
                '[' => square += 1,
                ']' => square -= 1,
                '{' => {
                    if brace == 0 && paren <= 0 && square <= 0 {
                        body = true;
                    }
                    brace += 1;
                }
                '}' => {
                    brace -= 1;
                    if brace <= 0 && (body || brace < 0) {
                        done = true;
                    }
                }
                _ => {
                    if !body && brace <= 0 && paren <= 0 && square <= 0 {
                        done = true;
                    }
                }
            }
        });
        if done {
            return (i, body);
        }
        if alone != Alone::No && i == from && !body && brace <= 0 && paren <= 0 && square <= 0 && lexer.st == St::Code {
            let last = line.trim_end().chars().last().unwrap_or(' ');
            if alone == Alone::Property || !"=>,(+-*/&|?:.".contains(last) {
                return (i, false);
            }
        }
    }
    (lines.len().saturating_sub(1), body)
}

// ------------------------------------------------------------ declarations

/// Whether a declaration with nothing left open at the end of its first line ends there.
#[derive(Clone, Copy, PartialEq)]
enum Alone {
    No,
    /// a JavaScript `const f = x => x` without a semicolon, unless the line ends in an operator
    Statement,
    /// a JavaScript `name: () => value,` in an object
    Property,
}

struct Pattern {
    kind: &'static str,
    rx: Regex,
    /// only a declaration when a body in braces follows
    needs_body: bool,
    alone: Alone,
}

fn pat(kind: &'static str, rx: &str) -> Pattern {
    Pattern { kind, rx: Regex::new(rx).expect("pattern"), needs_body: false, alone: Alone::No }
}

const NOT_NAMES: &[&str] = &[
    "if", "else", "for", "foreach", "while", "do", "switch", "case", "catch", "try", "finally", "return", "new", "throw",
    "function", "using", "lock", "await", "yield", "sizeof", "delete", "typeof", "with", "when", "match", "in", "of",
    "and", "or", "not", "super", "elif", "except", "assert", "fixed", "synchronized",
];

fn patterns(lang: Lang) -> &'static [Pattern] {
    static RUST: OnceLock<Vec<Pattern>> = OnceLock::new();
    static JS: OnceLock<Vec<Pattern>> = OnceLock::new();
    static GO: OnceLock<Vec<Pattern>> = OnceLock::new();
    static CLIKE: OnceLock<Vec<Pattern>> = OnceLock::new();
    static POWERSHELL: OnceLock<Vec<Pattern>> = OnceLock::new();
    static SHELL: OnceLock<Vec<Pattern>> = OnceLock::new();
    static NONE: Vec<Pattern> = Vec::new();
    match lang {
        Lang::Rust => RUST.get_or_init(|| {
            let vis = r"^\s*(?:pub(?:\([^)]*\))?\s+)?";
            vec![
                pat("fn", &format!(r#"{vis}(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+(?P<name>[A-Za-z_]\w*)"#)),
                pat("", &format!(r"{vis}(?:unsafe\s+)?(?P<kind>struct|enum|trait|union|mod|type)\s+(?P<name>[A-Za-z_]\w*)")),
                pat("impl", r"^\s*(?:unsafe\s+)?impl\b(?P<name>.*)$"),
                pat("macro", r"^\s*macro_rules!\s+(?P<name>[A-Za-z_]\w*)"),
                pat("", &format!(r"{vis}(?P<kind>const|static)\s+(?:mut\s+)?(?P<name>[A-Z_][A-Z0-9_]*)\s*:")),
            ]
        }),
        Lang::Js => JS.get_or_init(|| {
            let ex = r"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?";
            let id = r"[A-Za-z_$][\w$]*";
            let mut arrow = pat(
                "function",
                &format!(r"{ex}(?:const|let|var)\s+(?P<name>{id})\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|{id}\s*=>)"),
            );
            arrow.alone = Alone::Statement;
            let mut method = pat(
                "method",
                &format!(r"^\s+(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*\*?\s*(?P<name>#?{id})\s*\([^)]*\)\s*(?::\s*[^{{]+)?\{{\s*$"),
            );
            method.needs_body = true;
            let mut property = pat("function", &format!(r"^\s+(?P<name>{id})\s*:\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)"));
            property.alone = Alone::Property;
            vec![
                pat("function", &format!(r"{ex}(?:async\s+)?function\s*\*?\s*(?P<name>{id})")),
                pat("class", &format!(r"{ex}(?:abstract\s+)?class\s+(?P<name>{id})")),
                pat("", &format!(r"{ex}(?P<kind>interface|enum|namespace)\s+(?P<name>{id})")),
                pat("type", &format!(r"{ex}type\s+(?P<name>{id})\s*(?:<[^=]*>)?\s*=")),
                arrow,
                property,
                method,
            ]
        }),
        Lang::Go => GO.get_or_init(|| {
            vec![
                pat("method", r"^func\s+\(\s*\w*\s*\*?(?P<owner>[A-Za-z_]\w*)[^)]*\)\s*(?P<name>[A-Za-z_]\w*)"),
                pat("func", r"^func\s+(?P<name>[A-Za-z_]\w*)"),
                pat("", r"^type\s+(?P<name>[A-Za-z_]\w*)\s+(?P<kind>struct|interface)\b"),
                pat("type", r"^type\s+(?P<name>[A-Za-z_]\w*)\b"),
            ]
        }),
        Lang::CLike => CLIKE.get_or_init(|| {
            let mods = r"(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|open|data|export|unsafe|inline|virtual|override|async|suspend|readonly)\s+)*";
            let mut method = pat(
                "function",
                r"^\s*(?:[A-Za-z_][\w:<>\[\],*&?.]*[\s*&]+)+(?P<name>(?:[A-Za-z_]\w*::)*~?[A-Za-z_]\w*)\s*\(",
            );
            method.needs_body = true;
            let mut scoped = pat("function", r"^(?P<name>(?:[A-Za-z_]\w*::)+~?[A-Za-z_]\w*)\s*\(");
            scoped.needs_body = true;
            vec![
                pat("", &format!(r"^\s*{mods}(?P<kind>class|struct|interface|enum|namespace|record|object|trait|protocol|extension)\s+(?P<name>[A-Za-z_]\w*)")),
                pat("function", &format!(r"^\s*{mods}(?:fun|func|function|def)\s+(?:[\w<>?]+\.)?(?P<name>[A-Za-z_]\w*)\s*[(<]")),
                method,
                scoped,
            ]
        }),
        Lang::PowerShell => POWERSHELL.get_or_init(|| {
            vec![
                pat("function", r"(?i)^\s*(?:function|filter)\s+(?:global:|script:)?(?P<name>[\w-]+)"),
                pat("class", r"(?i)^\s*class\s+(?P<name>\w+)"),
            ]
        }),
        Lang::Shell => SHELL.get_or_init(|| {
            vec![
                pat("function", r"^\s*function\s+(?P<name>[A-Za-z_][\w-]*)"),
                pat("function", r"^\s*(?P<name>[A-Za-z_][\w-]*)\s*\(\)\s*\{?\s*$"),
            ]
        }),
        Lang::Python | Lang::Markdown => &NONE,
    }
}

/// The type an `impl` line is for: `impl<T> Trait for Foo<T> {` is Foo.
fn impl_name(rest: &str) -> String {
    let mut s = rest.trim_start();
    if s.starts_with('<') {
        let mut depth = 0;
        for (i, ch) in s.char_indices() {
            match ch {
                '<' => depth += 1,
                '>' => {
                    depth -= 1;
                    if depth == 0 {
                        s = &s[i + 1..];
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    let s = s.split('{').next().unwrap_or("");
    let s = s.split(" where ").next().unwrap_or("");
    let s = s.rsplit(" for ").next().unwrap_or("").trim();
    let path: String = s.chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':').collect();
    path.rsplit("::").next().unwrap_or("").to_string()
}

fn brace_symbols(lang: Lang, lines: &[&str]) -> Vec<Symbol> {
    let in_code = code_lines(lang, lines);
    let mut out = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if !in_code[i] || line.trim().is_empty() {
            continue;
        }
        for p in patterns(lang) {
            let Ok(Some(caps)) = p.rx.captures(line) else { continue };
            let mut name = caps.name("name").map(|m| m.as_str().to_string()).unwrap_or_default();
            let kind = caps.name("kind").map(|m| m.as_str()).unwrap_or(p.kind).to_string();
            if kind == "impl" {
                name = impl_name(&name);
            }
            let first = line.split_whitespace().next().unwrap_or("").trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
            // the looser patterns also fit `return f(x)` and `for (...) {`
            if name.is_empty() || (p.needs_body && (NOT_NAMES.contains(&name.as_str()) || NOT_NAMES.contains(&first))) {
                continue;
            }
            let (end, body) = brace_end(lang, lines, i, p.alone);
            if p.needs_body && !body {
                continue;
            }
            let owner = caps.name("owner").map(|m| m.as_str().to_string());
            out.push(Symbol { kind, name, owner, start: i + 1, decl: i + 1, end: end + 1, depth: 0, parent: None });
            break;
        }
    }
    out
}

// ------------------------------------------------------------ Python

/// Which lines start inside a triple-quoted string or with a bracket still open.
fn python_continued(lines: &[&str]) -> Vec<bool> {
    let mut out = Vec::with_capacity(lines.len());
    let mut triple: Option<char> = None;
    let mut open = 0i64;
    for line in lines {
        out.push(triple.is_some() || open > 0);
        let c: Vec<char> = line.chars().collect();
        let mut i = 0;
        let mut quote: Option<char> = None;
        while i < c.len() {
            let ch = c[i];
            if let Some(q) = triple {
                if ch == '\\' {
                    i += 1;
                } else if ch == q && c.get(i + 1) == Some(&q) && c.get(i + 2) == Some(&q) {
                    triple = None;
                    i += 2;
                }
            } else if let Some(q) = quote {
                if ch == '\\' {
                    i += 1;
                } else if ch == q {
                    quote = None;
                }
            } else {
                match ch {
                    '#' => break,
                    '"' | '\'' => {
                        if c.get(i + 1) == Some(&ch) && c.get(i + 2) == Some(&ch) {
                            triple = Some(ch);
                            i += 2;
                        } else {
                            quote = Some(ch);
                        }
                    }
                    '(' | '[' | '{' => open += 1,
                    ')' | ']' | '}' => open = (open - 1).max(0),
                    _ => {}
                }
            }
            i += 1;
        }
    }
    out
}

fn indent(line: &str) -> usize {
    line.chars().take_while(|c| c.is_whitespace()).map(|c| if c == '\t' { 8 } else { 1 }).sum()
}

fn python_symbols(lines: &[&str]) -> Vec<Symbol> {
    static DECL: OnceLock<Regex> = OnceLock::new();
    let rx = DECL.get_or_init(|| Regex::new(r"^\s*(?:async\s+)?(?P<kind>def|class)\s+(?P<name>[A-Za-z_]\w*)").expect("pattern"));
    let continued = python_continued(lines);
    let mut out = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if continued[i] {
            continue;
        }
        let Ok(Some(caps)) = rx.captures(line) else { continue };
        let own = indent(line);
        let mut end = i;
        for (k, next) in lines.iter().enumerate().skip(i + 1) {
            let text = next.trim();
            if text.is_empty() {
                continue;
            }
            if !continued[k] {
                // a comment is no sign of where the body ends, wherever it is
                if text.starts_with('#') {
                    continue;
                }
                if indent(next) <= own {
                    break;
                }
            }
            end = k;
        }
        out.push(Symbol {
            kind: caps.name("kind").map(|m| m.as_str()).unwrap_or("def").to_string(),
            name: caps.name("name").map(|m| m.as_str()).unwrap_or("").to_string(),
            owner: None,
            start: i + 1,
            decl: i + 1,
            end: end + 1,
            depth: 0,
            parent: None,
        });
    }
    out
}

// ------------------------------------------------------------ Markdown

fn markdown_symbols(lines: &[&str]) -> Vec<Symbol> {
    let mut heads: Vec<(usize, usize, String)> = Vec::new(); // (line index, level, title)
    let mut fenced = false;
    for (i, line) in lines.iter().enumerate() {
        let text = line.trim_start();
        if text.starts_with("```") || text.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        let level = text.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&level) && text[level..].starts_with(' ') {
            heads.push((i, level, text[level..].trim().trim_end_matches('#').trim().to_string()));
        }
    }
    let mut out = Vec::new();
    for (n, (i, level, title)) in heads.iter().enumerate() {
        let next = heads[n + 1..].iter().find(|(_, l, _)| l <= level).map(|(k, _, _)| *k).unwrap_or(lines.len());
        let mut end = next;
        while end > i + 1 && lines[end - 1].trim().is_empty() {
            end -= 1;
        }
        out.push(Symbol { kind: format!("h{level}"), name: title.clone(), owner: None, start: i + 1, decl: i + 1, end, depth: 0, parent: None });
    }
    out
}

// ------------------------------------------------------------ the list

/// The symbols of a file in the order they are declared, or None for a file type that is not known.
pub fn symbols(path: &Path, text: &str) -> Option<Vec<Symbol>> {
    let lang = lang_of(path)?;
    let lines: Vec<&str> = crate::py::splitlines(text);
    let mut list = match lang {
        Lang::Python => python_symbols(&lines),
        Lang::Markdown => markdown_symbols(&lines),
        _ => brace_symbols(lang, &lines),
    };
    // what each one is inside of
    let mut open: Vec<usize> = Vec::new();
    for i in 0..list.len() {
        while open.last().is_some_and(|p| list[*p].end < list[i].decl) {
            open.pop();
        }
        list[i].parent = open.last().copied();
        list[i].depth = open.len();
        open.push(i);
    }
    // the comment, attribute and decorator lines right above belong to it
    if lang != Lang::Markdown {
        let leads: &[&str] = match lang {
            Lang::Python => &["@", "#"],
            Lang::PowerShell | Lang::Shell => &["#"],
            _ => &["//", "#[", "#![", "@", "/*", "*"],
        };
        for i in 0..list.len() {
            let floor = match (i.checked_sub(1).map(|p| &list[p]), list[i].parent) {
                (Some(prev), Some(parent)) if prev.end < list[i].decl => prev.end.max(list[parent].decl),
                (Some(prev), None) if prev.end < list[i].decl => prev.end,
                (_, Some(parent)) => list[parent].decl,
                _ => 0,
            };
            let mut start = list[i].decl;
            while start - 1 > floor {
                let above = lines[start - 2].trim();
                if above.is_empty() || above.starts_with("#!/") || !leads.iter().any(|l| above.starts_with(l)) {
                    break;
                }
                start -= 1;
            }
            list[i].start = start;
        }
    }
    Some(list)
}

/// The names a symbol is inside of, outermost first.
fn ancestors<'a>(list: &'a [Symbol], i: usize) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut at = list[i].parent;
    while let Some(p) = at {
        out.push(list[p].name.as_str());
        at = list[p].parent;
    }
    if let Some(owner) = &list[i].owner {
        out.push(owner.as_str());
    }
    out.reverse();
    out
}

/// "Lister::walk" for a method, "walk" for a function on its own.
pub fn full_name(list: &[Symbol], i: usize) -> String {
    let sep = if list[i].kind.starts_with('h') && list[i].kind.len() == 2 { " > " } else { "::" };
    let mut parts = ancestors(list, i);
    parts.push(list[i].name.as_str());
    parts.join(sep)
}

/// The symbols a name means (indexes). `Parent::name`, `Parent.name` and
/// `Parent#name` ask for the one inside Parent. Letter case counts unless
/// nothing matches with it.
pub fn find(list: &[Symbol], query: &str) -> Vec<usize> {
    let query = query.trim().trim_end_matches("()");
    let parts: Vec<&str> = query.split("::").flat_map(|p| p.split(['.', '#'])).map(str::trim).filter(|p| !p.is_empty()).collect();
    let Some((name, inside)) = parts.split_last() else { return Vec::new() };
    let pick = |same: &dyn Fn(&str, &str) -> bool| -> Vec<usize> {
        (0..list.len())
            .filter(|i| {
                let whole = same(&list[*i].name, query);
                let up = ancestors(list, *i);
                whole || (same(&list[*i].name, name) && inside.iter().all(|want| up.iter().any(|a| same(a, want))))
            })
            .collect()
    };
    let exact = pick(&|a, b| a == b);
    if !exact.is_empty() {
        return exact;
    }
    pick(&|a, b| a.eq_ignore_ascii_case(b))
}

/// One line for each symbol: its lines and its declaration, indented by what it is inside of.
pub fn render(list: &[Symbol], lines: &[&str], max: usize) -> String {
    let width = lines.len().to_string().len();
    let mut out: Vec<String> = Vec::new();
    for s in list.iter().take(max) {
        let decl = lines.get(s.decl - 1).copied().unwrap_or("").trim();
        let decl = decl.trim_end_matches('{').trim_end();
        let decl = if crate::py::len(decl) > 110 { format!("{}...", crate::py::prefix(decl, 110)) } else { decl.to_string() };
        out.push(format!("{:>w$}-{:<w$}  {}{}", s.start, s.end, "  ".repeat(s.depth), decl, w = width));
    }
    if list.len() > max {
        out.push(format!("... ({} more)", list.len() - max));
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(file: &str, text: &str) -> Vec<(String, String, usize, usize, usize)> {
        let syms = symbols(Path::new(file), text).unwrap();
        (0..syms.len()).map(|i| (syms[i].kind.clone(), full_name(&syms, i), syms[i].start, syms[i].decl, syms[i].end)).collect()
    }

    fn row(kind: &str, name: &str, start: usize, decl: usize, end: usize) -> (String, String, usize, usize, usize) {
        (kind.to_string(), name.to_string(), start, decl, end)
    }

    #[test]
    fn rust_items_with_their_comments_and_what_they_are_in() {
        let text = r##"//! A module.
use std::fmt;

/// Counts things.
#[derive(Debug)]
pub struct Counter {
    n: u32,
}

const LIMITS: [(&str, u8); 2] = [
    ("a", 1),
    ("b", 2),
];

impl<T: fmt::Debug> fmt::Display for Wrapper<T> {
    // shows it
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let brace = '{';
        let text = "not a } brace"; // nor this one }
        let raw = r#"a "quoted" } brace"#;
        /* a block } comment */
        write!(f, "{brace}{text}{raw}")
    }
}

pub(crate) async fn fetch<'a>(
    url: &'a str,
) -> Result<String, Error>
where
    'a: 'static,
{
    todo!()
}

trait Shape {
    fn area(&self) -> f64;
    fn name(&self) -> String {
        String::from("shape")
    }
}

mod tests;
type Res<T> = Result<T, Error>;
"##;
        assert_eq!(
            list("a.rs", text),
            [
                row("struct", "Counter", 4, 6, 8),
                row("const", "LIMITS", 10, 10, 13),
                row("impl", "Wrapper", 15, 15, 24),
                row("fn", "Wrapper::fmt", 16, 17, 23),
                row("fn", "fetch", 26, 26, 33),
                row("trait", "Shape", 35, 35, 40),
                row("fn", "Shape::area", 36, 36, 36),
                row("fn", "Shape::name", 37, 37, 39),
                row("mod", "tests", 42, 42, 42),
                row("type", "Res", 43, 43, 43),
            ]
        );
    }

    #[test]
    fn python_by_indentation() {
        let text = "import os\n\n@cache\ndef load(\n    path,\n    mode=\"r\",\n):\n    \"\"\"Reads it.\n\ndef not_code(): pass\n    \"\"\"\n    with open(path) as f:\n        return f.read()\n\n# a comment at the margin\n    # and one inside\n\nclass Shop:\n    tax = 0.05\n\n    def total(self, prices):\n        return sum(prices)\n\n    async def pay(self):\n        pass\n\nprint(load(\"x\"))\n";
        assert_eq!(
            list("shop.py", text),
            [
                row("def", "load", 3, 4, 13),
                row("class", "Shop", 18, 18, 25),
                row("def", "Shop::total", 21, 21, 22),
                row("def", "Shop::pay", 24, 24, 25),
            ]
        );
    }

    #[test]
    fn javascript_functions_classes_and_arrows() {
        let text = "(() => {\n  const state = { busy: false };\n  const tidy = (s) => (s || \"\").trim();\n  const menuOf = (trigger) => {\n    const m = find(`#${trigger.id} {`);\n    return m;\n  };\n  // Looks at the picker.\n  function watchModel({ now, force }) {\n    if (force) { return; }\n    for (const k of now) {\n      check(k);\n    }\n  }\n  class Panel extends Base {\n    static open(el) {\n      return new Panel(el);\n    }\n    async #draw() {\n      await this.ready;\n    }\n  }\n  const noSemi = (a) => a + 1\n  const bad = (text) => ({ tool: text.match(/\"gf_tool\"\\s*:\\s*\"([^\"]*)\"/)?.[1], half: text.length / 2 });\n  const isOurs = (q) => q.some((t) => { return /^\\[Gemini{/.test(t) || t / 2 > 1; });\n  watchModel({});\n  const page = {\n    log: (m) => out.push(m),\n    send: async (m) => {\n      await post(m);\n    },\n    name: \"x\"\n  };\n})();\nexport default async function main() {}\nexport interface Options {\n  mode: string;\n}\n";
        assert_eq!(
            list("content.js", text),
            [
                row("function", "tidy", 3, 3, 3),
                row("function", "menuOf", 4, 4, 7),
                row("function", "watchModel", 8, 9, 14),
                row("class", "Panel", 15, 15, 22),
                row("method", "Panel::open", 16, 16, 18),
                row("method", "Panel::#draw", 19, 19, 21),
                row("function", "noSemi", 23, 23, 23),
                row("function", "bad", 24, 24, 24),
                row("function", "isOurs", 25, 25, 25),
                row("function", "log", 28, 28, 28),
                row("function", "send", 29, 29, 31),
                row("function", "main", 35, 35, 35),
                row("interface", "Options", 36, 36, 38),
            ]
        );
    }

    #[test]
    fn go_c_sharp_powershell_and_markdown() {
        let go = "package main\n\ntype Shop struct {\n\tTax float64\n}\n\n// Total adds up.\nfunc (s *Shop) Total(prices []float64) float64 {\n\treturn 0\n}\n\nfunc main() {\n\tfmt.Println(`a { raw`)\n}\n";
        assert_eq!(
            list("main.go", go),
            [row("struct", "Shop", 3, 3, 5), row("method", "Shop::Total", 7, 8, 10), row("func", "main", 12, 12, 14)]
        );
        let cs = "namespace Shop\n{\n    public class Cart\n    {\n        private int count;\n\n        public Cart(int count)\n        {\n            this.count = count;\n        }\n\n        public static async Task<int> TotalAsync(List<int> prices)\n        {\n            if (prices == null) { return 0; }\n            return await Sum(prices);\n        }\n\n        int Peek();\n    }\n}\n";
        assert_eq!(
            list("Cart.cs", cs),
            [
                row("namespace", "Shop", 1, 1, 20),
                row("class", "Shop::Cart", 3, 3, 19),
                row("function", "Shop::Cart::Cart", 7, 7, 10),
                row("function", "Shop::Cart::TotalAsync", 12, 12, 16),
            ]
        );
        let ps = "# Says hello.\nfunction Say-Hello {\n    param($Name)\n    \"Hello {0} # not a comment\" -f $Name\n}\n";
        assert_eq!(list("hello.ps1", ps), [row("function", "Say-Hello", 1, 2, 5)]);
        let md = "# Title\n\nIntro.\n\n## Install\n\n```\n# not a heading\n```\n\n### Windows\n\nSteps.\n\n## Use\n\nText.\n";
        assert_eq!(
            list("README.md", md),
            [
                row("h1", "Title", 1, 1, 17),
                row("h2", "Title > Install", 5, 5, 13),
                row("h3", "Title > Install > Windows", 11, 11, 13),
                row("h2", "Title > Use", 15, 15, 17),
            ]
        );
        assert!(symbols(Path::new("data.csv"), "a,b").is_none());
    }

    #[test]
    fn find_by_name_alone_or_with_what_it_is_in() {
        let text = "struct A;\nimpl A {\n    fn new() -> A {\n        A\n    }\n}\nstruct B;\nimpl B {\n    fn new() -> B {\n        B\n    }\n    fn Other() {}\n}\n";
        let syms = symbols(Path::new("a.rs"), text).unwrap();
        let names = |q: &str| -> Vec<String> { find(&syms, q).into_iter().map(|i| format!("{} {}", full_name(&syms, i), syms[i].decl)).collect() };
        assert_eq!(names("new"), ["A::new 3", "B::new 9"]);
        assert_eq!(names("B::new"), ["B::new 9"]);
        assert_eq!(names("B.new()"), ["B::new 9"]);
        assert_eq!(names("other"), ["B::Other 12"]);
        assert_eq!(names("A"), ["A 1", "A 2"]);
        assert!(names("missing").is_empty());
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(
            render(&syms, &lines, 4),
            " 1-1   struct A;\n 2-6   impl A\n 3-5     fn new() -> A\n 7-7   struct B;\n... (3 more)"
        );
    }
}
