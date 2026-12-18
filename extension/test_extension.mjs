import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const languagesSrc = fs.readFileSync(path.join(root, "extension", "languages.js"), "utf8");
const contentSrc = fs.readFileSync(path.join(root, "extension", "content.js"), "utf8");

function loadLanguages() {
  const ctx = {};
  vm.runInNewContext(languagesSrc, ctx);
  return ctx;
}

function loadContentHelpers(initialHref = "https://gemini.google.com/app") {
  let href = initialHref;
  const ctx = {
    URL,
    location: {
      get href() { return href; },
      set href(v) { href = v; },
      get pathname() { return new URL(href).pathname; },
    },
  };
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const snippets = [
    extract(/const READ_ONLY = new Set\(\[[\s\S]*?\]\);/),
    extract(/function repairJson\(s\) \{[\s\S]*?\n  \}/),
    extract(/function tryParse\(s\) \{[\s\S]*?\n  \}/),
    extract(/function parseError\(s\) \{[\s\S]*?\n  \}/),
    extract(/function scanObjects\(text, bad = \[\]\) \{[\s\S]*?\n  \}/),
    extract(/const badBlock = .*/),
    extract(/function normalize\(obj\) \{[\s\S]*?\n  \}/),
    extract(/function sameConversation\(baseUrl\) \{[\s\S]*?\n  \}/),
  ];
  const exported = vm.runInNewContext(
    `(() => { ${snippets.join("\n")}\n return { READ_ONLY, repairJson, tryParse, scanObjects, normalize, sameConversation }; })()`,
    ctx,
  );
  return {
    ...exported,
    setHref(next) { href = next; },
  };
}

const clone = (v) => JSON.parse(JSON.stringify(v));

test("geminiForgeLanguage maps locale tags consistently", () => {
  const { geminiForgeLanguage } = loadLanguages();
  assert.equal(geminiForgeLanguage("zh_TW"), "zh-TW");
  assert.equal(geminiForgeLanguage("zh-Hant-HK"), "zh-TW");
  assert.equal(geminiForgeLanguage("zh-CN"), "zh-CN");
  assert.equal(geminiForgeLanguage("zh_Hans_SG"), "zh-CN");
  assert.equal(geminiForgeLanguage("zh"), "zh-CN");
  assert.equal(geminiForgeLanguage("ja-JP"), "ja");
  assert.equal(geminiForgeLanguage("ko_KR"), "ko");
  assert.equal(geminiForgeLanguage("fr-FR"), "en");
});

test("READ_ONLY includes job_status, list_backups, inspect_window, read_window, ocr_window, and wait_for", () => {
  const { READ_ONLY } = loadContentHelpers();
  assert.equal(READ_ONLY.has("job_status"), true);
  assert.equal(READ_ONLY.has("list_backups"), true);
  assert.equal(READ_ONLY.has("inspect_window"), true);
  assert.equal(READ_ONLY.has("read_window"), true);
  assert.equal(READ_ONLY.has("ocr_window"), true);
  assert.equal(READ_ONLY.has("wait_for"), true);
  assert.equal(READ_ONLY.has("click_text"), false);
  assert.equal(READ_ONLY.has("gui_batch"), false);
  assert.equal(READ_ONLY.has("type_element"), false);
  assert.equal(READ_ONLY.has("write_file"), false);
});

test("repairJson escapes control chars and strips trailing commas without corrupting strings", () => {
  const { tryParse } = loadContentHelpers();
  const raw = '{"gf_tool": "write_file", "args": {"path": "a.txt", "content": "a, ] b, }\nline2\tok",},}';
  const parsed = tryParse(raw);
  assert.equal(parsed.gf_tool, "write_file");
  assert.equal(parsed.args.content, "a, ] b, }\nline2\tok");
});

test("repairJson keeps single backslashes from Windows paths and regexes, and no-break spaces", () => {
  const { tryParse } = loadContentHelpers();
  const path = String.raw`{"gf_tool": "run", "args": {"cwd": "C:/x", "command": "dir C:\Users\Demo\bin"}}`;
  assert.equal(tryParse(path).args.command, String.raw`dir C:\Users\Demo\bin`); // \b is not a backspace here
  const regex = String.raw`{"gf_tool": "run", "args": {"command": "rg \"\d+\.js\" src"}}`;
  assert.equal(tryParse(regex).args.command, String.raw`rg "\d+\.js" src`);
  const unc = String.raw`{"gf_tool": "list_dir", "args": {"path": "\\server\share\x"}}`;
  assert.equal(tryParse(unc).args.path, String.raw`\\server\share\x`);
  // Written correctly, escapes keep their meaning.
  const escaped = String.raw`{"gf_tool": "write_file", "args": {"path": "C:\\a\\b.txt", "content": "x\ty\n\"q\" \u00e9"}}`;
  assert.deepStrictEqual(clone(tryParse(escaped).args), { path: String.raw`C:\a\b.txt`, content: 'x\ty\n"q" é' });
  const nbsp = '{"gf_tool":\u00a0"read_file",\u00a0"args": {"path": "a\u00a0b"}}';
  assert.deepStrictEqual(clone(tryParse(nbsp)), { gf_tool: "read_file", args: { path: "a\u00a0b" } });
});

test("scanObjects reports gf_tool blocks it cannot read instead of dropping them", () => {
  const { scanObjects, normalize } = loadContentHelpers();
  const bad = [];
  const text = '{"gf_tool": "read_file", "args": {"path": "a"}} {"gf_tool": "run", "args": {"command": "x", "a": }}';
  assert.deepStrictEqual(clone(scanObjects(text, bad).flatMap(normalize)), [{ tool: "read_file", args: { path: "a" } }]);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].tool, "run");
  assert.ok(bad[0].error.length > 0);
  const unclosed = [];
  scanObjects('{"gf_tool": "write_file", "args": {"path": "a", "content": "b"}', unclosed);
  assert.equal(unclosed.length, 1);
  assert.equal(unclosed[0].tool, "write_file");
  // Breaking off is told apart from being wrong: Gemini may still be writing it.
  assert.equal(unclosed[0].open, true);
  assert.equal(bad[0].open, false);
  // A prose mention is not a block.
  const prose = [];
  scanObjects('Use "gf_tool" format like {unclosed then {"gf_tool": "cd", "args": {"path": "."}}', prose);
  scanObjects('{oops "gf_tool" {"gf_tool": "cd", "args": {"path": "."}}', prose);
  assert.equal(prose.length, 0);
});

test("scanObjects continues past prose mentions and unclosed braces", () => {
  const { scanObjects, normalize } = loadContentHelpers();
  const proseBefore = 'Use "gf_tool" format like {unclosed then {"gf_tool": "read_file", "args": {"path": "a.py"}}';
  const found1 = scanObjects(proseBefore).flatMap(normalize);
  assert.deepStrictEqual(clone(found1), [{ tool: "read_file", args: { path: "a.py" } }]);

  const unclosedFirst = '{oops "gf_tool" {"gf_tool": "cd", "args": {"path": "."}}';
  const found2 = scanObjects(unclosedFirst).flatMap(normalize);
  assert.deepStrictEqual(clone(found2), [{ tool: "cd", args: { path: "." } }]);
});

test("normalize handles flat args and rejects array args", () => {
  const { normalize } = loadContentHelpers();
  assert.deepStrictEqual(clone(normalize({ gf_tool: " list_dir ", path: "." })), [{ tool: "list_dir", args: { path: "." } }]);
  assert.deepStrictEqual(clone(normalize({ gf_tool: "click", args: [1, 2], x: 5, y: 6 })), [{ tool: "click", args: { args: [1, 2], x: 5, y: 6 } }]);
});

// sleep() and waitFor() with a tab whose own timers run `throttle` times late.
function loadTimers({ hidden, throttle = 1, worker = true }) {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const sent = [];
  const ctx = {
    Date, Promise,
    document: { hidden },
    setTimeout: (fn, ms) => setTimeout(fn, ms * throttle),
    bg: (msg) => {
      sent.push(msg);
      return worker ? new Promise((r) => setTimeout(() => r({ ok: true }), msg.ms)) : Promise.resolve({ ok: false });
    },
  };
  const snippets = [
    extract(/const localSleep = .*/),
    extract(/async function sleep\(ms\) \{[\s\S]*?\n  \}/),
    extract(/async function waitFor\(fn[\s\S]*?\n  \}/),
  ];
  const exported = vm.runInNewContext(`(() => { ${snippets.join("\n")}\n return { sleep, waitFor }; })()`, ctx);
  return { ...exported, sent };
}

test("sleep keeps its pace in a hidden tab by sleeping in the service worker", async () => {
  const hiddenTab = loadTimers({ hidden: true, throttle: 100 });
  let start = Date.now();
  await hiddenTab.sleep(30);
  assert.ok(Date.now() - start < 1000, "hidden tab slept in the worker");
  assert.deepStrictEqual(clone(hiddenTab.sent), [{ type: "sleep", ms: 30 }]);

  const visibleTab = loadTimers({ hidden: false });
  await visibleTab.sleep(10);
  assert.equal(visibleTab.sent.length, 0);

  // No worker (extension just reloaded): still waits the full time.
  const orphan = loadTimers({ hidden: true, worker: false });
  start = Date.now();
  await orphan.sleep(60);
  assert.ok(Date.now() - start >= 50);
});

test("waitFor checks once more after a sleep that overran the timeout", async () => {
  const { waitFor } = loadTimers({ hidden: false, throttle: 20 });
  let ready = false;
  setTimeout(() => { ready = true; }, 20);
  assert.equal(await waitFor(() => ready, 50, 10), true); // the 10 ms sleep took 200 ms
  assert.equal(await waitFor(() => false, 20, 5), null);
});

const pageSrc = fs.readFileSync(path.join(root, "extension", "page.js"), "utf8");

// insertText() in content.js together with page.js, against a fake Quill.
// `page` is false when page.js is not there (an older Chrome, or the page no
// longer exposes Quill); `readOnly` is an editor that takes no text.
function loadInsert({ page = true, quill = true, readOnly = false } = {}) {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const calls = [];
  const listeners = [];
  const state = { text: "typed\n", caret: null };
  const instance = {
    getLength: () => state.text.length,
    insertText(at, text, source) {
      calls.push(`quill@${at}:${source}`);
      // Like Quill, line ends are stored as "\n" whatever came in.
      if (!readOnly) state.text = state.text.slice(0, at) + text.replace(/\r\n?/g, "\n") + state.text.slice(at);
    },
    setSelection(at) { state.caret = at; },
  };
  const container = {};
  const ed = {
    parentElement: container,
    focus() { calls.push("focus"); },
    dispatchEvent(event) {
      event.target = ed;
      for (const listener of listeners) listener(event);
      return !event.defaultPrevented;
    },
  };
  class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init.detail; this.defaultPrevented = false; }
    preventDefault() { this.defaultPrevented = true; }
  }
  const document = {
    addEventListener(type, fn) { if (type === "geminiforge-insert") listeners.push(fn); },
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    execCommand(_command, _ui, text) { calls.push("exec"); state.text = state.text.slice(0, -1) + text + "\n"; },
  };
  const window = {
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    // Quill.find gives the instance for the container and a blot for the editor itself.
    Quill: quill ? { find: (node) => (node === container ? instance : node === ed ? { domNode: ed } : null) } : undefined,
  };
  const ctx = { editor: () => ed, t: (key) => key, window, document, CustomEvent, JSON, Math };
  if (page) vm.runInNewContext(pageSrc, ctx);
  const insertText = vm.runInNewContext(`(() => {
    ${extract(/function caretAt\(ed, atStart\) \{[\s\S]*?\n  \}/)}
    ${extract(/function insertText\(text, atStart = false\) \{[\s\S]*?\n  \}/)}
    return insertText;
  })()`, ctx);
  return { insertText, state, calls };
}

test("insertText goes through Quill in one step and types only when that is not possible", () => {
  const text = "[GeminiForge result]\n\n--- 1. run ---\n1. kept as text\n";

  const end = loadInsert();
  end.insertText(text);
  assert.equal(end.state.text, "typed" + text + "\n");                 // in front of the closing newline
  assert.equal(end.state.caret, 5 + text.length);
  assert.deepStrictEqual(end.calls, ["focus", "quill@5:user"]);        // never typed: no freeze

  const start = loadInsert();
  start.insertText(text, true);
  assert.equal(start.state.text, text + "typed\n");
  assert.deepStrictEqual(start.calls, ["focus", "quill@0:user"]);

  // The prompt files can have CRLF line ends: Quill stores fewer characters
  // than it was given, which must not be taken for "nothing went in".
  const crlf = loadInsert();
  crlf.insertText("a\r\nb\r\nc");
  assert.equal(crlf.state.text, "typeda\nb\nc\n");
  assert.equal(crlf.state.caret, 5 + 5);
  assert.deepStrictEqual(crlf.calls, ["focus", "quill@5:user"]);      // not typed a second time

  // Every way of not getting the text in ends with it typed once, not twice.
  for (const options of [{ page: false }, { quill: false }]) {
    const typed = loadInsert(options);
    typed.insertText(text);
    assert.equal(typed.state.text, "typed" + text + "\n");
    assert.deepStrictEqual(typed.calls, ["focus", "exec"]);
  }
  const readOnly = loadInsert({ readOnly: true });
  readOnly.insertText(text);
  assert.deepStrictEqual(readOnly.calls, ["focus", "quill@5:user", "exec"]);
});

test("the manifest runs page.js in the page's own world", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension", "manifest.json"), "utf8"));
  const entry = manifest.content_scripts.find((x) => x.js.includes("page.js"));
  assert.equal(entry?.world, "MAIN");
  assert.deepStrictEqual(entry.matches, ["https://gemini.google.com/*"]);
});

test("a reply is stalled only after five minutes of generating with no change", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const { stalled, stall } = vm.runInNewContext(`(() => {
    ${extract(/const STALL_MS = .*/)}
    ${extract(/let stall = .*/)}
    ${extract(/function stalled\(sig, generating, now\) \{[\s\S]*?\n  \}/)}
    return { stalled, stall };
  })()`);
  assert.equal(stalled("3|0", true, 1000), false);       // starts the clock
  assert.equal(stalled("3|0", true, 300000), false);
  assert.equal(stalled("3|0", true, 301000), true);
  assert.equal(stalled("3|40", true, 302000), false);    // text arrived: clock restarts
  assert.equal(stalled("3|40", true, 610000), true);
  assert.equal(stalled("3|40", false, 611000), false);   // not generating
  assert.equal(stalled("3|40", true, 612000), false);
  stall.gaveUp = true;
  assert.equal(stalled("3|40", true, 999000), false);    // already reported to the user
});

test("a reply that says it is still being written counts as generating without a Stop button", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const page = { stop: false, busy: true };
  const reply = {};
  const document = { hidden: false };
  const ctx = {
    Date,
    WeakSet,
    document,
    responses: () => [{}, reply],
    // The Stop button by its label, and the reply's own aria-busy.
    $$: (selector) => (selector === "button" && page.stop ? [{ getAttribute: () => "停止回覆", offsetParent: {} }] : []),
    $: (selector, root) => (/aria-busy="true"/.test(selector) && root === reply && page.busy ? {} : null),
  };
  const api = vm.runInNewContext(`(() => {
    let replyMark = { sig: "", at: Date.now() };
    ${extract(/const stopButton = \(\) =>[\s\S]*?;\r?\n/)}
    ${extract(/const BUSY_TRUST_MS = .*/)}
    ${extract(/const BUSY_HIDDEN_MS = .*/)}
    ${extract(/const halted = .*/)}
    ${extract(/const BUSY = .*/)}
    ${extract(/const turnBusy = .*/)}
    ${extract(/const selfBusy = .*/)}
    ${extract(/const busyTrust = .*/)}
    ${extract(/const isGenerating = .*/)}
    return { isGenerating, halted, BUSY_TRUST_MS, BUSY_HIDDEN_MS, quiet: (ms) => { replyMark.at = Date.now() - ms; } };
  })()`.replace(/\r\n/g, "\n"), ctx);
  assert.equal(api.isGenerating(), true);            // no Stop button, but the reply is not finished
  page.busy = false;
  assert.equal(api.isGenerating(), false);
  page.stop = true;
  assert.equal(api.isGenerating(), true);            // the Stop button alone is enough
  page.stop = false;
  page.busy = true;
  api.quiet(api.BUSY_TRUST_MS + 1000);
  assert.equal(api.isGenerating(), false);           // nothing changed for too long to believe it
  // A hidden tab keeps the mark on a finished reply, so it is believed for seconds only.
  api.quiet(api.BUSY_HIDDEN_MS + 1000);
  assert.equal(api.isGenerating(), true);            // in view: still within the long trust
  document.hidden = true;
  assert.equal(api.isGenerating(), false);           // hidden and quiet: the reply is read
  api.quiet(api.BUSY_HIDDEN_MS - 2000);
  assert.equal(api.isGenerating(), true);            // hidden, but it changed moments ago
  page.busy = false;
  page.stop = true;
  api.quiet(api.BUSY_TRUST_MS + 1000);
  assert.equal(api.isGenerating(), true);            // a Stop button counts in a hidden tab as anywhere
  page.stop = false;
  page.busy = true;
  document.hidden = false;
  api.quiet(0);
  api.halted.add(reply);
  assert.equal(api.isGenerating(), false);           // a reply that was stopped is over
});

// pressSend() against a fake Gemini page. `onClick(page, n)` is what the n-th
// press on Send does to the page. `page.reply` is the text of Gemini's newest
// reply; the fake tick below notes its changes as tick() does.
function loadSend(onClick, { checkMs = 40, slowMs = 40, giveUpMs = 5000, quietMs = 60 } = {}) {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const page = { draft: "[GeminiForge result]", queries: 2, generating: false, reply: "done", clicks: 0, clickedWhileGenerating: 0, modelChecks: 0, logs: [], notices: [] };
  const button = {
    disabled: false,
    getAttribute: () => null,
    click() {
      page.clicks++;
      if (page.generating) page.clickedWhileGenerating++;
      onClick(page, page.clicks);
    },
  };
  const ctx = {
    Date, Promise, Error, setTimeout, Infinity,
    document: { hidden: false },
    editor: () => ({ innerText: page.draft }),
    sendButton: () => button,
    isGenerating: () => page.generating,
    responses: () => [{ innerText: page.reply }],
    queries: () => new Array(page.queries),
    t: (key) => key,
    log: (line) => page.logs.push(line),
    notify: (title) => page.notices.push(title),
    setStatus: () => {},
    keepModel: async () => { page.modelChecks++; },
  };
  assert.match(extract(/const SEND_TRIES = .*/), /= 3;/);
  const api = vm.runInNewContext(`(() => {
    let live = false;
    const SEND_TRIES = 3;
    const SEND_CHECK_MS = ${checkMs};
    const SEND_WAIT_MS = 200;
    const SEND_SLOW_MS = ${slowMs};
    const SEND_GIVE_UP_MS = ${giveUpMs};
    const QUIET_MS = ${quietMs};
    ${extract(/const localSleep = .*/)}
    ${extract(/async function sleep\(ms\) \{[\s\S]*?\n  \}/)}
    ${extract(/async function waitFor\(fn[\s\S]*?\n  \}/)}
    ${extract(/let replyMark = .*/)}
    ${extract(/function noteProgress\(now = Date\.now\(\)\) \{[\s\S]*?\n  \}/)}
    ${extract(/const writing = .*/)}
    ${extract(/class ReplyResumed extends Error \{\}/)}
    ${extract(/const draftText = .*/)}
    ${extract(/async function pressSend\(stillCurrent = \(\) => true, resumed = \(\) => false\) \{[\s\S]*?\n  \}/)}
    return { pressSend, noteProgress, ReplyResumed };
  })()`, ctx);
  api.noteProgress(Date.now() - 10000); // the reply on the page has been there a while
  const ticking = setInterval(() => api.noteProgress(), 10);
  const pressSend = (...args) => api.pressSend(...args).finally(() => clearInterval(ticking));
  return { page, pressSend, ReplyResumed: api.ReplyResumed };
}
const sends = (page) => { page.draft = ""; page.queries++; };

test("pressSend presses Send again while the message is still in the editor", async () => {
  // Gemini takes the message at once.
  let { page, pressSend } = loadSend(sends);
  await pressSend();
  assert.equal(page.clicks, 1);
  assert.deepStrictEqual(page.logs, []);

  // The first press does nothing: the message is still there, so it is pressed again.
  ({ page, pressSend } = loadSend((p, n) => { if (n === 2) sends(p); }));
  await pressSend();
  assert.equal(page.clicks, 2);
  assert.equal(page.logs.length, 1);
  assert.match(page.logs[0], /sendRetry/);
  assert.equal(page.modelChecks, 2);                // the model is looked at before each press
});

test("pressSend tells the user after three presses, keeps pressing, and gives up in the end", async () => {
  // Gemini takes the sixth press: the user was told once, after the third.
  let { page, pressSend } = loadSend((p, n) => { if (n === 6) sends(p); });
  await pressSend();
  assert.equal(page.clicks, 6);
  assert.deepStrictEqual(page.notices, ["sendWaiting"]);
  assert.equal(page.logs.filter((l) => /sendRetry/.test(l)).length, 2);
  assert.equal(page.logs.filter((l) => /sendWaiting/.test(l)).length, 1);

  // No press gets it out: the run ends with an error instead of waiting for good.
  ({ page, pressSend } = loadSend(() => {}, { giveUpMs: 1500 }));
  await assert.rejects(pressSend(), /sendStuck/);
  assert.ok(page.clicks > 3);
  assert.deepStrictEqual(page.notices, ["sendWaiting"]);
});

test("pressSend does not press twice for a message that left late, or a chat that moved on", async () => {
  // Gemini took the message and is answering, but the editor empties only
  // after the check gave up waiting: no second press, which would be on Stop.
  let { page, pressSend } = loadSend((p) => { p.generating = true; setTimeout(() => sends(p), 300); });
  await pressSend();
  assert.equal(page.clicks, 1);
  assert.equal(page.draft, "");
  assert.deepStrictEqual(page.logs, []);

  // A new chat's first message moves the chat to its own address.
  let current = true;
  ({ page, pressSend } = loadSend(() => { current = false; }));
  await pressSend(() => current);
  assert.equal(page.clicks, 1);

  // A chat that changed before the press is still a cancelled send.
  ({ page, pressSend } = loadSend(sends));
  await assert.rejects(pressSend(() => false), /cancelSend/);
  assert.equal(page.clicks, 0);
});

test("pressSend waits for Gemini to finish its reply before pressing Send", async () => {
  const { page, pressSend } = loadSend(sends);
  page.generating = true;
  setTimeout(() => { page.generating = false; }, 300);
  const start = Date.now();
  await pressSend();
  assert.ok(Date.now() - start >= 250);
  assert.equal(page.clicks, 1);
  assert.equal(page.clickedWhileGenerating, 0);
});

test("pressSend waits out a reply Gemini is still writing with no Stop button", async () => {
  // No Stop button, but the reply keeps growing for a while: far longer than
  // three checks. Gemini takes no press until it is done.
  let writing = true;
  const { page, pressSend } = loadSend((p) => { if (!writing) sends(p); });
  const grow = setInterval(() => { page.reply += "more "; }, 20);
  setTimeout(() => { clearInterval(grow); writing = false; }, 350);
  await pressSend();
  assert.equal(page.draft, "");
  assert.deepStrictEqual(page.notices, []);                       // the user was not bothered
  assert.equal(page.logs.filter((l) => /sendWaiting|sendStuck/.test(l)).length, 0);
});

test("pressSend stops when the reply its message answers turns out to be unfinished", async () => {
  const { page, pressSend, ReplyResumed } = loadSend(() => {});
  const read = page.reply;
  setTimeout(() => { page.reply += " and more"; }, 60);
  await assert.rejects(pressSend(() => true, () => page.reply !== read), (e) => e instanceof ReplyResumed);
  assert.equal(page.draft, "[GeminiForge result]"); // pressSend leaves the editor to its caller
});

test("hitToolLimit spots Gemini saying it ran out of tool calls for the reply, in every language", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const hitToolLimit = vm.runInNewContext(`(() => {
    ${extract(/const TOOL_LIMIT = \[[\s\S]*?\n  \];/)}
    ${extract(/const hitToolLimit = .*/)}
    return hitToolLimit;
  })()`);
  const hits = [
    "已在 Chrome 的 GSC 完成 Sitemap 重送與第 1 頁的索引申請，這輪剛好達到單回合工具呼叫上限，剩下 5 頁待續：",
    "工具呼叫次數已用完，請回覆「繼續」。",
    "本轮工具调用已达上限，剩余的页面下一轮处理。",
    "I've hit the tool call limit for this turn, so 5 pages are left.",
    "This reply reached the maximum number of tool calls.",
    "1 回の応答でのツール呼び出しの上限に達しました。",
    "이번 응답의 도구 호출 한도에 도달했습니다.",
  ];
  for (const text of hits) assert.equal(hitToolLimit(text), true, text);
  const misses = [
    "已完成全部 6 頁的索引申請。",
    "工具執行失敗：找不到檔案。",
    "I called the tool and the build passed.",
    "已達 Gemini 用量上限，重設前可能無法回覆。",
    "The page limit is 50 results; I used the search tool twice.",
  ];
  for (const text of misses) assert.equal(hitToolLimit(text), false, text);
});

test("a reply is blank only when nothing but Gemini's hidden label is in it", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  // A fake model-response: the label, the answer area and anything else in it.
  const reply = ({ answer = "", markup = answer, extra = "", media = false, noBody = false } = {}) => {
    const label = { textContent: "Gemini 說了" };
    const body = { innerText: answer, textContent: markup };
    return {
      innerText: ["Gemini 說了", answer, extra].filter(Boolean).join("\n"),
      find(selector) {
        if (/\bmessage-content\b/.test(selector)) return noBody ? null : body;
        if (selector === "img, video, canvas") return media ? {} : null;
        return null;
      },
      findAll(selector) { return selector.includes(".cdk-visually-hidden") ? [label] : []; },
    };
  };
  const document = { hidden: false };
  const { replyText, isBlank } = vm.runInNewContext(`(() => {
    const $ = (s, root) => root.find(s);
    const $$ = (s, root) => root.findAll(s);
    ${extract(/const written = \(node\) => \{[\s\S]*?\n  \};/)}
    ${extract(/const BODY = .*/)}
    ${extract(/function replyText\(resp\) \{[\s\S]*?\n  \}/)}
    ${extract(/function withoutLabels\(resp\) \{[\s\S]*?\n  \}/)}
    ${extract(/const isBlank = .*/)}
    return { replyText, isBlank };
  })()`.replace(/\r\n/g, "\n"), { document });
  const check = (options) => { const r = reply(options); return isBlank(r, replyText(r)); };
  assert.equal(check(), true);                                          // what the user saw: an empty reply
  assert.equal(check({ noBody: true }), true);
  assert.equal(check({ answer: "Done." }), false);
  assert.equal(check({ answer: "", markup: "a table Gemini is not drawing" }), false);
  assert.equal(check({ extra: "Allow  Deny" }), false);                   // a permission request
  assert.equal(check({ media: true }), false);                           // a picture
  assert.equal(replyText(reply({ answer: "Done." })), "Done.");
  assert.equal(replyText(reply({ noBody: true, extra: "card text" })), "card text");
  // In view, what is shown is the reply, whatever else the markup holds.
  assert.equal(replyText(reply({ answer: "Done.", markup: "Done. Copy code" })), "Done.");
  // A hidden tab shows only the first piece of a reply; the markup has it all.
  document.hidden = true;
  assert.equal(replyText(reply({ answer: "I will", markup: "I will read the file." })), "I will read the file.");
  assert.equal(replyText(reply({ answer: "Done.", markup: "Done." })), "Done.");
});

test("a tool block is read from a reply a hidden tab shows only the start of", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const json = '{"gf_tool": "run", "args": {"command": "echo hi"}}';
  const document = { hidden: true };
  const load = () => vm.runInNewContext(`(() => {
    const $ = (s, root) => root.find(s);
    const $$ = (s, root) => root.findAll(s);
    ${extract(/const written = \(node\) => \{[\s\S]*?\n  \};/)}
    ${extract(/function repairJson\(s\) \{[\s\S]*?\n  \}/)}
    ${extract(/function tryParse\(s\) \{[\s\S]*?\n  \}/)}
    ${extract(/function parseError\(s\) \{[\s\S]*?\n  \}/)}
    ${extract(/function scanObjects\(text, bad = \[\]\) \{[\s\S]*?\n  \}/)}
    ${extract(/const badBlock = .*/)}
    ${extract(/function normalize\(obj\) \{[\s\S]*?\n  \}/)}
    ${extract(/const BODY = .*/)}
    ${extract(/function extractCalls\(resp, bad = \[\]\) \{[\s\S]*?\n  \}/)}
    return { extractCalls };
  })()`.replace(/\r\n/g, "\n"), { document, JSON, Object, Array, Math });
  const reply = (codes, shown, markup) => {
    const body = { innerText: shown, textContent: markup, findAll: (s) => (s === "code" ? codes : []) };
    return { find: (s) => (/\bmessage-content\b/.test(s) ? body : null) };
  };
  const { extractCalls } = load();
  // The code block is drawn, but only its first piece is shown.
  const half = { innerText: json.slice(0, 20), textContent: json };
  assert.deepStrictEqual(clone(extractCalls(reply([half], "Running it.", "Running it." + json))), [{ tool: "run", args: { command: "echo hi" } }]);
  // No code block at all: the JSON sits in the text, past what is shown.
  assert.deepStrictEqual(clone(extractCalls(reply([], "Running it.", "Running it. " + json))), [{ tool: "run", args: { command: "echo hi" } }]);
  // In view, a block still being shown is not read ahead of what the user sees.
  document.hidden = false;
  const bad = [];
  assert.deepStrictEqual(clone(extractCalls(reply([half], "Running it.", "Running it." + json), bad)), []);
  assert.equal(bad.length, 1);
});

test("accountIndex reads the /u/N prefix and defaults to the first account", () => {
  const line = contentSrc.match(/const accountIndex = .*/);
  assert.ok(line, "Missing accountIndex");
  const accountIndex = vm.runInNewContext(`(() => { ${line[0]} return accountIndex; })()`, { location: { pathname: "/app" } });
  assert.equal(accountIndex(), 0);
  assert.equal(accountIndex("/app/abc123"), 0);
  assert.equal(accountIndex("/u/2/app"), 2);
  assert.equal(accountIndex("/u/1"), 1);
  assert.equal(accountIndex("/gem/u/3/app"), 0);
});

test("appConsent finds the No of Gemini's card asking to use the GeminiForge app, in every language", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const appConsent = vm.runInNewContext(`(() => {
    const $$ = (s, root) => root.findAll(s);
    ${extract(/const APP_DECLINE = .*/)}
    ${extract(/const APP_ALLOW = .*/)}
    ${extract(/function appConsent\(resp\) \{[\s\S]*?\n  \}/)}
    return appConsent;
  })()`);
  const button = (text, shown = true) => ({ innerText: text, offsetParent: shown ? {} : null });
  const reply = (text, labels, { inTurn = false } = {}) => {
    const buttons = labels.map((l) => (typeof l === "string" ? button(l) : l));
    const turn = { innerText: text, findAll: (s) => (s === "button" ? buttons : []) };
    const resp = inTurn
      ? { innerText: "", closest: () => turn, findAll: () => [] }
      : { ...turn, closest: () => null };
    return { resp, buttons };
  };
  const cards = [
    ["首先，您需要连接至 GeminiForge。\nGeminiForge\nGemini 可以使用這個應用程式，協助處理你的要求", ["不用了，謝謝", "繼續"]],
    ["需要连接 GeminiForge", ["不用了，谢谢", "继续"]],
    ["Connect GeminiForge to continue", ["No thanks", "Continue"]],
    ["GeminiForge を使用します", ["いいえ", "続行"]],
    ["GeminiForge 앱을 사용합니다", ["아니요", "계속"]],
  ];
  for (const [text, labels] of cards) {
    const { resp, buttons } = reply(text, labels);
    assert.equal(appConsent(resp), buttons[0], text);
  }
  {
    const { resp, buttons } = reply("GeminiForge", ["No thanks", "Continue"], { inTurn: true });
    assert.equal(appConsent(resp), buttons[0]);                          // the card sits beside the reply
  }
  assert.equal(appConsent(reply("Connect Gmail to continue", ["No thanks", "Continue"]).resp), null);   // another app
  assert.equal(appConsent(reply("GeminiForge finished the task.", ["Continue"]).resp), null);          // no card
  assert.equal(appConsent(reply("GeminiForge", ["Allow", "Deny"]).resp), null);
  assert.equal(appConsent(reply("GeminiForge", [button("No thanks", false), "Continue"]).resp), null);  // hidden
  assert.equal(appConsent(null), null);
});

test("the app card is turned down in a gf_tool chat after the user's own message too, never in an @GeminiForge chat", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  let queries = [];
  const chat = vm.runInNewContext(`(() => {
    ${extract(/const hasPrompt = .*/)}
    ${extract(/const isToolMsg = .*/)}
    ${extract(/const mentionsApp = [\s\S]*?\)\)\);/)}
    ${extract(/const appChat = .*/)}
    ${extract(/const toolChat = .*/)}
    return { appChat, toolChat };
  })()`, { $$: () => [], queries: () => queries, queryText: (q) => q.text });
  const q = (text) => ({ text });
  const decline = (steps) => !!((steps || chat.toolChat()) && !chat.appChat());

  queries = [q("【本機 JSON 工具模式（gf_tool）】 ...\n\n我的需求：整理 D:\\videos"), q("[gf_tool 結果]\n..."), q("好")];
  assert.equal(decline(0), true);                       // new gf_tool format
  queries = [q("[GeminiForge 工具模式] ...\n\n我的需求：整理 D:\\videos"), q("[GeminiForge 結果]\n..."), q("好")];
  assert.equal(decline(0), true);                       // legacy format after a finished run
  queries = [q("整理 D:\\videos"), q("[gf_tool results]\n..."), q("ok")];
  assert.equal(decline(0), true);                       // instructions scrolled out, results still there
  queries = [q("整理 D:\\videos"), q("[GeminiForge result]\n..."), q("ok")];
  assert.equal(decline(0), true);                       // legacy results still recognized
  queries = [q("organize D:\\videos"), q("[Auto-continue] ..."), q("ok")];
  assert.equal(decline(0), false);                      // auto-continue alone does not imply gf_tool mode
  queries = [q("# Local JSON tool mode (gf_tool) ..."), q("@GeminiForge list the files")];
  assert.equal(decline(0), false);                      // the user asked for the app
  queries = [q("@GeminiForge 整理 D:\\videos"), q("[gf_tool 結果]\n..."), q("好")];
  assert.equal(decline(5), false);                      // an app chat from the start
  queries = [q("what's the weather"), q("ok")];
  assert.equal(decline(0), false);                      // an ordinary chat
  assert.equal(decline(3), true);                       // mid-run, as before
});

test("prompts and chat-sent messages do not mention GeminiForge, and every prompt matches hasPrompt", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const hasPrompt = vm.runInNewContext(`(() => { ${extract(/const hasPrompt = .*/)} return hasPrompt; })()`);
  for (const sub of ["", "unix"]) {
    const dir = path.join(root, "extension", "prompts", sub);
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      const text = fs.readFileSync(path.join(dir, name), "utf8");
      assert.equal(hasPrompt(text), true, `${sub}/${name} should match hasPrompt`);
      assert.ok(!/GeminiForge/i.test(text), `${sub}/${name} should not mention GeminiForge`);
    }
  }
  const locales = path.join(root, "extension", "_locales");
  for (const locale of fs.readdirSync(locales)) {
    const msgs = JSON.parse(fs.readFileSync(path.join(locales, locale, "messages.json"), "utf8"));
    for (const key of ["result", "next", "stallNudge", "blankNudge", "autoContinueText", "appRedirectText"]) {
      assert.ok(!/GeminiForge/i.test(msgs[key].message), `${locale}.${key} should not mention GeminiForge`);
    }
  }
});

test("backToJson sends the redirect nudge even when declining mutates the card DOM, and skips it when Gemini writes a new reply", async () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  function make({ body = "Connect to GeminiForge", onClick = () => {} } = {}) {
    const resp = { body: body === null ? null : { innerText: body, textContent: body } };
    const list = [resp];
    const track = new WeakMap([[resp, { text: body || "", stable: 2, blank: false, ended: { markup: body || "", steps: 2 } }]]);
    const ctx = {
      Date, setTimeout,
      document: { hidden: false },
      location: { href: "https://gemini.google.com/app/abc" },
      state: { abort: false },
      live: false,
      appRedirects: 0,
      MAX_APP_REDIRECTS: 2,
      track,
      generating: false,
      draft: "",
      inserted: [],
      sent: 0,
      statuses: [],
      logs: [],
      $: (s, root) => (/\bmessage-content\b/.test(s) ? root?.body || null : null),
      responses: () => list,
      sameConversation: () => true,
      isGenerating: () => ctx.generating,
      draftText: () => ctx.draft,
      t: (k) => k,
      setStatus: (k) => ctx.statuses.push(k),
      log: (m) => ctx.logs.push(m),
      insertText: (txt) => { ctx.inserted.push(txt); ctx.draft = txt; },
      pressSend: async () => { ctx.sent++; ctx.draft = ""; },
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))),
    };
    vm.runInNewContext([
      extract(/async function waitFor\([\s\S]*?\n  \}/),
      extract(/const written = [\s\S]*?\n  \};/),
      extract(/const APP_WAIT_MS = .*/).replace("4000", "40"),
      extract(/const APP_BUSY_MS = .*/).replace("15000", "80"),
      extract(/const BODY = .*/),
      extract(/const bodyText = .*/),
      extract(/async function backToJson\(no\) \{[\s\S]*?\n  \}/),
      "this.backToJson = backToJson;",
    ].join("\n"), ctx);
    return { ctx, resp, list, no: { click: () => onClick({ ctx, resp, list }) } };
  }

  // Case 1: card buttons turn into "Declined" (outside message-content), message-content stays unchanged -> must send appRedirectText.
  {
    const { ctx, no } = make({ body: "この拡張機能を有効にするには、GeminiForge に接続する必要があります。" });
    await ctx.backToJson(no);
    assert.deepStrictEqual(ctx.inserted, ["appRedirectText"]);
    assert.equal(ctx.sent, 1);
  }
  // Case 2: bare card with no message-content -> must still send appRedirectText.
  {
    const { ctx, no } = make({ body: null });
    await ctx.backToJson(no);
    assert.deepStrictEqual(ctx.inserted, ["appRedirectText"]);
    assert.equal(ctx.sent, 1);
  }
  // Case 3: brief aria-busy flicker while declining without writing new text -> waits for it to clear, then sends appRedirectText.
  {
    const { ctx, no } = make({
      onClick: ({ ctx: c }) => { c.generating = true; setTimeout(() => { c.generating = false; }, 55); },
    });
    await ctx.backToJson(no);
    assert.deepStrictEqual(ctx.inserted, ["appRedirectText"]);
    assert.equal(ctx.sent, 1);
  }
  // Case 4: Gemini actually continues on its own by writing into message-content -> no nudge sent, rec.ended cleared so tick reads it.
  {
    const { ctx, resp, no } = make({
      onClick: ({ resp: r }) => { setTimeout(() => { r.body.innerText = '{"gf_tool":"screenshot","args":{}}'; }, 15); },
    });
    await ctx.backToJson(no);
    assert.deepStrictEqual(ctx.inserted, []);
    assert.equal(ctx.sent, 0);
    assert.equal(ctx.track.get(resp).ended, null);
    assert.equal(ctx.live, true);
  }
  // Case 5: Gemini adds a new model-response on its own -> no nudge sent.
  {
    const { ctx, no } = make({
      onClick: ({ list }) => { setTimeout(() => { list.push({ body: { innerText: "continuing", textContent: "continuing" } }); }, 15); },
    });
    await ctx.backToJson(no);
    assert.deepStrictEqual(ctx.inserted, []);
    assert.equal(ctx.sent, 0);
    assert.equal(ctx.live, true);
  }
});

// Gemini's mode picker, and the logic that tells its own change of model from the user's.
function loadModel({ keepModel = true, newChatModel = false } = {}) {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const page = { name: "Neon", level: "", picker: true, generating: false, replies: 3, queries: 3, path: "/app/abc123", account: 0, stored: [], logs: [], notices: [], status: [], picks: [], pick: (want) => { page.name = want.name; page.level = want.level; } };
  const button = {
    find: (s) => (s === ".picker-primary-text" ? { textContent: ` ${page.name} ` } : page.level ? { textContent: page.level } : null),
  };
  const ctx = {
    Date, page,
    state: { enabled: true, keepModel, newChatModel },
    modeButton: () => (page.picker ? button : null),
    $: (s, root) => root.find(s),
    $$: () => new Array(page.queries),
    queries: () => new Array(page.queries),
    location: { get pathname() { return page.path; } },
    accountIndex: () => page.account,
    chrome: { storage: { local: { set: (v) => page.stored.push(JSON.parse(JSON.stringify(v))) } } },
    isGenerating: () => page.generating,
    responses: () => new Array(page.replies),
    t: (key, v = {}) => `${key}:${Object.values(v).join(">")}`,
    log: (line) => page.logs.push(line),
    notify: (title) => page.notices.push(title),
    setStatus: (key) => page.status.push(key),
    pickModel: async (want) => { page.picks.push(want.name + "/" + want.level); page.pick(want); },
    closeModeMenu: async () => {},
    editor: () => null,
    sleep: async () => {},
    MODEL_SETTLE_MS: 0,
  };
  const api = vm.runInNewContext(`(() => {
    let live = false;
    ${extract(/const MODEL_TOUCH_MS = .*/)}
    ${extract(/const MODEL_TICKS = .*/)}
    ${extract(/const MODEL_TRIES = .*/)}
    ${extract(/const MODEL_RETRY_MS = .*/)}
    ${extract(/const tidy = .*/)}
    ${extract(/function pickedModel\(\) \{[\s\S]*?\n  \}/)}
    ${extract(/const modelName = .*/)}
    ${extract(/const sameModel = .*/)}
    ${extract(/const newModel = .*/)}
    let model = newModel();
    let preferred = {};
    ${extract(/const preferredModel = .*/)}
    ${extract(/function prefer\(m\) \{[\s\S]*?\n  \}/)}
    ${extract(/const freshChat = .*/)}
    ${extract(/function watchModel\(\) \{[\s\S]*?\n  \}/)}
    ${extract(/async function restoreModel\(\) \{[\s\S]*?\n  \}/)}
    ${extract(/async function keepModel\(\) \{[\s\S]*?\n  \}/)}
    return { watchModel, restoreModel, keepModel, pickedModel, model: () => model, setLive: (v) => { live = v; }, MODEL_TICKS,
      preferred: () => preferred, setPreferred: (v) => { preferred = v; }, newChat: () => { model = newModel(); } };
  })()`, ctx);
  const watch = (n = 1) => { for (let i = 0; i < n; i++) api.watchModel(); };
  return { page, watch, state: ctx.state, ...api };
}

test("pickedModel reads the model and its thinking level off Gemini's mode picker", () => {
  const { page, pickedModel } = loadModel();
  assert.deepEqual(clone(pickedModel()), { name: "Neon", level: "" });
  page.name = "Hydrogen";
  page.level = "高";
  assert.deepEqual(clone(pickedModel()), { name: "Hydrogen", level: "高" });
  page.picker = false;
  assert.equal(pickedModel(), null);
});

test("a model changed while a reply is awaited, with no press at the picker, is Gemini's doing", () => {
  let { page, watch, model, setLive, state, MODEL_TICKS } = loadModel();
  watch();
  assert.deepEqual(clone(model().wanted), { name: "Neon", level: "" });

  // In a chat that is only being read, a change is the chat's own model or the user's: taken as it is.
  page.name = "Carbon";
  watch(MODEL_TICKS + 1);
  assert.deepEqual(clone(model().wanted), { name: "Carbon", level: "" });
  assert.deepEqual(page.logs, []);

  // The picker drawn again for a moment during a run is nothing.
  setLive(true);
  page.name = "Hydrogen";
  watch(MODEL_TICKS - 1);
  page.name = "Carbon";
  watch(MODEL_TICKS + 1);
  assert.equal(model().lost, null);
  assert.deepEqual(page.logs, []);

  // Gemini answers with another model: told once, and kept to put back.
  page.name = "Hydrogen";
  page.level = "高";
  watch(MODEL_TICKS - 1);
  assert.equal(model().lost, null);
  watch(5);
  assert.deepEqual(page.logs, ["⚠️ modelChanged:Carbon>Hydrogen 高"]);
  assert.deepEqual(clone(model().lost), { name: "Hydrogen", level: "高" });
  assert.deepEqual(clone(model().wanted), { name: "Carbon", level: "" });
  assert.deepEqual(page.notices, []);
  // ... and it stays so after the run is over, until it is put back.
  setLive(false);
  watch(3);
  assert.deepEqual(clone(model().wanted), { name: "Carbon", level: "" });
  assert.ok(model().lost);
  // The option turned off before that: the new model is the one from then on.
  state.keepModel = false;
  watch();
  assert.equal(model().lost, null);
  assert.deepEqual(clone(model().wanted), { name: "Hydrogen", level: "高" });

  // The user choosing a model in the middle of a run is the user's choice.
  ({ page, watch, model, setLive, MODEL_TICKS } = loadModel());
  watch();
  setLive(true);
  model().touched = Date.now();
  page.name = "Hydrogen";
  watch(MODEL_TICKS + 1);
  assert.deepEqual(clone(model().wanted), { name: "Hydrogen", level: "" });
  assert.equal(model().lost, null);
  assert.deepEqual(page.logs, []);

  // Seen while Gemini writes, in a tab that did not send the message.
  ({ page, watch, model } = loadModel());
  watch();
  page.generating = true;
  page.level = "高";
  watch(MODEL_TICKS);
  assert.deepEqual(clone(model().lost), { name: "Neon", level: "高" });

  // With the option off the user is only told, and the new model is the one from then on.
  ({ page, watch, model, setLive, MODEL_TICKS } = loadModel({ keepModel: false }));
  watch();
  setLive(true);
  page.name = "Hydrogen";
  watch(MODEL_TICKS + 3);
  assert.deepEqual(page.logs, ["⚠️ modelChanged:Neon>Hydrogen"]);
  assert.deepEqual(page.notices, ["modelChanged:Neon>Hydrogen"]);
  assert.equal(model().lost, null);
  assert.deepEqual(clone(model().wanted), { name: "Hydrogen", level: "" });
});

test("restoreModel puts the picker back once per reply and says so when it cannot", async () => {
  const { page, watch, model, setLive, restoreModel, keepModel, MODEL_TICKS } = loadModel();
  watch();
  setLive(true);
  const geminiPicks = (name, level) => { page.name = name; page.level = level; watch(MODEL_TICKS); };

  geminiPicks("Hydrogen", "高");
  await restoreModel();
  assert.deepEqual(page.picks, ["Neon/"]);
  assert.deepEqual(clone(model().wanted), { name: "Neon", level: "" });
  assert.equal(model().lost, null);
  assert.equal(page.logs.at(-1), "↩️ modelRestored:Neon");
  watch(3);
  assert.equal(model().lost, null);

  // Changed again with no reply in between: not fought over.
  geminiPicks("Hydrogen", "高");
  await restoreModel();
  assert.deepEqual(page.picks, ["Neon/"]);
  assert.equal(page.logs.at(-1), "⚠️ modelRestoreFailed:Neon>Hydrogen 高");
  assert.deepEqual(page.notices, ["modelRestoreFailed:Neon>Hydrogen 高"]);
  const told = page.logs.length;
  watch(10);
  assert.equal(model().lost, null);                 // and not reported or tried again
  assert.equal(page.logs.length, told);

  // After the next reply it is put back again; keepModel() does it before a message is sent.
  page.replies++;
  geminiPicks("Carbon", "");
  await keepModel();
  assert.deepEqual(page.picks, ["Neon/", "Neon/"]);
  assert.equal(page.name, "Neon");
  assert.equal(page.logs.at(-1), "↩️ modelRestored:Neon");

  // A menu that takes no press the first time: tried once more, and nothing said of the first go.
  page.replies++;
  let presses = 0;
  page.pick = (want) => { if (++presses > 1) { page.name = want.name; page.level = want.level; } };
  geminiPicks("Hydrogen", "高");
  const said = page.logs.length;
  await restoreModel();
  assert.deepEqual(clone(model().lost), { name: "Hydrogen", level: "高" });   // still to be put back
  assert.ok(model().retryAt > Date.now());                                    // but not at once
  assert.equal(page.logs.length, said);
  await restoreModel();
  assert.equal(page.name, "Neon");
  assert.equal(model().lost, null);
  assert.equal(page.logs.at(-1), "↩️ modelRestored:Neon");
  assert.deepEqual(page.notices, ["modelRestoreFailed:Neon>Hydrogen 高"]);     // only the one from before

  // A model the menu no longer offers: the user is told, the message still goes out.
  page.replies++;
  page.pick = () => {};
  page.picks.length = 0;
  geminiPicks("Hydrogen", "");
  await keepModel();
  assert.equal(page.picks.length, 2);
  assert.equal(page.logs.at(-1), "⚠️ modelRestoreFailed:Neon>Hydrogen");
  await keepModel();                                // nothing left to do
  assert.equal(page.picks.length, 2);

  // The model is back, but not the level that had not been showing: in the end it is taken as it is.
  page.replies++;
  page.pick = (want) => { page.name = want.name; page.level = "高"; };
  geminiPicks("Carbon", "高");
  await restoreModel();
  assert.deepEqual(clone(model().wanted), { name: "Neon", level: "" });
  assert.deepEqual(clone(model().lost), { name: "Neon", level: "高" });
  await restoreModel();
  assert.deepEqual(clone(model().wanted), { name: "Neon", level: "高" });
  assert.equal(model().lost, null);
  assert.equal(page.logs.at(-1), "↩️ modelRestored:Neon 高");
});

test("a model the user picks by hand is remembered for new chats, for each account", () => {
  const { page, watch, model, setLive, preferred, MODEL_TICKS } = loadModel({ newChatModel: true });
  const userPicks = (name, level) => { model().touched = Date.now(); page.name = name; page.level = level; watch(); };
  watch();
  assert.deepEqual(clone(preferred()), {});            // what a chat happens to show is not a choice

  userPicks("Hydrogen", "高");
  assert.deepEqual(clone(preferred()), { 0: { name: "Hydrogen", level: "高" } });
  assert.deepEqual(page.stored, [{ preferredModel: { 0: { name: "Hydrogen", level: "高" } } }]);
  assert.deepEqual(page.logs, ["📌 modelRemembered:Hydrogen 高"]);
  watch(3);                                             // the press is still recent, the model is the same
  assert.equal(page.stored.length, 1);
  assert.equal(page.logs.length, 1);

  // Gemini's own change during a run is not the user's choice.
  model().touched = 0;
  setLive(true);
  page.name = "Carbon";
  page.level = "";
  watch(MODEL_TICKS + 1);
  assert.deepEqual(clone(preferred()), { 0: { name: "Hydrogen", level: "高" } });
  assert.equal(page.stored.length, 1);

  // Another account keeps its own.
  page.account = 2;
  userPicks("Neon", "");
  assert.deepEqual(clone(preferred()), { 0: { name: "Hydrogen", level: "高" }, 2: { name: "Neon", level: "" } });
});

test("a new chat that starts on another model is put on the one the user picked", async () => {
  const mine = { 0: { name: "Hydrogen", level: "高" } };
  const open = (options = { newChatModel: true }) => {
    const m = loadModel(options);
    m.setPreferred(clone(mine));
    Object.assign(m.page, { path: "/app", replies: 0, queries: 0 });
    return m;
  };
  let { page, watch, model, restoreModel, state, preferred, newChat, MODEL_TICKS } = open();

  watch(MODEL_TICKS - 1);                               // the picker may still be drawing
  assert.equal(model().lost, null);
  watch();
  assert.deepEqual(page.logs, ["⚠️ modelNewChat:Neon>Hydrogen 高"]);
  assert.deepEqual(clone(model().wanted), { name: "Hydrogen", level: "高" });
  assert.deepEqual(clone(model().lost), { name: "Neon", level: "" });
  assert.equal(model().opening, true);
  watch(5);                                             // said once, and left to be put back
  assert.equal(page.logs.length, 1);
  await restoreModel();
  assert.deepEqual(page.picks, ["Hydrogen/高"]);
  assert.equal(page.logs.at(-1), "↩️ modelRestored:Hydrogen 高");
  assert.equal(model().lost, null);
  assert.equal(model().opening, false);
  watch(5);
  assert.equal(page.logs.length, 2);
  assert.deepEqual(clone(preferred()), mine);           // the panel's own press is not the user's choice
  assert.deepEqual(page.stored, []);

  // The next new chat is looked at afresh, also on an account's own address.
  newChat();
  page.name = "Neon";
  page.level = "";
  page.path = "/u/0/app/";
  watch(MODEL_TICKS);
  assert.ok(model().lost);

  // Left alone: a chat with messages, a Gem, an account with nothing remembered, the model already there.
  for (const change of [{ replies: 1 }, { queries: 1 }, { path: "/app/abc123" }, { path: "/gem/coding-partner" }, { account: 1 }, { name: "Hydrogen", level: "高" }]) {
    ({ page, watch, model } = open());
    Object.assign(page, change);
    watch(MODEL_TICKS + 3);
    assert.equal(model().lost, null, JSON.stringify(change));
    assert.deepEqual(page.logs, [], JSON.stringify(change));
  }

  // The option off: nothing is done, and a pick is remembered without a word.
  ({ page, watch, model, preferred } = open({ newChatModel: false }));
  watch(MODEL_TICKS + 3);
  assert.equal(model().lost, null);
  model().touched = Date.now();
  page.name = "Carbon";
  watch();
  assert.deepEqual(clone(preferred()), { 0: { name: "Carbon", level: "" } });
  assert.deepEqual(page.logs, []);

  // It works without the option for Gemini's changes during a reply.
  ({ page, watch, model, restoreModel } = open({ newChatModel: true, keepModel: false }));
  watch(MODEL_TICKS + 3);
  assert.ok(model().lost);
  await restoreModel();
  assert.equal(page.name, "Hydrogen");

  // Turned off while the picker waited to be put back: the chat keeps the model it has.
  ({ page, watch, model, state } = open());
  watch(MODEL_TICKS);
  assert.ok(model().lost);
  state.newChatModel = false;
  watch();
  assert.equal(model().lost, null);
  assert.deepEqual(clone(model().wanted), { name: "Neon", level: "" });

  // The user at the picker in the new chat: their choice there is the one, and is remembered.
  ({ page, watch, model, preferred } = open());
  watch(MODEL_TICKS);
  assert.ok(model().lost);
  model().touched = Date.now();
  page.name = "Carbon";
  watch(MODEL_TICKS + 3);
  assert.equal(model().lost, null);
  assert.deepEqual(clone(model().wanted), { name: "Carbon", level: "" });
  assert.deepEqual(clone(preferred()), { 0: { name: "Carbon", level: "" } });

  // A model Gemini will not give: said in the log, with no notification, and not tried at every tick.
  ({ page, watch, model, restoreModel } = open());
  page.pick = () => {};
  watch(MODEL_TICKS);
  await restoreModel();
  assert.ok(model().lost);                              // once more, a little later
  await restoreModel();
  assert.equal(page.picks.length, 2);
  assert.equal(page.logs.at(-1), "⚠️ modelRestoreFailed:Hydrogen 高>Neon");
  assert.deepEqual(page.notices, []);
  const said = page.logs.length;
  watch(10);
  assert.equal(model().lost, null);
  assert.equal(page.logs.length, said);
});

test("modeItem finds a model in the picker's menu by the name the picker shows", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const modeItem = vm.runInNewContext(`(() => {
    const $$ = (s, root) => root.findAll(s);
    ${extract(/const tidy = .*/)}
    ${extract(/const leafTexts = .*/)}
    ${extract(/function modeItem\(menu, name\) \{[\s\S]*?\n  \}/)}
    return modeItem;
  })()`);
  const leaf = (text) => ({ children: [], textContent: text });
  const menu = { findAll: () => items };
  const item = (label, sublabel, owner = menu) => ({
    label,
    closest: () => owner,
    findAll: () => [{ children: [1, 2], textContent: label + sublabel }, leaf(""), leaf(` ${label} `), leaf(sublabel)],
  });
  const items = [
    item("自動", "根據需求調整回覆"),
    item("輕量", "4 Neon Lite"),
    item("全天候貼心協助", "4 Hydrogen"),
    item("深入分析", "4 Neon"),
    item("高", "詳盡", {}),                      // a thinking level, in the submenu
  ];
  assert.equal(modeItem(menu, "Neon").label, "深入分析");
  assert.equal(modeItem(menu, "Neon Lite").label, "輕量");
  assert.equal(modeItem(menu, "Hydrogen").label, "全天候貼心協助");
  assert.equal(modeItem(menu, "自動").label, "自動");
  assert.equal(modeItem(menu, "4 Neon").label, "深入分析");
  assert.equal(modeItem(menu, "Carbon"), null);
  assert.equal(modeItem(menu, "高"), null);
});

test("every locale has the same message keys", () => {
  const dir = path.join(root, "extension", "_locales");
  const keysOf = (locale) => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, locale, "messages.json"), "utf8"))).sort();
  const en = keysOf("en");
  for (const key of ["stalled", "stallNudge", "stallGiveUp", "sendRetry", "sendStuck", "keepModel", "modelChanged", "modelRestored", "modelRestoreFailed", "newChatModel", "newChatModelHint", "modelNewChat", "modelRemembered"]) assert.ok(en.includes(key), key);
  for (const locale of fs.readdirSync(dir)) assert.deepStrictEqual(keysOf(locale), en, locale);
});

test("sameConversation treats /app -> /app/id as same chat and other chats as different", () => {
  const h = loadContentHelpers("https://gemini.google.com/app");
  const startUrl = "https://gemini.google.com/app";
  h.setHref("https://gemini.google.com/app/abc123");
  assert.equal(h.sameConversation(startUrl), true);

  const chatA = "https://gemini.google.com/app/abc123";
  h.setHref("https://gemini.google.com/app/def456");
  assert.equal(h.sameConversation(chatA), false);

  h.setHref("https://gemini.google.com/app");
  assert.equal(h.sameConversation(chatA), false);
});

test("shouldInject leaves Gemini's Tasks starter alone unless taskPrompt is on", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const make = (placeholder, text) => {
    const ed = { innerText: text, getAttribute: (name) => (name === "data-placeholder" ? placeholder : null) };
    const ctx = {
      bypassSend: false,
      state: { enabled: true, autoPrompt: true, taskPrompt: false },
      location: { pathname: "/app" },
      $$: () => [],
      queries: () => [],
      responses: () => [],
      editor: () => ed,
      hasPrompt: () => false,
    };
    vm.runInNewContext([
      extract(/const taskStarter = [\s\S]*?\?\.trim\(\) \|\| ""\);/),
      extract(/const mentionsApp = [\s\S]*?\)\)\);/),
      extract(/function shouldInject\(\) \{[\s\S]*?\n  \}/),
      "this.taskStarter = taskStarter; this.shouldInject = shouldInject;",
    ].join("\n"), ctx);
    return ctx;
  };
  for (const placeholder of ["說明要執行的任務", "说明要执行的任务", "タスクを説明", "작업을 설명", "Describe a task"]) {
    const c = make(placeholder, "look at D:\videos");
    assert.equal(c.taskStarter(c.editor()), true, placeholder);
    assert.equal(c.shouldInject(), false, placeholder);
    c.state.taskPrompt = true;
    assert.equal(c.shouldInject(), true, placeholder);
    c.state.autoPrompt = false; // the task toggle adds to the new-chat one, never replaces it
    assert.equal(c.shouldInject(), false, placeholder);
  }
  const chat = make("問問 Gemini", "hello");
  assert.equal(chat.taskStarter(chat.editor()), false);
  assert.equal(chat.shouldInject(), true);
  // The newer page's editor says it in aria-placeholder.
  const task = make(null, "look at D:\\videos");
  task.editor().getAttribute = (name) => (name === "aria-placeholder" ? "Describe a task" : null);
  assert.equal(task.taskStarter(task.editor()), true);
  assert.equal(task.shouldInject(), false);
});

// ------------------------------------------------------------ the newer Gemini page
// From December 2026 some accounts get a page of plain <section>s marked with
// data-test-id and a Lexical editor; the tests above use the older page.

// A fake Lexical editor: its state is the JSON Lexical exports, and the
// element it edits shows that state's text.
function loadLexical(initial = [{ type: "text", text: "typed" }]) {
  const textOf = (root) => root.children.map((p) => p.children.map((n) => (n.type === "linebreak" ? "\n" : n.text)).join("")).join("\n\n");
  let state = { root: { type: "root", children: [{ type: "paragraph", children: initial }] } };
  const listeners = {};
  const lexical = {
    getEditorState: () => ({ toJSON: () => JSON.parse(JSON.stringify(state)) }),
    parseEditorState: (json) => json,
    setEditorState: (next) => { state = next; },
  };
  const ed = {
    __lexicalEditor: lexical,
    parentElement: {},
    get textContent() { return textOf(state.root); },
    get innerText() { return textOf(state.root); },
    focus() {},
    dispatchEvent(event) {
      event.target = ed;
      for (const fn of listeners[event.type] || []) fn(event);
      return !event.defaultPrevented;
    },
  };
  class CustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.defaultPrevented = false; }
    preventDefault() { this.defaultPrevented = true; }
  }
  const document = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
  };
  const window = { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) };
  vm.runInNewContext(pageSrc, { window, document, JSON });
  const send = (type, detail) => !ed.dispatchEvent(new CustomEvent(type, { detail: detail && JSON.stringify(detail) }));
  return { ed, send, state: () => state };
}

test("page.js puts a text of many lines into the newer page's Lexical editor in one step, and empties it", () => {
  const end = loadLexical();
  assert.equal(end.send("geminiforge-insert", { text: "\n[gf_tool result]\r\n\tline 2\n1. kept", atStart: false }), true);
  assert.equal(end.ed.innerText, "typed\n[gf_tool result]\n\tline 2\n1. kept");
  const nodes = clone(end.state().root.children[0].children).map((n) => n.type);
  assert.deepStrictEqual(nodes, ["text", "linebreak", "text", "linebreak", "tab", "text", "linebreak", "text"]);

  const start = loadLexical();
  assert.equal(start.send("geminiforge-insert", { text: "PROMPT\n\n", atStart: true }), true);
  assert.equal(start.ed.innerText, "PROMPT\n\ntyped");

  // An @ chip already in the editor stays where it was.
  const chip = { type: "composer-mention", text: "GeminiForge" };
  const mention = loadLexical([chip, { type: "text", text: " list" }]);
  mention.send("geminiforge-insert", { text: "PROMPT\n", atStart: true });
  assert.deepStrictEqual(clone(mention.state().root.children[0].children.slice(-2)), [chip, { type: "text", text: " list" }]);

  assert.equal(end.send("geminiforge-clear"), true);
  assert.equal(end.ed.innerText, "");
  assert.equal(end.send("geminiforge-insert", { text: "", atStart: false }), false); // nothing to put in: left to content.js
});

test("the newer page's reply says it is being written with data-turn-status", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const { selfBusy, halted } = vm.runInNewContext(`(() => {
    const $ = () => null;
    ${extract(/const halted = .*/)}
    ${extract(/const BUSY = .*/)}
    ${extract(/const turnBusy = .*/)}
    ${extract(/const selfBusy = .*/)}
    return { selfBusy, halted };
  })()`, { WeakSet });
  const reply = (status) => ({ getAttribute: (name) => (name === "data-turn-status" ? status : null) });
  assert.equal(selfBusy(reply("pending")), true);
  assert.equal(selfBusy(reply("streaming")), true);
  assert.equal(selfBusy(reply("settled")), false);
  assert.equal(selfBusy(reply(null)), false);                 // the older page has no such mark
  const stopped = reply("streaming");
  halted.add(stopped);
  assert.equal(selfBusy(stopped), false);                     // a reply that was stopped is over
});

test("the newer page's icons are no text: not in the model's name, a message, or a reply that is blank", () => {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  // A tiny element tree that knows the attribute selectors these helpers use.
  const node = (attrs, kids = [], text = "") => {
    const n = { attrs, children: kids, parent: null };
    kids.forEach((k) => { k.parent = n; });
    n.textContent = kids.length ? kids.map((k) => k.textContent).join("") : text;
    n.innerText = kids.length ? kids.map((k) => k.innerText).filter(Boolean).join("\n") : text;
    n.matches = (sel) => sel.split(", ").some((s) => s === "*" || Object.entries(attrs).some(([k, v]) => s === `[${k}="${v}"]`));
    n.closest = (sel) => { for (let p = n; p; p = p.parent) if (p.matches(sel)) return p; return null; };
    n.all = () => kids.flatMap((k) => [k, ...k.all()]);
    return n;
  };
  const $$ = (sel, root) => root.all().filter((e) => e.matches(sel));
  const $ = (sel, root) => $$(sel, root)[0] || null;
  const button = node({}, [node({}, [], "Auto"), node({}, [node({ "aria-hidden": "true" }, [], "keyboard_arrow_down")])]);
  const api = vm.runInNewContext(`(() => {
    const modeButton = () => button;
    ${extract(/const tidy = .*/)}
    ${extract(/function pickedModel\(\) \{[\s\S]*?\n  \}/)}
    ${extract(/const written = \(node\) => \{[\s\S]*?\n  \};/)}
    ${extract(/const BODY = .*/)}
    ${extract(/function replyText\(resp\) \{[\s\S]*?\n  \}/)}
    ${extract(/function withoutLabels\(resp\) \{[\s\S]*?\n  \}/)}
    ${extract(/const isBlank = .*/)}
    ${extract(/function queryText\(node\) \{[\s\S]*?\n  \}/)}
    return { pickedModel, replyText, isBlank, queryText };
  })()`.replace(/\r\n/g, "\n"), { $, $$, button, document: { hidden: false } });
  assert.deepEqual(clone(api.pickedModel()), { name: "Auto", level: "" });

  const bar = () => node({ "data-testid": "chat-response-action-bar" }, ["thumb_up", "thumb_down", "content_copy"].map((w) => node({ "aria-hidden": "true" }, [], w)));
  const empty = node({ "data-test-id": "model-response" }, [bar()]);
  assert.equal(api.isBlank(empty, api.replyText(empty)), true);   // only the buttons: an empty reply
  const answered = node({ "data-test-id": "model-response" }, [node({ "data-model-response-turn-id": "r_1" }, [], "Done."), bar()]);
  assert.equal(api.replyText(answered), "Done.");
  assert.equal(api.isBlank(answered, api.replyText(answered)), false);

  const query = node({ "data-test-id": "user-query" }, [
    node({ "data-testid": "user-prompt-content" }, [], "list D:\\videos"),
    node({ "data-testid": "user-turn-actions" }, [node({ "aria-hidden": "true" }, [], "content_copy")]),
  ]);
  assert.equal(api.queryText(query), "list D:\\videos");          // without the buttons beside it
});
