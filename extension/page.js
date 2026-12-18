// Runs in the page's own world, where Gemini's editor can be reached
// (content.js lives in the extension's isolated world and cannot). The older
// page has a Quill editor, the newer one a Lexical editor.
//
// content.js asks for text to go into the chat editor with a
// "geminiforge-insert" event on the editor. Quill or Lexical takes the whole
// text in one step; typing it in with execCommand lays the page out again for
// every line, which froze the tab for seconds on a long tool result, and
// Lexical keeps only the first line of a text typed in. The event is
// cancelled only once the text is really in, so content.js knows whether it
// still has to type the text itself. "geminiforge-clear" empties a Lexical
// editor the same way, as it takes no "delete" typed in either.

// Wrapped so that nothing of it lands among the page's own globals.
(() => {
  // Lexical keeps its editor on the element it edits.
  const lexicalOf = (ed) => [ed, ed && ed.parentElement]
    .map((node) => node && node.__lexicalEditor)
    .find((l) => l && typeof l.getEditorState === "function" && typeof l.setEditorState === "function" && typeof l.parseEditorState === "function");

  const paragraph = () => ({ type: "paragraph", children: [], direction: null, format: "", indent: 0, version: 1, textFormat: 0, textStyle: "" });

  // The text as Lexical nodes of one paragraph: a line break for each newline,
  // a tab node for each tab, so the message goes out as it was written.
  function lexicalNodes(text) {
    const nodes = [];
    text.replace(/\r\n?/g, "\n").split("\n").forEach((line, i) => {
      if (i) nodes.push({ type: "linebreak", version: 1 });
      line.split("\t").forEach((part, j) => {
        if (j) nodes.push({ type: "tab", detail: 2, format: 0, mode: "normal", style: "", text: "\t", version: 1 });
        if (part) nodes.push({ type: "text", detail: 0, format: 0, mode: "normal", style: "", text: part, version: 1 });
      });
    });
    return nodes;
  }

  // The new state is set whole, from the old one with the text added at the
  // start of its first paragraph or the end of its last; anything else in it,
  // such as an @ chip, is kept. The caret goes to the end.
  function setLexical(ed, lexical, change) {
    const state = lexical.getEditorState().toJSON();
    change(state.root);
    lexical.setEditorState(lexical.parseEditorState(state));
    ed.focus();
    const range = document.createRange();
    range.selectNodeContents(ed);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function insertLexical(ed, lexical, text, atStart) {
    const before = (ed.textContent || "").length;
    setLexical(ed, lexical, (root) => {
      const paras = root.children.filter((c) => c.type === "paragraph");
      let p = atStart ? paras[0] : paras[paras.length - 1];
      if (!p) {
        p = paragraph();
        if (atStart) root.children.unshift(p); else root.children.push(p);
      }
      const nodes = lexicalNodes(text);
      p.children = atStart ? [...nodes, ...p.children] : [...p.children, ...nodes];
    });
    return (ed.textContent || "").length > before;
  }

  function insertQuill(ed, text, atStart) {
    const quill = [ed.parentElement, ed]
      .map((node) => node && window.Quill?.find?.(node))
      .find((q) => q && typeof q.insertText === "function" && typeof q.getLength === "function");
    if (!quill) return false;
    const length = quill.getLength();
    const at = atStart ? 0 : Math.max(0, length - 1); // in front of the editor's closing newline
    quill.insertText(at, text, "user");
    // Quill may store the text a little shorter (CRLF becomes LF), so any
    // growth counts as taken; a read-only editor does not grow at all.
    const grown = quill.getLength() - length;
    if (grown <= 0) return false;
    quill.setSelection(at + grown, 0, "silent");
    return true;
  }

  document.addEventListener("geminiforge-insert", (event) => {
    try {
      const { text, atStart } = JSON.parse(event.detail);
      const ed = event.target;
      if (typeof text !== "string" || !text) return;
      const lexical = lexicalOf(ed);
      if (lexical ? insertLexical(ed, lexical, text, atStart) : insertQuill(ed, text, atStart)) event.preventDefault();
    } catch (_) { /* content.js types the text in instead */ }
  });

  document.addEventListener("geminiforge-clear", (event) => {
    try {
      const ed = event.target;
      const lexical = lexicalOf(ed);
      if (!lexical) return;
      setLexical(ed, lexical, (root) => { root.children = [paragraph()]; });
      if (!(ed.innerText || "").trim()) event.preventDefault();
    } catch (_) { /* content.js deletes the text instead */ }
  });
})();
