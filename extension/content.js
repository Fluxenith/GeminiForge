// GeminiForge content script for gemini.google.com
// Watches Gemini's replies for {"gf_tool": ...} blocks, runs them through the
// local server (with the user's approval), and sends the results back.
(() => {
  if (window.__geminiForge) return;
  window.__geminiForge = true;

  // ------------------------------------------------------------ settings
  const READ_ONLY = new Set(["cd", "list_dir", "read_file", "read_files", "search", "find_files", "screenshot", "wait",
    "wait_for", "job_status", "list_backups", "clipboard_get", "list_windows", "inspect_window", "ui_elements",
    "read_window", "ocr_window", "zoom"]);
  const MAX_AUTO_STEPS = 200;     // ask before continuing after this many rounds
  const MAX_AUTO_CONTINUES = 10;  // automatic "continue" messages in a row before stopping
  const CONTINUE_DELAY = 5;       // seconds to press Stop or start typing before one is sent
  const TICK_MS = 400;            // how often the page is looked at
  const ticks = (ms) => Math.ceil(ms / TICK_MS);
  const STABLE_TICKS = ticks(2000);  // reply must stop changing for this long
  const TOOL_TICKS = ticks(800);     // the same, for a reply whose tool blocks are all whole
  const OPEN_TICKS = ticks(15000);   // the same, for a reply that breaks off inside a tool block
  // Gemini web stops calling MCP tools after some number in one reply and says
  // so in its own words, in the chat's language; it publishes no fixed wording.
  const TOOL_LIMIT = [
    /(?:工具|函式|函数|MCP|tool|function).{0,6}(?:呼叫|調用|调用|叫用|使用|call).{0,10}(?:上限|限制|額度|额度|用完|用盡|用尽)/i,
    /\b(?:tool|function|MCP)[- ]?(?:calls?|use|usage|invocations?)\b.{0,40}\b(?:limit|cap|budget|maximum|max)\b/i,
    /\b(?:limit|maximum|max|cap|budget)\b.{0,30}\b(?:tool|function|MCP)[- ]?(?:calls?|use|invocations?)\b/i,
    /(?:ツール|関数|MCP).{0,4}(?:呼び出し|コール|使用|実行).{0,10}(?:上限|制限)/,
    /(?:도구|함수|MCP).{0,4}(?:호출|사용|실행).{0,10}(?:한도|제한|상한)/,
  ];
  const hitToolLimit = (text) => TOOL_LIMIT.some((re) => re.test(text));
  const hasPrompt = (text) => /(?:GeminiForge\s*(?:tool mode|tools\]|ツールモード|도구 모드|工具模式)|(?:Local JSON tool mode|本機 JSON 工具模式|本地 JSON 工具模式|ローカル JSON ツールモード|로컬 JSON 도구 모드)\s*[（(]gf_tool[）)])/i.test(text);
  const isToolMsg = (text) => /^\[(?:GeminiForge|gf_tool)\b/i.test(text);
  const isOurMsg = (text) => isToolMsg(text) || /^\[(?:Auto-continue|自動繼續|自动继续|自動続行|자동 계속)\]/i.test(text);
  const MODES = ["manual", "readonly", "auto"];
  let language = geminiForgeLanguage(chrome.i18n.getUILanguage());
  let messages = {};
  function t(key, values = {}) {
    let template = messages[key]?.message;
    if (!template) {
      try { template = chrome.i18n?.getMessage?.(key); } catch (_) { template = ""; }
    }
    return (template || key).replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match);
  }

  // When to show desktop notifications, mapped to the label of each choice.
  const NOTIFY = { off: "notifyOff", away: "notifyAway", always: "notifyAlways" };
  const state = { enabled: true, mode: "readonly", autoPrompt: true, taskPrompt: false, autoContinue: true, keepModel: true, newChatModel: true, notify: "away", busy: false, steps: 0, abort: false };
  let autoContinues = 0;           // automatic "continue" messages sent in a row
  let allowed = new Set();         // tools the user allowed for the current chat
  const seen = new WeakSet();
  const handled = new Set();
  const track = new WeakMap();
  let ignoreUntil = Date.now() + 4000; // existing chat history is never executed
  // History can also arrive, or be drawn again, long after that. So a reply is
  // acted on only while a run is live: this tab sent the message it answers,
  // or saw Gemini writing it.
  let live = false;
  let lastUrl = location.href;
  async function applyLanguage(selected) {
    language = selected;
    const response = await bg({ type: "messages", language: selected });
    if (language !== selected) return;
    messages = response.messages || {};
    render();
  }

  const save = () => chrome.storage.local.set({ enabled: state.enabled, mode: state.mode, autoPrompt: state.autoPrompt, taskPrompt: state.taskPrompt, autoContinue: state.autoContinue, keepModel: state.keepModel, newChatModel: state.newChatModel, notify: state.notify });

  // ------------------------------------------------------------ utils
  // Chrome slows the timers of a hidden tab (another tab in front, or the window
  // minimised or covered) to one a second, then one a minute. The service
  // worker's timers keep their pace, so a hidden tab sleeps there instead.
  const localSleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function sleep(ms) {
    if (!document.hidden) return localSleep(ms);
    const end = Date.now() + ms;
    await Promise.race([localSleep(ms), bg({ type: "sleep", ms })]);
    if (Date.now() < end - 20) await localSleep(end - Date.now()); // the worker was not available
  }
  const $ =(s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; };
  const bg = (msg) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        const error = chrome.runtime.lastError?.message;
        if (r?.offline) r.error = t("offline") + " " + r.error;
        resolve(r || { ok: false, error: error || t("noResponse") });
      });
    } catch (e) {
      resolve({ ok: false, error: t("updated") });
    }
  });
  // A desktop notification, either always or only while the user is looking
  // at another tab, window or app; coming back to this tab clears it.
  const away = () => document.visibilityState !== "visible" || !document.hasFocus();
  const clip = (s, n = 160) => {
    s = String(s || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n) + "…" : s;
  };
  async function sendNotice(title, message = "") {
    const r = await bg({ type: "notify", title, message: clip(message) });
    if (!r.ok) log("⚠️ " + t("notifyFailed", { detail: r.error }));
    return r;
  }
  function notify(title, message = "") {
    if (state.notify === "off" || (state.notify === "away" && !away())) return;
    log("🔔 " + title);
    sendNotice(title, message);
  }
  const clearNotify = () => { if (!away()) bg({ type: "clearNotify" }); };
  window.addEventListener("focus", clearNotify);
  document.addEventListener("visibilitychange", clearNotify);

  async function waitFor(fn, timeout = 5000, every = 150) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() >= end) return null; // checked once more after a sleep that ran late
      await sleep(every);
    }
  }

  // ------------------------------------------------------------ Gemini page
  // Gemini's page comes in two builds, and an account may get either. The
  // older one is made of Angular elements: <user-query>, <model-response>,
  // <message-content>, a Quill editor in <rich-textarea>. The newer one
  // (seen from December 2026) has plain <section>s marked with data-test-id,
  // a Lexical editor, and class names that change with every build, so only
  // its data-test-id, data-testid, role and aria attributes are relied on.
  // Every selector below names both.
  const QUERY = 'user-query, section[data-test-id="user-query"]';
  const RESPONSE = 'model-response, section[data-test-id="model-response"]';
  // A reply's own content, without its buttons or (in the newer page) its thinking.
  const BODY = 'message-content, [data-model-response-turn-id]';
  // Outermost matches only, should one page ever hold both marks one in the other.
  const outer = (sel) => $$(sel).filter((n) => !n.parentElement?.closest(sel));
  const queries = () => outer(QUERY);
  const isQuery = (node) => node.matches(QUERY);
  const editor = () => $("rich-textarea .ql-editor") || $('[data-test-id="prompt-input"][contenteditable="true"]') || $('div[contenteditable="true"][role="textbox"]');
  // The row of buttons around the editor: the older page's input area, or the form the newer page's editor is in.
  const composerButtons = () => [...new Set([...$$("input-area-v2 button, input-container button"), ...$$("button", editor()?.closest("form") || document.createElement("form"))])];
  // Whether a message, being written or sent, mentions the GeminiForge MCP app:
  // typed as "@GeminiForge", or picked from the @ menu, which leaves a chip
  // that shows only the app's name, with no "@".
  const mentionsApp = (node, text) =>
    /@GeminiForge\b/i.test(text) ||
    (!!node && $$("[data-at-mention-chip], [data-mention-tool-name]", node).some((c) => /^\s*@?GeminiForge\s*$/i.test(c.textContent)));
  const responses = () => outer(RESPONSE);
  const stopButton = () =>
    $$("button").find((b) => /停止|中止|중지|중단|stop/i.test(b.getAttribute("aria-label") || "") && b.offsetParent !== null) ||
    $$('.send-button.stop button, button[data-test-id="stop-button"]').find((b) => b.offsetParent !== null);
  // Gemini does not always show its Stop button while it writes a reply, but
  // the reply says so of itself from its first moment to its last: aria-busy
  // on its content, and in the newer page also data-turn-status on the reply
  // itself ("pending", then "streaming", then "settled").
  // That is not taken on trust for good, in case it is ever left set: not for
  // a reply that was stopped, and not once the reply has shown no change for
  // BUSY_TRUST_MS. A hidden tab (another tab in front, or the window minimised
  // or covered by another program) gets BUSY_HIDDEN_MS only: with the user in
  // another program, each finished reply was read only once BUSY_TRUST_MS had
  // run out, so the mark is not believed to come off a reply nobody sees.
  const BUSY_TRUST_MS = 300000;
  const BUSY_HIDDEN_MS = 10000;
  const halted = new WeakSet();
  const BUSY = 'message-content [aria-busy="true"], .markdown[aria-busy="true"], [data-model-response-turn-id] [aria-busy="true"]';
  const turnBusy = (resp) => /^(?:pending|streaming)$/.test(resp.getAttribute?.("data-turn-status") || "");
  const selfBusy = (resp) => !!resp && !halted.has(resp) && (!!$(BUSY, resp) || turnBusy(resp));
  const busyTrust = () => (document.hidden ? BUSY_HIDDEN_MS : BUSY_TRUST_MS);
  const isGenerating = () => !!stopButton() || (selfBusy(responses().at(-1)) && Date.now() - replyMark.at < busyTrust());

  // gemini.google.com/usage lists each limit as an <li> holding a bold title,
  // "N% used" and a reset time. Its class names are generated, so only that
  // structure and the "%" are relied on; labels stay in Gemini's UI language.
  const isUsagePage = () => /\/usage\/?$/.test(location.pathname);
  function parseUsage(doc) {
    const rows = [];
    for (const li of doc.querySelectorAll("main section ul > li")) {
      const leaves = [...li.querySelectorAll("*")]
        .filter((e) => !e.children.length && e.textContent.trim())
        .map((e) => ({ tag: e.tagName, text: e.textContent.trim().replace(/\s+/g, " ") }));
      const pct = leaves.find((l) => /\d\s*%|%\s*\d/.test(l.text));
      if (!pct) continue;
      const others = leaves.filter((l) => l !== pct);
      const label = (others.find((l) => l.tag === "STRONG" && !/\d/.test(l.text)) || others.find((l) => !/\d/.test(l.text)))?.text || "";
      const reset = others.find((l) => /\d/.test(l.text))?.text || "";
      rows.push({ label: label.slice(0, 60), percent: Number(pct.text.match(/\d+(?:\.\d+)?/)[0]), reset: reset.slice(0, 80) });
    }
    return rows;
  }
  let reporting = false;
  async function reportUsage() {
    if (reporting) return;
    reporting = true;
    try {
      const rows = await waitFor(() => { const r = parseUsage(document); return r.length ? r : null; }, 20000, 300);
      if (isUsagePage()) await bg({ type: "usageData", account: accountIndex(), rows: rows || [], error: rows ? "" : "notFound" });
    } finally {
      reporting = false;
    }
  }

  function sendButton() {
    return $("button.send-button") || $(".send-button.submit button") || $('button[data-test-id="send-button"]') || $('button[aria-label*="Send message"]') ||
      composerButtons().find((b) => /send|傳送|发送|送信|보내기|전송/i.test(b.getAttribute("aria-label") || ""));
  }
  function uploadMenuButton() {
    return composerButtons().find((b) => /upload|add file|上傳|上传|アップロード|업로드/i.test(b.getAttribute("aria-label") || ""));
  }
  // A picture waiting in the editor to go with the message.
  const ATTACHMENT = 'uploader-file-preview, [data-test-id="attachment-tile"]';

  function caretAt(ed, atStart) {
    ed.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(ed);
    range.collapse(atStart);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  // execCommand("insertText") lays the page out again for every line it
  // inserts: a 300-line tool result froze the tab for four seconds. page.js,
  // in the page's own world, puts the text in through Quill (the older page)
  // or Lexical (the newer one, which takes only the first line of a typed-in
  // text) in one step, and cancels this event once it is in. (A simulated
  // paste is no substitute: Gemini takes it later and turns "1. " and "- "
  // lines into lists.) Otherwise the text is typed in as before.
  function insertText(text, atStart = false) {
    const ed = editor();
    if (!ed) throw new Error(t("noEditor"));
    caretAt(ed, atStart);
    const request = new CustomEvent("geminiforge-insert", { detail: JSON.stringify({ text, atStart }), bubbles: true, cancelable: true });
    if (!ed.dispatchEvent(request)) return;
    document.execCommand("insertText", false, text);
  }

  class UploadConsentError extends Error {}

  async function uploadImage(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], `screenshot_${Date.now()}.jpg`, { type: "image/jpeg" });

    const before = $$(ATTACHMENT).length;
    const btn = uploadMenuButton();
    if (!btn) throw new Error(t("noUpload"));
    btn.click();
    const input = await waitFor(() => $$('input[type="file"]').find((i) => /image/.test(i.accept)), 4000);
    if (!input) { closeOverlays(); throw new Error(t("noImageInput")); }
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(300);
    if (consentDialogOpen()) {
      throw new UploadConsentError(t("consent"));
    }
    closeOverlays();
    const ok = await waitFor(() => $$(ATTACHMENT).length > before, 10000);
    if (!ok) throw new Error(t("missingImage"));
    // Let the upload finish: no spinner on the preview and Send ready. When
    // the page shows neither, the wait is as long as it always was.
    await sleep(UPLOAD_MIN_MS);
    await waitFor(uploaded, UPLOAD_MAX_MS - UPLOAD_MIN_MS, 80);
  }
  const UPLOAD_MIN_MS = 300;
  const UPLOAD_MAX_MS = 1200;
  function uploaded() {
    if ($$(ATTACHMENT).some((p) => $('mat-progress-spinner, mat-spinner, [role="progressbar"]', p))) return false;
    const b = sendButton();
    return !!b && !b.disabled && b.getAttribute("aria-disabled") !== "true";
  }

  function consentDialogOpen() {
    return $$('mat-dialog-container, .cdk-overlay-pane, [role="dialog"], [role="alertdialog"]').some((d) => d.offsetParent !== null && /同意|동의|agree/i.test(d.innerText) && /上傳|上传|アップロード|업로드|upload/i.test(d.innerText));
  }
  function closeOverlays() {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    $(".cdk-overlay-backdrop")?.click();
  }

  // When the last change in Gemini's newest reply was: tick() notes it every
  // TICK_MS. A reply that changed a moment ago counts as being written,
  // whatever else the page shows.
  const QUIET_MS = 3000;
  let replyMark = { sig: "", at: 0 };
  function noteProgress(now = Date.now()) {
    const all = responses();
    const last = all.at(-1);
    // Both lengths: in a hidden tab only the markup grows (see written()).
    const sig = all.length + "|" + (last?.innerText || "").length + "|" + (last?.textContent || "").length;
    if (sig !== replyMark.sig) replyMark = { sig, at: now };
    return sig;
  }
  const writing = () => isGenerating() || Date.now() - replyMark.at < QUIET_MS;

  // The newer page's Lexical editor takes no "delete" typed in: page.js empties
  // it, and cancels this event once it has.
  function clearEditor() {
    const ed = editor();
    if (!ed) return;
    if (!ed.dispatchEvent(new CustomEvent("geminiforge-clear", { bubbles: true, cancelable: true }))) return;
    ed.focus();
    const range = document.createRange();
    range.selectNodeContents(ed);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand("delete");
  }

  // Gemini can take a press on Send and leave the message in the editor, as
  // when it has not finished its own reply yet. Nothing then answers, and the
  // run would wait for good. So a press counts only once the message has left
  // the editor or shows in the chat. Until then Send is pressed again: not
  // while Gemini is writing, however long that takes, and a press that went
  // into a reply still being written is not counted. After a few presses the
  // user is told, and Send is still pressed now and then for some minutes,
  // as Gemini can be busy with nothing on the page to show it.
  const SEND_TRIES = 3;
  const SEND_CHECK_MS = 5000;
  const SEND_WAIT_MS = 30000;       // for a Send button that can be pressed
  const SEND_SLOW_MS = 20000;       // between presses once the user was told
  const SEND_GIVE_UP_MS = 600000;   // all in all
  // The reply a message answers turned out to be unfinished.
  class ReplyResumed extends Error {}
  const draftText = () => (editor()?.innerText || "").trim();
  async function pressSend(stillCurrent = () => true, resumed = () => false) {
    const start = Date.now();
    let left = () => false;
    let tries = 0;
    let told = false;
    for (;;) {
      let idle = Date.now();
      const btn = await waitFor(() => {
        if (left()) return "left"; // the press before this one went through late
        if (!stillCurrent()) throw new Error(t("cancelSend"));
        if (resumed()) throw new ReplyResumed();
        if (Date.now() - start >= SEND_GIVE_UP_MS) return "stuck";
        if (writing()) { idle = Date.now(); return null; }
        const b = sendButton();
        if (b && !b.disabled && b.getAttribute("aria-disabled") !== "true") return b;
        return Date.now() - idle >= SEND_WAIT_MS ? "timeout" : null;
      }, Infinity, 250);
      if (btn === "left") return;
      if (btn === "stuck") throw new Error(t("sendStuck"));
      if (btn === "timeout") throw new Error(t("sendTimeout"));
      await keepModel();
      const draft = draftText();
      const sent = queries().length;
      // Sending a new chat's first message moves it to its own address, which
      // can end stillCurrent: that is a message that left too.
      left = () => !stillCurrent() || draftText() !== draft || queries().length > sent;
      tries++;
      if (tries > 1 && !told) log("⚠️ " + t("sendRetry", { n: tries, max: SEND_TRIES }));
      live = true;
      btn.click();
      if (await waitFor(left, told ? SEND_SLOW_MS : SEND_CHECK_MS, 200)) return;
      if (writing()) { tries--; continue; }
      if (tries >= SEND_TRIES && !told) {
        told = true;
        setStatus("sendWaiting", {}, true);
        log("⚠️ " + t("sendWaiting"));
        notify(t("sendWaiting"));
      }
    }
  }

  // ------------------------------------------------------------ parsing
  // What Gemini gets wrong in JSON: raw newlines and tabs inside strings,
  // backslashes left single as in a Windows path or a regex (C:\Users, \d),
  // trailing commas, and no-break spaces between the parts.
  function repairJson(s) {
    let out = "";
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '"') {
        let j = i + 1;
        while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
        const body = s.slice(i + 1, j);
        // One backslash that is no JSON escape means none were written as
        // escapes: all are kept as they are, except one before a quote.
        const literal = /\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/.test(body);
        out += '"' + body.replace(/\\([\s\S])|[\n\r\t]/g, (m, next) => {
          if (next === undefined) return m === "\n" ? "\\n" : m === "\t" ? "\\t" : "";
          if (!literal || next === '"') return m;
          return "\\\\" + (next === "\\" ? "\\\\" : next === "\n" ? "\\n" : next === "\t" ? "\\t" : next === "\r" ? "" : next);
        }) + (j < s.length ? '"' : "");
        i = j;
        continue;
      }
      if (/[\u00a0\u2000-\u200b\u202f\u3000\ufeff]/.test(ch)) { out += " "; continue; }
      if (ch === ",") {
        let j = i + 1;
        while (j < s.length && /\s/.test(s[j])) j++;
        if (s[j] === "}" || s[j] === "]") continue;
      }
      out += ch;
    }
    return out;
  }
  function tryParse(s) {
    for (const t of [s, repairJson(s)]) {
      try { return JSON.parse(t); } catch (_) { /* next */ }
    }
    return undefined;
  }
  function parseError(s) {
    try { JSON.parse(repairJson(s)); return ""; } catch (e) { return e.message; }
  }
  // Pull every balanced {...} that contains "gf_tool" out of a text. A
  // {"gf_tool": ...} block that cannot be read goes into `bad`.
  function scanObjects(text, bad = []) {
    const found = [];
    let idx = text.indexOf('"gf_tool"');
    while (idx !== -1) {
      const start = text.lastIndexOf("{", idx);
      if (start === -1) { idx = text.indexOf('"gf_tool"', idx + 9); continue; }
      let depth = 0, inStr = false, esc = false, end = -1;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === "\\") esc = true;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}" && --depth === 0) { end = i; break; }
      }
      const isKey = /^"gf_tool"\s*:/.test(text.slice(idx, idx + 40));
      if (end === -1) {
        if (isKey) bad.push(badBlock(text.slice(start), "the object is not closed (missing })", true));
        idx = text.indexOf('"gf_tool"', idx + 9);
        continue;
      }
      const block = text.slice(start, end + 1);
      const obj = tryParse(block);
      if (obj) found.push(obj);
      else if (isKey) bad.push(badBlock(block, parseError(block)));
      idx = text.indexOf('"gf_tool"', Math.max(end + 1, idx + 9));
    }
    return found;
  }
  const badBlock = (text, error, open = false) => ({ tool: text.match(/"gf_tool"\s*:\s*"([^"]*)"/)?.[1] || "gf_tool", text, error, open });
  function normalize(obj) {
    const list = Array.isArray(obj) ? obj : [obj];
    return list.filter((o) => o && typeof o.gf_tool === "string").map((o) => {
      const args = o.args && typeof o.args === "object" && !Array.isArray(o.args) ? o.args : Object.fromEntries(Object.entries(o).filter(([k]) => k !== "gf_tool"));
      return { tool: o.gf_tool.trim(), args };
    });
  }
  // The newer page shows a JSON code block as a tree, and its text is nowhere
  // in the page until the block's other tab ("Code") is picked. So a block in
  // a reply that has a gf_tool in it, and an empty code pane, is put on that
  // tab; true when one was, and the reply is read at the next tick.
  function showCode(resp) {
    let pressed = false;
    for (const view of $$('[data-testid="json-yaml-tree-view"]', resp)) {
      if (!view.textContent.includes("gf_tool") || ($('code[data-testid="code-content"]', view)?.textContent || "").trim()) continue;
      const tab = $$('[data-testid="code-block-header-mode-toggle"] [role="tab"]', view).find((b) => b.getAttribute("aria-selected") !== "true");
      if (tab) { tab.click(); pressed = true; }
    }
    return pressed;
  }
  function extractCalls(resp, bad = []) {
    const body = $(BODY, resp) || resp;
    const calls = [];
    for (const code of $$("code", body)) {
      const t = written(code);
      if (!t.includes("gf_tool")) continue;
      const whole = tryParse(t.trim());
      if (whole !== undefined) calls.push(...normalize(whole));
      else scanObjects(t, bad).forEach((o) => calls.push(...normalize(o)));
    }
    if (!calls.length && !bad.length) scanObjects(written(body), bad).forEach((o) => calls.push(...normalize(o)));
    return calls; // repeats are kept on purpose (e.g. pressing the same key twice)
  }

  // ------------------------------------------------------------ main loop
  function markAllSeen() { responses().forEach((r) => seen.add(r)); }

  function sameConversation(baseUrl) {
    if (location.href === baseUrl) return true;
    const oldPath = new URL(baseUrl).pathname.replace(/\/$/, "");
    return location.pathname.startsWith(oldPath + "/");
  }

  function checkUrl() {
    if (location.href === lastUrl) return;
    const prevUrl = lastUrl;
    lastUrl = location.href;
    if (isUsagePage()) reportUsage();
    // A brand-new chat getting its id (/app -> /app/abc) is the same conversation.
    if (!sameConversation(prevUrl)) {
      ignoreUntil = Date.now() + 4000;
      live = false;
      state.steps = 0;
      autoContinues = 0;
      blankRetries = 0;
      appRedirects = 0;
      allowed = new Set();
      stall = { sig: "", since: 0, retries: 0, gaveUp: false };
      model = newModel(); // each chat has its own model
      if (askResolve) {
        state.abort = true;
        answer("stop");
      }
    }
  }

  // Gemini sometimes hangs on "responding" and never writes anything. During a
  // tool run, a reply that shows no change for this long is stopped and asked
  // for again; after a few tries in a row the user is told instead.
  const STALL_MS = 300000;
  const MAX_STALL_RETRIES = 2;
  let stall = { sig: "", since: 0, retries: 0, gaveUp: false };
  function stalled(sig, generating, now) {
    if (!generating || stall.gaveUp) { stall.since = 0; return false; }
    if (!stall.since || sig !== stall.sig) { stall.sig = sig; stall.since = now; return false; }
    return now - stall.since >= STALL_MS;
  }
  async function recoverStall() {
    const chatUrl = location.href;
    state.abort = false;
    const stillCurrent = () => !state.abort && sameConversation(chatUrl);
    stall.since = 0;
    if (stall.retries >= MAX_STALL_RETRIES) {
      stall.gaveUp = true;
      throw new Error(t("stallGiveUp"));
    }
    stall.retries++;
    setStatus("stalled", { s: STALL_MS / 1000 });
    log("⚠️ " + t("stalled", { s: STALL_MS / 1000 }));
    stopButton()?.click();
    if (!(await waitFor(() => !isGenerating(), 10000, 250))) throw new Error(t("stallGiveUp"));
    await sleep(1000); // Gemini may put the stopped message back into the editor
    markAllSeen();     // whatever the stopped reply left behind is not a reply to act on
    if (!stillCurrent()) throw new Error(t("cancelSend"));
    const restored = (editor()?.innerText || "").trim().startsWith(t("result"));
    if (!restored) insertText(t("stallNudge"));
    await sleep(400);
    await pressSend(stillCurrent);
  }
  // Gemini puts a reply into the page and then shows it piece by piece, each
  // piece when the one before has faded in. A hidden tab (see BUSY_HIDDEN_MS)
  // is not drawn, so there the showing stops at the first piece: innerText
  // has only that, and the rest waits in the markup until the user is back.
  // So the markup is read when nothing is shown, or in a hidden tab more is
  // written than shown.
  const written = (node) => {
    const shown = node?.innerText || "";
    const all = node?.textContent || "";
    return !shown || (document.hidden && all.length > shown.length) ? all : shown;
  };
  // All that is written into a reply, shown or not: it changes only when
  // Gemini writes more, not when the user comes back and the rest is shown.
  const markupText = (resp) => ($(BODY, resp) || resp).textContent || "";
  // A reply's own content. Every reply in the older page also holds a hidden
  // "Gemini said" label for screen readers, and in the newer page a row of
  // buttons whose icons are words ("thumb_up", "content_copy"): neither is an answer.
  function replyText(resp) {
    const body = $(BODY, resp);
    return body ? written(body).trim() : withoutLabels(resp);
  }
  function withoutLabels(resp) {
    let text = resp.innerText || "";
    for (const label of $$('.cdk-visually-hidden, [data-testid="chat-response-action-bar"]', resp)) {
      for (const words of [label.innerText, label.textContent]) text = text.replace((words || "").trim(), "");
    }
    return text.trim();
  }
  // Nothing to see at all: no answer, no card or button of its own (such as a
  // permission request), no picture.
  const isBlank = (resp, text) => !text && !withoutLabels(resp) && !$("img, video, canvas", resp);

  // Gemini sometimes ends a reply with nothing in it. When GeminiForge sent
  // the message it answers, that message is followed up a few times;
  // otherwise, or after that, the user is told.
  const BLANK_TICKS = ticks(10000);
  const MAX_BLANK_RETRIES = 2;
  let blankRetries = 0;
  function sentByUs() {
    const q = queries().at(-1);
    const text = q ? queryText(q) : "";
    return state.steps > 0 || autoContinues > 0 || blankRetries > 0 || isOurMsg(text) || hasPrompt(text);
  }
  function onBlankReply(resp) {
    if (sentByUs() && blankRetries < MAX_BLANK_RETRIES) return exclusive(() => retryBlank(resp));
    const key = blankRetries ? "blankGiveUp" : "blankReply";
    blankRetries = 0;
    state.steps = 0;
    autoContinues = 0;
    setStatus(key, {}, true);
    log("⚠️ " + t(key));
    notify(t(key));
  }
  async function retryBlank(resp) {
    const chatUrl = location.href;
    const count = responses().length;
    blankRetries++;
    setStatus("blankRetry", { n: blankRetries, max: MAX_BLANK_RETRIES });
    log("⚠️ " + t("blankRetry", { n: blankRetries, max: MAX_BLANK_RETRIES }));
    await sleep(2000);
    if (replyText(resp) || isGenerating()) { blankRetries--; return; } // it was only slow
    if (state.abort || !sameConversation(chatUrl) || responses().length !== count || (editor()?.innerText || "").trim()) {
      blankRetries = 0;
      return setStatus(state.abort ? "stopped" : "idle");
    }
    insertText(t("blankNudge"));
    await sleep(400);
    await pressSend(() => !state.abort && sameConversation(chatUrl));
  }

  // In the middle of a tool run, Gemini can turn to the GeminiForge MCP app of
  // the same name instead of writing a gf_tool block, and then ask in a card
  // of its own ("Continue" / "No thanks") whether it may use the app. The run
  // then waits on that card for good. Its wording is Gemini's, in the chat's
  // language. Only the card's No is ever pressed: the app stays the user's
  // to allow.
  const APP_DECLINE = /^(?:不用了[，,、]?\s*謝謝|不用了[，,、]?\s*谢谢|不用了|no,?\s*thanks|not now|いいえ(?:、?結構です)?|結構です|今はしない|아니요(?:,?\s*괜찮습니다)?|괜찮습니다)$/i;
  const APP_ALLOW = /^(?:繼續|继续|continue|続行|続ける|계속(?:하기)?)$/i;
  const MAX_APP_REDIRECTS = 2;
  let appRedirects = 0;
  function appConsent(resp) {
    if (!resp) return null;
    // The reply and the message it answers: one .conversation-container in the
    // older page, one plain <div> holding both in the newer.
    const pair = resp.parentElement;
    const turn = resp.closest?.(".conversation-container") || (pair?.querySelector?.(QUERY) ? pair : resp);
    if (!/GeminiForge/i.test(turn.innerText || turn.textContent || "")) return null;
    const label = (b) => (b.innerText || b.textContent || "").trim();
    const buttons = $$("button", turn).filter((b) => b.offsetParent !== null);
    const no = buttons.find((b) => APP_DECLINE.test(label(b)));
    return no && buttons.some((b) => APP_ALLOW.test(label(b))) ? no : null;
  }
  // A chat whose first or latest message @-mentions the app is meant to use it.
  const appChat = () => { const qs = queries(); return [qs[0], qs.at(-1)].some((q) => q && mentionsApp(q, queryText(q))); };
  // A chat with the tool instructions or a GeminiForge message in it works
  // through gf_tool blocks, so the card is turned down there even when it
  // answers the user's own message ("OK, go on") rather than a tool result.
  const toolChat = () => queries().some((q) => { const text = queryText(q); return hasPrompt(text) || isToolMsg(text); });
  function onAppConsent(no) {
    if (appRedirects < MAX_APP_REDIRECTS) return exclusive(() => backToJson(no));
    appRedirects = 0;
    state.steps = 0;
    live = false;
    setStatus("appRedirectMax", {}, true);
    log("⚠️ " + t("appRedirectMax"));
    notify(t("appRedirectMax"));
  }
  const APP_WAIT_MS = 4000;
  const APP_BUSY_MS = 15000;
  const bodyText = (resp) => { const body = $(BODY, resp); return body ? written(body).trim() : ""; };
  async function backToJson(no) {
    const chatUrl = location.href;
    const last = responses().at(-1);
    const count = responses().length;
    const before = bodyText(last);
    appRedirects++;
    setStatus("appRedirect", { n: appRedirects, max: MAX_APP_REDIRECTS });
    log("↩️ " + t("appRedirect", { n: appRedirects, max: MAX_APP_REDIRECTS }));
    no.click();
    // Turned down, Gemini may carry on of itself; wait for real reply text or a
    // new response, ignoring the card's own buttons -> "Declined" DOM change.
    const carriedOn = () => responses().length !== count || bodyText(responses().at(-1)) !== before;
    const stopped = () => state.abort || !sameConversation(chatUrl);
    await waitFor(() => carriedOn() || stopped(), APP_WAIT_MS, 200);
    if (!carriedOn() && !stopped() && isGenerating()) {
      await waitFor(() => carriedOn() || stopped() || !isGenerating(), APP_BUSY_MS, 250);
    }
    if (carriedOn() || (!stopped() && isGenerating())) {
      const rec = last && track.get(last);
      if (rec) rec.ended = null;
      live = true;
      return;
    }
    if (stopped() || draftText()) {
      appRedirects = 0;
      return setStatus(state.abort ? "stopped" : "idle");
    }
    insertText(t("appRedirectText"));
    await sleep(400);
    await pressSend(() => !state.abort && sameConversation(chatUrl));
  }

  // ------------------------------------------------------------ model
  // The mode picker beside Send shows the chosen model and, when one is set,
  // its thinking level ("Neon", "Hydrogen 高"). When that model is too busy,
  // Gemini answers with another one and leaves the picker on it, so the rest
  // of a run goes to a model the user did not choose. A change that comes
  // while a reply is awaited, with no press at the picker, is taken to be
  // Gemini's: the user is told, and once the reply is over the picker is put
  // back. Any other change is the user's choice, or a chat that has its own.
  // A new chat is another matter: Gemini may start it on a model of its own
  // choosing, whatever the user chose last. So the model the user last chose
  // by hand is remembered, and a new chat that shows another one is put on it.
  const MODEL_TOUCH_MS = 5000;   // a change this soon after a press at the picker is the user's
  const MODEL_TICKS = 2;         // ticks a change must last, as the picker is drawn again now and then
  const MODEL_SETTLE_MS = 500;   // for the picker to show a new choice in full
  // A press on the picker's menu is lost now and then, most of all when the
  // menu has only just opened, so one that changes nothing is made again.
  const MODEL_PRESSES = 3;
  const MODEL_PRESS_MS = 1200;
  // And the menu can take no press at all for some seconds, as when a model
  // is chosen for the first time since the page was opened. So a picker that
  // could not be put back is tried again a little later, before the user is told.
  const MODEL_TRIES = 2;
  const MODEL_RETRY_MS = 8000;
  const modeButton = () => $('[data-test-id="bard-mode-menu-button"]') || $("bard-mode-switcher button[aria-haspopup]");
  const tidy = (s) => (s || "").replace(/\s+/g, " ").trim();
  function pickedModel() {
    const b = modeButton();
    if (!b) return null;
    const name = tidy($(".picker-primary-text", b)?.textContent);
    if (name) return { name, level: tidy($(".picker-secondary-text", b)?.textContent) };
    // The newer page's picker has the name alone, beside an arrow icon whose
    // name ("keyboard_arrow_down") is its text: icons are left out.
    const all = tidy($$("*", b).filter((e) => !e.children.length && !e.closest('[aria-hidden="true"], mat-icon')).map((e) => e.textContent).join(" ")) ||
      tidy(b.innerText || b.textContent);
    return all ? { name: all, level: "" } : null;
  }
  const modelName = (m) => (m.level ? m.name + " " + m.level : m.name);
  const sameModel = (a, b) => a.name === b.name && a.level === b.level;
  // wanted: the user's choice. lost: what Gemini changed it to, until it is
  // put back. tries, retryAt: goes at putting it back so far, and when the
  // next may be. failed: a change that could not be undone, so it is left.
  // at: the number of replies when the picker was last put back. shown: what
  // the picker showed at the last look. opening: the model to put back is the
  // user's own for new chats, not one this chat had. fresh: ticks a new chat
  // has shown another model than that one.
  const newModel = () => ({ wanted: null, lost: null, odd: 0, touched: 0, switching: false, tries: 0, retryAt: 0, failed: "", at: -1, shown: null, opening: false, fresh: 0 });
  let model = newModel();
  for (const type of ["click", "keydown"]) {
    document.addEventListener(type, (e) => {
      if (e.isTrusted && e.target.closest?.('bard-mode-switcher, [data-test-id="bard-mode-menu-button"], [data-test-id="gem-mode-menu"], [role="menuitemradio"]')) model.touched = Date.now();
    }, true);
  }
  // The model the user last chose by hand, for each account (accounts do not
  // all have the same models): what a new chat of that account starts on.
  let preferred = {};
  const preferredModel = () => preferred[accountIndex()] || null;
  function prefer(m) {
    const was = preferredModel();
    if (was && sameModel(was, m)) return;
    preferred = { ...preferred, [accountIndex()]: { name: m.name, level: m.level } };
    chrome.storage.local.set({ preferredModel: preferred });
    if (state.newChatModel) log("📌 " + t("modelRemembered", { model: modelName(m) }));
  }
  // A chat with nothing in it yet, at the address new chats have. A Gem's is left as its maker set it.
  const freshChat = () => /\/app\/?$/.test(location.pathname) && !queries().length && !responses().length;
  function watchModel() {
    if (model.switching) return;
    const now = state.enabled ? pickedModel() : null;
    if (!now) { model.odd = 0; model.fresh = 0; return; }
    const touched = Date.now() - model.touched < MODEL_TOUCH_MS;
    if (touched && model.shown && !sameModel(now, model.shown)) prefer(now);
    model.shown = now;
    const settle = () => { model.wanted = now; model.lost = null; model.odd = 0; model.tries = 0; model.failed = ""; model.opening = false; };
    const mine = state.newChatModel ? preferredModel() : null;
    if (mine && !touched && !model.lost && !sameModel(now, mine) && model.failed !== modelName(now) && freshChat()) {
      if (++model.fresh < MODEL_TICKS) return;
      model.fresh = 0;
      log("⚠️ " + t("modelNewChat", { from: modelName(now), to: modelName(mine) }));
      Object.assign(model, { wanted: mine, lost: now, opening: true, odd: 0, tries: 0, retryAt: 0 });
      return;
    }
    model.fresh = 0;
    if (!model.wanted || sameModel(now, model.wanted)) return settle();
    if (model.lost && !(model.opening ? state.newChatModel : state.keepModel)) return settle(); // turned off while one waited to be put back
    const known = (!!model.lost && sameModel(now, model.lost)) || model.failed === modelName(now);
    if (touched || (!known && !live && !isGenerating())) return settle();
    if (known || ++model.odd < MODEL_TICKS) return;
    model.odd = 0;
    const change = t("modelChanged", { from: modelName(model.wanted), to: modelName(now) });
    log("⚠️ " + change);
    if (state.keepModel) { model.lost = now; model.tries = 0; model.retryAt = 0; return; }
    notify(change);
    settle();
  }
  // The picker's menu is Gemini's own (gem-menu, not a Material menu): it
  // opens beside the picker, its models are radio items that show a purpose
  // and a name ("深入分析" / "4 Neon"), and the thinking levels are in a
  // submenu. Escape closes it only when it is sent to the menu itself.
  const menuOf = (trigger) => {
    const m = document.getElementById(trigger.getAttribute("aria-controls") || "");
    return m && $('[role="menuitemradio"]', m) ? m : null;
  };
  const expanded = (trigger) => trigger.getAttribute("aria-expanded") === "true";
  async function openModeMenu() {
    const b = modeButton();
    if (!b || b.disabled || b.getAttribute("aria-disabled") === "true") return null;
    const open = () => (expanded(b) ? menuOf(b) : null);
    for (let n = 0; n < MODEL_PRESSES && !open(); n++) {
      if (!expanded(b)) {
        await waitFor(() => !menuOf(b), 1000, 50); // a menu that is closing is still there, and takes no press
        b.click();
      }
      await waitFor(open, MODEL_PRESS_MS, 100);
    }
    return open();
  }
  async function closeModeMenu() {
    const b = modeButton();
    const open = () => !!b && expanded(b);
    if (!open()) return;
    (menuOf(b) || b).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    if (!(await waitFor(() => !open(), 600, 50))) b.click();
  }
  const leafTexts = (node) => $$("*", node).filter((e) => !e.children.length).map((e) => tidy(e.textContent)).filter(Boolean);
  // The picker shows the name alone ("Neon"); the menu may put more in front of it ("4 Neon").
  function modeItem(menu, name) {
    const items = $$('[role="menuitemradio"]', menu).filter((i) => i.closest('[role="menu"]') === menu)
      .map((item) => ({ item, texts: leafTexts(item) }));
    const by = (fits) => items.find((i) => i.texts.some(fits))?.item;
    return by((x) => x === name) || by((x) => x.endsWith(" " + name)) || null;
  }
  const usable = (item) => !!item && item.getAttribute("aria-disabled") !== "true";
  // A choice closes the menu, so the menu is opened for each one.
  async function pressItem(find, changed) {
    for (let n = 0; n < MODEL_PRESSES; n++) {
      const item = await find();
      if (!usable(item)) return false;
      item.click();
      if (await waitFor(changed, MODEL_PRESS_MS, 100)) {
        await waitFor(() => { const b = modeButton(); return !b || !expanded(b); }, 1000, 50);
        await sleep(MODEL_SETTLE_MS);
        return true;
      }
    }
    return false;
  }
  async function levelItems() {
    for (let n = 0; n < MODEL_PRESSES; n++) {
      const menu = await openModeMenu();
      const more = menu && ($('[role="menuitem"][value="thinking_level"]', menu) || $('[role="menuitem"][aria-haspopup="true"]', menu));
      if (!usable(more)) return [];
      if (!expanded(more)) more.click();
      const levels = await waitFor(() => (expanded(more) ? menuOf(more) : null), MODEL_PRESS_MS, 100);
      if (levels) return $$('[role="menuitemradio"]', levels);
    }
    return [];
  }
  // Presses one thinking level; true when the picker then shows another level than before.
  async function pressLevel(pick) {
    const before = pickedModel()?.level;
    return pressItem(async () => pick(await levelItems()), () => pickedModel()?.level !== before);
  }
  async function pickLevel(want) {
    const shown = pickedModel()?.level;
    if (shown === want) return true;
    const named = (level) => (items) => items.find((i) => leafTexts(i).includes(level));
    if (want) return (await pressLevel(named(want))) && pickedModel()?.level === want;
    // The picker shows no level for one of them (the lowest, when this was
    // written), and that is the one the user had. The menu does not say
    // which it is, so each is tried.
    const count = (await levelItems()).length;
    for (let i = 0; i < count; i++) {
      await pressLevel((items) => (items[i]?.getAttribute("aria-checked") === "true" ? null : items[i]));
      if (pickedModel()?.level === "") return true;
    }
    if (count) await pressLevel(named(shown)); // none of them: as it was found
    return false;
  }
  async function pickModel(want) {
    const named = () => pickedModel()?.name === want.name;
    if (!named() && !(await pressItem(async () => { const menu = await openModeMenu(); return menu && modeItem(menu, want.name); }, named))) return false;
    return pickLevel(want.level);
  }
  async function restoreModel() {
    if (model.switching) return;
    const want = model.wanted;
    const from = pickedModel();
    if (!want || !from || sameModel(from, want)) { model.lost = null; model.opening = false; return; }
    const opening = model.opening;
    const replies = responses().length;
    // Changed again with no reply in between: Gemini will not have it, so it is left.
    const fought = model.at === replies;
    let now = from;
    // The menu takes the focus, and gives it to the picker when it closes:
    // a user who was typing a message gets the caret back where it was.
    const ed = editor();
    const typing = !!ed && ed.contains(document.activeElement);
    const sel = typing ? window.getSelection() : null;
    const caret = sel?.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    model.switching = true;
    try {
      if (!fought) {
        setStatus("modelRestoring", { model: modelName(want) });
        await pickModel(want);
        await closeModeMenu();
        await sleep(MODEL_SETTLE_MS);
        now = pickedModel() || from;
      }
    } catch (e) {
      log("⚠️ " + e.message);
    } finally {
      model.switching = false;
      model.odd = 0;
      model.shown = pickedModel() || model.shown;
      if (typing && ed.isConnected && !ed.contains(document.activeElement)) {
        ed.focus();
        if (caret) { sel.removeAllRanges(); sel.addRange(caret); }
      }
    }
    const last = fought || ++model.tries >= MODEL_TRIES;
    // On the last go, a model that showed no level is back whatever level it shows now.
    if (now.name === want.name && (now.level === want.level || (!want.level && last))) {
      model.wanted = now;
      model.lost = null;
      model.opening = false;
      model.tries = 0;
      model.failed = "";
      model.at = replies;
      log("↩️ " + t("modelRestored", { model: modelName(now) }));
      return setStatus("modelRestored", { model: modelName(now) });
    }
    if (!last) {
      model.lost = now;
      model.retryAt = Date.now() + MODEL_RETRY_MS;
      return;
    }
    model.lost = null;
    model.opening = false;
    model.tries = 0;
    model.failed = modelName(now);
    const values = { model: modelName(want), now: modelName(now) };
    setStatus("modelRestoreFailed", values, true);
    log("⚠️ " + t("modelRestoreFailed", values));
    // Not for a new chat: one whose model Gemini will not give would say so at every new chat.
    if (!opening) notify(t("modelRestoreFailed", values));
  }
  // Before a message of GeminiForge's own is sent, with no waiting for a
  // tick. A picker that cannot be put back does not hold the message up: the
  // user has been told.
  async function keepModel() {
    while (model.lost && !model.switching) {
      await restoreModel();
      if (model.lost) await sleep(MODEL_RETRY_MS / 4);
    }
  }

  // One piece of work at a time; a failure is shown, logged and notified.
  async function exclusive(work) {
    state.busy = true;
    try {
      await work();
    } catch (e) {
      setStatus("error", { detail: e.message }, true);
      log("❌ " + e.message);
      notify(t("error", { detail: e.message }));
    } finally {
      state.busy = false;
      state.abort = false;
      render();
    }
  }

  async function tick() {
    checkUrl();
    const progress = noteProgress();
    watchModel();
    // A new chat is put on the user's model at once, before a first message can go to another.
    if (model.opening && model.lost && state.enabled && !state.busy && !isGenerating() && Date.now() >= model.retryAt) return exclusive(restoreModel);
    if (Date.now() < ignoreUntil) { markAllSeen(); return; }
    if (isGenerating()) live = true;
    if (!state.enabled || state.busy) return;
    const last = responses().at(-1);
    // Only with a Stop button to press: a reply that is busy without one is left to finish.
    if (stalled(progress, state.steps > 0 && !!stopButton(), Date.now())) return exclusive(recoverStall);
    if (model.lost && !isGenerating() && Date.now() >= model.retryAt) return exclusive(restoreModel);
    if (!last || seen.has(last)) return;
    if (showCode(last)) return;

    const text = replyText(last);
    const rec = track.get(last) || { text: "", stable: 0, blank: false, ended: null };
    // Gemini can stop showing its Stop button for a few seconds in the middle
    // of a reply, so a reply that looked finished without a tool block is
    // still watched: when more is written into it, it is a live reply again.
    if (rec.ended) {
      if (markupText(last) === rec.ended.markup) return;
      live = true;
      if (!state.steps) state.steps = rec.ended.steps;
      rec.ended = null;
      log("↻ " + t("replyResumed"));
    }
    if (isGenerating()) { rec.stable = 0; rec.text = text; rec.blank = false; track.set(last, rec); setStatus("generating"); return; }
    if (text === rec.text) rec.stable++; else { rec.stable = 0; rec.text = text; }
    track.set(last, rec);
    if (isBlank(last, text)) {
      // Not marked as seen: whatever Gemini still writes into it is acted on.
      if (rec.stable < BLANK_TICKS) return setStatus("generating");
      if (rec.stable === BLANK_TICKS && !live) return setStatus("idle");
      if (live && !rec.blank) { rec.blank = true; return onBlankReply(last); }
      return;
    }
    // A reply whose tool blocks are all whole is acted on sooner.
    const whole = text.includes("gf_tool") && (() => { const b = []; return extractCalls(last, b).length > 0 && !b.length; })();
    if (rec.stable < (whole ? TOOL_TICKS : STABLE_TICKS)) return;

    if (!live) { seen.add(last); return; }   // it was already in the chat
    stall.retries = 0;
    stall.gaveUp = false;
    // Same text can legitimately repeat (e.g. two screenshots in a row), so the
    // reply's position is part of the signature.
    const sig = hash(location.pathname + "|" + responses().indexOf(last) + "|" + text);
    if (handled.has(sig)) { seen.add(last); return; }
    const bad = [];
    const calls = extractCalls(last, bad);
    // A block that just breaks off is most often a reply Gemini is still
    // writing with its Stop button gone, so that one is given longer.
    if (bad.some((b) => b.open) && rec.stable < OPEN_TICKS) return setStatus("generating");
    handled.add(sig);
    blankRetries = 0;

    if (calls.length) appRedirects = 0;
    if (!calls.length && !bad.length) {
      // Not marked as seen: see rec.ended above.
      rec.ended = { markup: markupText(last), steps: state.steps };
      const no = (state.steps || toolChat()) && !appChat() ? appConsent(last) : null;
      if (no) return onAppConsent(no);
      appRedirects = 0; // a reply that ends on its own starts the count again
      refreshUsage(false); // a finished reply used some of the limit
      if (state.autoContinue && hitToolLimit(text) && !askedAboutLimit()) {
        if (autoContinues < MAX_AUTO_CONTINUES) return exclusive(continueAfterLimit);
        log("⏹ " + t("autoContinueMax", { n: autoContinues }));
        notify(t("autoContinueMax", { n: autoContinues }), text);
        setStatus("autoContinueMax", { n: autoContinues });
        autoContinues = 0; // the user's own next message starts a new count
        state.steps = 0;
        live = false;
        return;
      }
      autoContinues = 0;
      notify(state.steps ? t("completed", { n: state.steps }) : t("notifyReply"), text);
      if (state.steps) setStatus("completed", { n: state.steps });
      else setStatus("idle");
      state.steps = 0;
      live = false;
      return;
    }
    seen.add(last);
    await exclusive(() => runCalls(calls, bad, { resp: last, sig, markup: markupText(last) }));
  }

  // A user who asks about the limit gets an answer that names it; that answer
  // is not a stop to carry on from.
  function askedAboutLimit() {
    const q = queries().at(-1);
    const text = q ? queryText(q) : "";
    return !isOurMsg(text) && hitToolLimit(text);
  }
  // Gemini stopped at its tool call limit for one reply. After a few seconds
  // in which Stop, typing or a new message cancels it, ask it to carry on.
  async function continueAfterLimit() {
    const chatUrl = location.href;
    const count = responses().length;
    const go = () => !state.abort && state.enabled && state.autoContinue && sameConversation(chatUrl) &&
      responses().length === count && !isGenerating() && !(editor()?.innerText || "").trim();
    log("⏸ " + t("autoContinueSoon", { s: CONTINUE_DELAY }));
    for (let s = CONTINUE_DELAY; s > 0 && go(); s--) {
      setStatus("autoContinueSoon", { s });
      await sleep(1000);
    }
    if (!go()) {
      autoContinues = 0;
      live = false;
      return setStatus(state.abort ? "stopped" : "idle");
    }
    autoContinues++;
    insertText(t("autoContinueText"));
    await sleep(400);
    await pressSend(() => !state.abort && sameConversation(chatUrl));
    setStatus("autoContinued", { n: autoContinues, max: MAX_AUTO_CONTINUES });
    log("▶️ " + t("autoContinued", { n: autoContinues, max: MAX_AUTO_CONTINUES }));
  }

  async function runCalls(calls, bad = [], from = null) {
    const chatUrl = location.href;
    state.abort = false;
    if (state.steps >= MAX_AUTO_STEPS) {
      const go = await ask("continueRounds", { n: state.steps }, null);
      if ((go !== "run" && go !== "always") || !sameConversation(chatUrl)) { setStatus("stopped"); return; }
      state.steps = 0;
    }
    const results = [];
    // Steps can depend on each other, so with one block unreadable none is run
    // and Gemini is asked to send them again.
    for (const b of bad) {
      results.push({ call: { tool: b.tool }, ok: false, output: t("badBlock", { detail: b.error, text: clip(b.text, 300) }) });
      log("⚠️ " + t("badBlockLog", { tool: b.tool, detail: b.error }));
    }
    if (!bad.length) for (const [i, call] of calls.entries()) {
      if (state.abort || !sameConversation(chatUrl)) { setStatus("stopped"); return; }
      const needOk = !allowed.has(call.tool) &&
        (state.mode === "manual" || (state.mode === "readonly" && !READ_ONLY.has(call.tool)));
      if (needOk) {
        setStatus("waiting", { tool: call.tool });
        const ans = await ask("confirmTool", { i: i + 1, n: calls.length, tool: call.tool }, call);
        if (ans === "stop" || state.abort || !sameConversation(chatUrl)) { setStatus("stopped"); log("⏹ " + t("userStop")); return; }
        if (ans === "always") { allowed.add(call.tool); log("🔓 " + t("allowed", { tool: call.tool })); }
        if (ans === "skip") {
          results.push({ call, ok: false, output: t("denied") });
          log("⏭ " + t("skipped", { tool: call.tool }));
          continue;
        }
      }
      setStatus("running", { tool: call.tool });
      const r = await bg({ type: "tool", tool: call.tool, args: call.args });
      if (r.offline) throw new Error(r.error);
      results.push({ call, ok: !!r.ok, output: r.ok ? r.output : t("error", { detail: r.error }), image: r.image });
      log(`${r.ok ? "✅" : "⚠️"} ${call.tool} ${short(call.args)}`);
    }
    if (state.abort || !sameConversation(chatUrl)) { setStatus("stopped"); return; }
    // Nothing was run for an unreadable block. So when Gemini turns out to be
    // still writing that reply, the complaint about it is taken back, and the
    // reply is read again once it is whole.
    const resumed = bad.length && from ? () => markupText(from.resp) !== from.markup : undefined;
    try {
      await reply(results, chatUrl, resumed);
    } catch (e) {
      if (!(e instanceof ReplyResumed)) throw e;
      seen.delete(from.resp);
      handled.delete(from.sig);
      live = true;
      log("↻ " + t("replyResumed"));
      return setStatus("generating");
    }
    state.steps++;
    setStatus("returned", { n: state.steps });
  }

  async function reply(results, chatUrl = location.href, resumed = () => false) {
    const stillCurrent = () => !state.abort && sameConversation(chatUrl);
    if (draftText()) resumed = () => false; // the editor holds text of the user's: it is not emptied
    let text = t("result") + "\n";
    let shotNote = "";
    for (const [i, r] of results.entries()) {
      text += `\n--- ${i + 1}. ${r.call.tool} ${r.ok ? "✅" : "❌"} ---\n${r.output}\n`;
    }
    // Only the newest screenshot matters; uploading every one would be slow.
    const withImage = results.filter((x) => x.image);
    for (const r of withImage.slice(-1)) {
      if (!stillCurrent()) throw new Error(t("cancelSend"));
      setStatus("uploading");
      try {
        await uploadImage(r.image);
        shotNote = withImage.length > 1
          ? "\n" + t("lastShot", { tool: r.call.tool })
          : "\n" + t("latestShot");
      } catch (e) {
        shotNote = "\n" + t("failedShot", { detail: e.message });
        log("⚠️ " + e.message);
        if (e instanceof UploadConsentError) throw e;
      }
    }
    if (!stillCurrent()) throw new Error(t("cancelSend"));
    text += shotNote + "\n\n" + t("next");
    if (resumed()) throw new ReplyResumed();
    insertText(text);
    await sleep(120);
    if (!stillCurrent()) throw new Error(t("cancelSend"));
    try {
      await pressSend(stillCurrent, resumed);
    } catch (e) {
      if (e instanceof ReplyResumed) clearEditor();
      throw e;
    }
  }

  const short = (a) => { const s = JSON.stringify(a); return s.length > 80 ? s.slice(0, 80) + "…" : s; };

  // ------------------------------------------------------------ auto prompt
  // In a brand-new chat, hold the first send, put the tool instructions in
  // front of the user's text, then send it for real.
  async function loadPrompt() {
    await settingsReady;
    const selected = language;
    // Servers on macOS and Linux report their os; Windows servers do not.
    const r = await bg({ type: "prompt", language: selected, os: connection?.os });
    if (selected !== language) return loadPrompt();
    return r.ok ? r.text.trim() : "";
  }

  let bypassSend = false;
  // Gemini's native Tasks starter shares /app and the chat editor. A task is
  // left alone unless the user turned on taskPrompt. Its editor says so in its
  // placeholder: data-placeholder in the older page, aria-placeholder in the newer.
  const taskStarter = (ed) => /^(說明要執行的任務|说明要执行的任务|(?:実行する)?タスクを(?:説明|入力)|(?:수행할 )?작업을 (?:설명|입력)|describe (?:a |the |your )?task\b)/i.test(
    (ed?.getAttribute("data-placeholder") || ed?.getAttribute("aria-placeholder"))?.trim() || "");
  function shouldInject() {
    if (bypassSend || !state.enabled || !state.autoPrompt) return false;
    if (location.pathname.includes("/gem/")) return false; // a Gem carries its own instructions
    if (queries().length || responses().length) return false; // not a new chat
    const ed = editor();
    if (taskStarter(ed) && !state.taskPrompt) return false;
    const text = ed ? ed.innerText : "";
    // A message that @-mentions the GeminiForge MCP app already has real tools.
    if (mentionsApp(ed, text)) return false;
    return text.trim().length > 0 && !hasPrompt(text);
  }
  async function injectAndSend() {
    const originalEditor = editor();
    const originalUrl = location.href;
    const sameChat = () => editor() === originalEditor && location.href === originalUrl && (state.taskPrompt || !taskStarter(originalEditor));
    try {
      const p = await loadPrompt();
      if (!sameChat()) return;
      if (!p) throw new Error(t("noPrompt"));
      insertText(p + "\n\n" + t("request"), true);
      state.steps = 0;
      await sleep(350);
      if (!sameChat()) return;
      bypassSend = true;
      await pressSend(sameChat);
      log("📎 " + t("injected"));
    } catch (e) {
      setStatus("injectFailed", { detail: e.message }, true);
    } finally {
      bypassSend = false;
    }
  }
  function holdSend(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    injectAndSend();
  }
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    if (!e.target.closest || !(e.target.closest("rich-textarea") || editor()?.contains(e.target))) return;
    if (shouldInject()) holdSend(e);
    else if (editor()?.innerText.trim()) live = true;
  }, true);
  document.addEventListener("click", (e) => {
    const btn = e.target.closest && e.target.closest("button");
    // A press on Stop, the user's or recoverStall's: that reply is over.
    if (btn && btn === stopButton() && responses().length) halted.add(responses().at(-1));
    if (!btn || btn !== sendButton()) return;
    if (shouldInject()) holdSend(e);
    else live = true;
  }, true);

  // The signed-in Google account a page belongs to, by its /u/N number.
  const accountIndex = (pathname = location.pathname) => Number(pathname.match(/^\/u\/(\d+)(?:\/|$)/)?.[1] || 0);
  // The text of one message the user sent, without the buttons beside it.
  function queryText(node) {
    const lines = $$(".query-text-line", node);
    return (lines.length ? lines.map((l) => l.textContent).join("\n") : ($('.query-text, [data-testid="user-prompt-content"]', node) || node).innerText || "").trim();
  }

  // ------------------------------------------------------------ panel UI
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:96px;z-index:2147483647;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
  <style>
    :host{all:initial}
    .p{width:340px;font:13px/1.45 "Segoe UI",system-ui,sans-serif;color:#e3e3e3;background:#1e1f20;
       border:1px solid #3c4043;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.45);overflow:hidden}
    .h{display:flex;align-items:center;gap:8px;padding:9px 12px;background:#282a2c;cursor:pointer;user-select:none}
    .h b{flex:1;font-size:14px}
    .dot{width:9px;height:9px;border-radius:50%;background:#888}
    .dot.on{background:#34a853}.dot.off{background:#ea4335}
    .b{padding:10px 12px;display:flex;flex-direction:column;gap:8px}
    .p.min .b{display:none}
    .row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
    select,button{font:inherit;color:#e3e3e3;background:#303134;border:1px solid #5f6368;border-radius:8px;padding:5px 9px;cursor:pointer}
    button:hover{background:#3c4043}
    button.pri{background:#1a73e8;border-color:#1a73e8;color:#fff}
    button.warn{background:#5c2b29;border-color:#8c3b36}
    label{display:flex;align-items:center;gap:5px;cursor:pointer}
    .st{color:#9aa0a6;min-height:18px;word-break:break-all}
    .st.err{color:#f28b82}
    .ask{border:1px solid #fbbc04;border-radius:10px;padding:8px;background:#2b2a1f;display:none}
    .ask.show{display:block}
    .ask pre{margin:6px 0;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-all;font:12px Consolas,monospace;
             background:#151515;padding:6px;border-radius:6px}
    .log{max-height:130px;overflow:auto;font:12px Consolas,monospace;color:#bdc1c6;background:#151515;border-radius:8px;padding:6px}
    .log div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .us{display:flex;gap:8px;align-items:flex-start;border:1px solid #3c4043;border-radius:10px;padding:6px 8px}
    .us .ur{flex:1;display:flex;flex-direction:column;gap:2px;min-width:0}
    .us .ur div{display:flex;gap:6px;white-space:nowrap}
    .us .ur .rs{color:#9aa0a6;overflow:hidden;text-overflow:ellipsis}
    .us .pc{font-weight:600}
    .us .hot{color:#f28b82}
    .us button{padding:2px 8px}
  </style>
  <div class="p">
    <div class="h" id="hd"><span class="dot" id="dot"></span><b>⚒ GeminiForge</b><span id="tg">－</span></div>
    <div class="b">
      <label><span data-msg="language"></span><select id="language"></select></label>
      <div class="row">
        <label><input type="checkbox" id="en"><span data-msg="enabled"></span></label>
        <select id="mode"></select>
      </div>
      <div class="st" data-msg="modeNote"></div>
      <label data-tip="autoHint"><input type="checkbox" id="ap"><span data-msg="autoPrompt"></span></label>
      <label data-tip="taskPromptHint"><input type="checkbox" id="atp"><span data-msg="taskPrompt"></span></label>
      <label data-tip="autoContinueHint"><input type="checkbox" id="acn"><span data-msg="autoContinue"></span></label>
      <label data-tip="keepModelHint"><input type="checkbox" id="km"><span data-msg="keepModel"></span></label>
      <label data-tip="newChatModelHint"><input type="checkbox" id="ncm"><span data-msg="newChatModel"></span></label>
      <div class="row">
        <label data-tip="notifyHint"><span data-msg="notify"></span><select id="nt"></select></label>
        <button id="ntest" data-msg="notifyTest"></button>
      </div>
      <div class="us" id="usage">
        <span data-msg="usage"></span>
        <div class="ur" id="usageRows"></div>
        <button id="usageRefresh" data-tip="usageRefresh">↻</button>
      </div>
      <div class="row">
        <button id="prompt" class="pri" data-msg="prompt"></button>
        <button id="stop" class="warn" data-msg="stop"></button>
        <button id="shot" data-msg="shot"></button>
        <button id="reload" data-tip="reload">↻</button>
      </div>
      <div class="st" id="st"></div>
      <div class="ask" id="ask">
        <div id="askt"></div>
        <pre id="askc"></pre>
        <div class="row">
          <button class="pri" id="run" data-msg="run"></button>
          <button id="always" data-tip="alwaysHint" data-msg="always"></button>
          <button id="skip" data-msg="skip"></button>
          <button class="warn" id="halt" data-msg="halt"></button>
        </div>
      </div>
      <div class="log" id="log"></div>
    </div>
  </div>`;
  const el = (id) => root.getElementById(id);
  for (const [code, name] of Object.entries(GF_LANGUAGES)) {
    el("language").add(new Option(name, code));
  }
  for (const mode of MODES) {
    const option = new Option("", mode);
    option.dataset.msg = mode;
    el("mode").add(option);
  }
  for (const [when, key] of Object.entries(NOTIFY)) {
    const option = new Option("", when);
    option.dataset.msg = key;
    el("nt").add(option);
  }

  let status = { key: "idle", values: {} };
  let question;
  let connection;
  function render() {
    host.lang = language;
    for (const node of $$("[data-msg]", root)) node.textContent = t(node.dataset.msg);
    for (const node of $$("[data-tip]", root)) node.title = t(node.dataset.tip);
    el("mode").setAttribute("aria-label", t("mode"));
    el("reload").setAttribute("aria-label", t("reload"));
    el("language").value = language;
    el("en").checked = state.enabled;
    el("ap").checked = state.autoPrompt;
    el("atp").checked = state.taskPrompt;
    el("acn").checked = state.autoContinue;
    el("km").checked = state.keepModel;
    el("ncm").checked = state.newChatModel;
    el("nt").value = state.notify;
    el("mode").value = state.mode;
    el("st").textContent = t(status.key, status.values);
    if (question) el("askt").textContent = t(question.key, question.values);
    el("usageRefresh").setAttribute("aria-label", t("usageRefresh"));
    renderConnection();
    renderUsage();
  }

  let usage = null;                // this tab's account
  let usageAll = {};               // every account read so far, by /u/N number
  let usageLoading = false;
  let usageWarned = false;
  function renderUsage() {
    const box = el("usageRows");
    box.replaceChildren();
    const rows = usage?.rows || [];
    if (!rows.length) {
      const d = document.createElement("div");
      d.className = "rs";
      d.textContent = usageLoading ? t("usageLoading") : usage?.error ? t("usageFailed") : t("usageNone");
      box.append(d);
    }
    for (const r of rows) {
      const d = document.createElement("div");
      const label = document.createElement("span");
      label.textContent = r.label;
      const pc = document.createElement("span");
      pc.className = "pc" + (r.percent >= 90 ? " hot" : "");
      pc.textContent = r.percent + "%";
      const rs = document.createElement("span");
      rs.className = "rs";
      rs.textContent = r.reset;
      rs.title = r.reset;
      d.append(label, pc, rs);
      box.append(d);
    }
    let tip = usage?.at ? t("usageUpdated", { time: new Date(usage.at).toLocaleString(language) }) : "";
    if (usage?.error) tip += (tip ? "\n" : "") + t("usageFailed");
    el("usage").title = tip;
    el("usageRefresh").disabled = usageLoading;
  }
  function showUsage(value) {
    usageAll = value && !value.rows ? value : {}; // one record for all accounts before v1.3
    usage = usageAll[accountIndex()] || null;
    usageLoading = false;
    renderUsage();
    const full = (usage?.rows || []).some((r) => r.percent >= 100);
    if (full && !usageWarned) log("⚠️ " + t("usageLimit"));
    usageWarned = full;
  }
  async function refreshUsage(force) {
    if (isUsagePage()) return;
    if (force) {
      usageLoading = true;
      renderUsage();
      setTimeout(() => { if (usageLoading) { usageLoading = false; renderUsage(); } }, 35000);
    }
    const r = await bg({ type: "usage", force, account: accountIndex() });
    if (!r.ok) { usageLoading = false; renderUsage(); log("⚠️ " + t("usageFailed") + " " + (r.error || "")); }
  }
  function setStatus(key, values = {}, err = false) {
    status = { key, values };
    el("st").textContent = t(key, values);
    el("st").classList.toggle("err", err);
  }
  function log(t) {
    const d = document.createElement("div");
    d.textContent = `${new Date().toLocaleTimeString(language)} ${t}`;
    d.title = t;
    el("log").prepend(d);
    while (el("log").children.length > 40) el("log").lastChild.remove();
  }

  let askResolve = null;
  function ask(key, values, call) {
    question = { key, values };
    el("askt").textContent = t(key, values);
    el("askc").textContent = call ? JSON.stringify(call.args, null, 2).slice(0, 3000) : "";
    el("askc").style.display = call ? "block" : "none";
    el("always").style.display = call ? "" : "none";
    el("skip").style.display = call ? "" : "none";
    el("ask").classList.add("show");
    root.querySelector(".p").classList.remove("min");
    notify(call ? t("waiting", { tool: call.tool }) : t(key, values), call ? short(call.args) : "");
    return new Promise((r) => { askResolve = r; });
  }
  function answer(v) {
    question = null;
    el("ask").classList.remove("show");
    const r = askResolve; askResolve = null;
    r && r(v);
  }

  el("language").onchange = (e) => chrome.storage.local.set({ language: e.target.value });
  el("hd").onclick = () => {
    const p = root.querySelector(".p");
    p.classList.toggle("min");
    el("tg").textContent = p.classList.contains("min") ? "＋" : "－";
  };
  el("en").onchange = (e) => { state.enabled = e.target.checked; save(); setStatus(state.enabled ? "idle" : "disabled"); };
  el("mode").onchange = (e) => { state.mode = e.target.value; save(); };
  el("ap").onchange = (e) => { state.autoPrompt = e.target.checked; save(); };
  el("atp").onchange = (e) => { state.taskPrompt = e.target.checked; save(); };
  el("acn").onchange = (e) => { state.autoContinue = e.target.checked; save(); };
  el("km").onchange = (e) => { state.keepModel = e.target.checked; save(); };
  el("ncm").onchange = (e) => { state.newChatModel = e.target.checked; save(); };
  el("nt").onchange = (e) => { state.notify = e.target.value; save(); };
  el("ntest").onclick = async () => {
    const r = await sendNotice(t("notifyReply"), t("notifyTestBody"));
    if (r.ok) setStatus("notifyTestSent");
    else setStatus("notifyFailed", { detail: r.error }, true);
  };
  el("reload").onclick = async () => {
    if (state.busy) return setStatus("busy", {}, true);
    await bg({ type: "reload" });
    setTimeout(() => location.reload(), 800);
  };
  el("usageRefresh").onclick = () => refreshUsage(true);
  el("run").onclick = () => answer("run");
  el("always").onclick = () => answer("always");
  el("skip").onclick = () => answer("skip");
  el("halt").onclick = () => { state.abort = true; answer("stop"); };
  el("stop").onclick = () => { state.abort = true; state.steps = 0; autoContinues = 0; blankRetries = 0; stall.retries = 0; stall.gaveUp = false; answer("stop"); setStatus("stopped"); };
  el("prompt").onclick = async () => {
    const p = await loadPrompt();
    if (!p) return setStatus("noPrompt", {}, true);
    const ed = editor();
    if (ed && hasPrompt(ed.innerText)) return setStatus("hasPrompt");
    const empty = !ed || !ed.innerText.trim();
    insertText(p + (empty ? "\n\n" + t("request") : "\n\n"), true);
    state.steps = 0;
    setStatus("inserted");
  };
  el("shot").onclick = async () => {
    setStatus("testing");
    const r = await bg({ type: "tool", tool: "screenshot", args: {} });
    if (!r.ok) return setStatus("error", { detail: r.error }, true);
    try { await uploadImage(r.image); setStatus("attached"); }
    catch (e) { setStatus("error", { detail: e.message }, true); }
  };

  async function health() {
    connection = await bg({ type: "health" });
    renderConnection();
  }
  function renderConnection() {
    if (!connection) return;
    el("dot").className = "dot " + (connection.ok ? "on" : "off");
    el("dot").title = connection.ok ? t("connected", { cwd: connection.cwd }) : t("offline");
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.usage) showUsage(changes.usage.newValue);
    if (area === "local" && changes.preferredModel) preferred = changes.preferredModel.newValue || {};
    if (area === "local" && changes.language) {
      applyLanguage(geminiForgeLanguage(changes.language.newValue || chrome.i18n.getUILanguage()));
      health();
    }
  });
  const settingKeys = ["enabled", "mode", "autoPrompt", "taskPrompt", "autoContinue", "keepModel", "newChatModel", "preferredModel", "notify", "language", "usage"];
  const settingsReady = chrome.storage.local.get(settingKeys).then(async v => {
    showUsage(v.usage);
    if (typeof v.enabled === "boolean") state.enabled = v.enabled;
    if (typeof v.autoPrompt === "boolean") state.autoPrompt = v.autoPrompt;
    if (typeof v.taskPrompt === "boolean") state.taskPrompt = v.taskPrompt;
    if (typeof v.autoContinue === "boolean") state.autoContinue = v.autoContinue;
    if (typeof v.keepModel === "boolean") state.keepModel = v.keepModel;
    if (typeof v.newChatModel === "boolean") state.newChatModel = v.newChatModel;
    if (v.preferredModel && typeof v.preferredModel === "object") preferred = v.preferredModel;
    if (Object.hasOwn(NOTIFY, v.notify)) state.notify = v.notify;
    else if (typeof v.notify === "boolean") state.notify = v.notify ? "away" : "off"; // the old on/off checkbox
    if (MODES.includes(v.mode)) state.mode = v.mode;
    if (!state.enabled) setStatus("disabled");
    await applyLanguage(geminiForgeLanguage(v.language || chrome.i18n.getUILanguage()));
    document.documentElement.appendChild(host);
  });
  health();
  setInterval(health, 5000);
  if (isUsagePage()) reportUsage();
  else settingsReady.then(() => {
    refreshUsage(false);
  });
  // Not setInterval: sleep() keeps the pace while the tab is hidden.
  (async () => {
    for (;;) {
      await sleep(TICK_MS);
      tick().catch((e) => console.error("[GeminiForge]", e));
    }
  })();
})();
