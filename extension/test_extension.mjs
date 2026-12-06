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

test("READ_ONLY includes job_status, list_backups, read_window, ocr_window, and wait_for", () => {
  const { READ_ONLY } = loadContentHelpers();
  assert.equal(READ_ONLY.has("job_status"), true);
  assert.equal(READ_ONLY.has("list_backups"), true);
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

test("a reply is stalled only after two minutes of generating with no change", () => {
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
  assert.equal(stalled("3|0", true, 120000), false);
  assert.equal(stalled("3|0", true, 121000), true);
  assert.equal(stalled("3|40", true, 122000), false);    // text arrived: clock restarts
  assert.equal(stalled("3|40", true, 250000), true);
  assert.equal(stalled("3|40", false, 251000), false);   // not generating
  assert.equal(stalled("3|40", true, 252000), false);
  stall.gaveUp = true;
  assert.equal(stalled("3|40", true, 999000), false);    // already reported to the user
});

// pressSend() against a fake Gemini page. `onClick(page, n)` is what the n-th
// press on Send does to the page.
function loadSend(onClick, { checkMs = 40 } = {}) {
  const extract = (pattern) => {
    const m = contentSrc.match(pattern);
    assert.ok(m, `Missing match for ${pattern}`);
    return m[0];
  };
  const page = { draft: "[GeminiForge result]", queries: 2, generating: false, clicks: 0, clickedWhileGenerating: 0, logs: [] };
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
    Date, Promise, Error, setTimeout,
    document: { hidden: false },
    editor: () => ({ innerText: page.draft }),
    sendButton: () => button,
    isGenerating: () => page.generating,
    $$: (selector) => (selector === "user-query" ? new Array(page.queries) : []),
    t: (key) => key,
    log: (line) => page.logs.push(line),
  };
  assert.match(extract(/const SEND_TRIES = .*/), /= 3;/);
  const pressSend = vm.runInNewContext(`(() => {
    let live = false;
    const SEND_TRIES = 3;
    const SEND_CHECK_MS = ${checkMs};
    ${extract(/const localSleep = .*/)}
    ${extract(/async function sleep\(ms\) \{[\s\S]*?\n  \}/)}
    ${extract(/async function waitFor\(fn[\s\S]*?\n  \}/)}
    ${extract(/const draftText = .*/)}
    ${extract(/async function pressSend\(stillCurrent = \(\) => true\) \{[\s\S]*?\n  \}/)}
    return pressSend;
  })()`, ctx);
  return { page, pressSend };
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

  // No press gets it out: the user is told instead of the run waiting for good.
  ({ page, pressSend } = loadSend(() => {}));
  await assert.rejects(pressSend(), /sendStuck/);
  assert.equal(page.clicks, 3);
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
        if (selector === "message-content") return noBody ? null : body;
        if (selector === "img, video, canvas") return media ? {} : null;
        return null;
      },
      findAll(selector) { return selector === ".cdk-visually-hidden" ? [label] : []; },
    };
  };
  const { replyText, isBlank } = vm.runInNewContext(`(() => {
    const $ = (s, root) => root.find(s);
    const $$ = (s, root) => root.findAll(s);
    ${extract(/function replyText\(resp\) \{[\s\S]*?\n  \}/)}
    ${extract(/function withoutLabels\(resp\) \{[\s\S]*?\n  \}/)}
    ${extract(/const isBlank = .*/)}
    return { replyText, isBlank };
  })()`);
  const check = (options) => { const r = reply(options); return isBlank(r, replyText(r)); };
  assert.equal(check(), true);                                          // what the user saw: an empty reply
  assert.equal(check({ noBody: true }), true);
  assert.equal(check({ answer: "Done." }), false);
  assert.equal(check({ answer: "", markup: "a table Gemini is not drawing" }), false);
  assert.equal(check({ extra: "Allow  Deny" }), false);                   // a permission request
  assert.equal(check({ media: true }), false);                           // a picture
  assert.equal(replyText(reply({ answer: "Done." })), "Done.");
  assert.equal(replyText(reply({ noBody: true, extra: "card text" })), "card text");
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

test("every locale has the same message keys", () => {
  const dir = path.join(root, "extension", "_locales");
  const keysOf = (locale) => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, locale, "messages.json"), "utf8"))).sort();
  const en = keysOf("en");
  for (const key of ["stalled", "stallNudge", "stallGiveUp", "sendRetry", "sendStuck"]) assert.ok(en.includes(key), key);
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
