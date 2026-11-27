// Reader mode: highlight / underline text in colours and attach comments, like a PDF reader.
//
// Annotations never touch the Markdown. Each one stores the quoted text plus ~32 characters of
// context on both sides (W3C Web Annotation "TextQuoteSelector") and its position, so it can be
// found again after the document is edited: exact position → exact quote with best context →
// fuzzy match. Ones that can't be placed are listed as "detached" instead of disappearing.
import DiffMatchPatch from "diff-match-patch";
import { db } from "./db.js";

export const COLORS = ["yellow", "green", "blue", "pink", "purple"];
const CTX = 32;
const SKIP = ".code-head, .katex-mathml, .mermaid-block, button, .img-missing, .anno-pin, .anno-add, details.frontmatter, .copy";
const dmp = new DiffMatchPatch();
dmp.Match_Threshold = 0.4;
dmp.Match_Distance = 2000;

const metaKey = (docKey) => "annos:" + docKey;
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/* ---------- storage (per document name; synced as a sidecar by sync.js) ---------- */
export async function loadAnnos(docKey) { return (await db.getMeta(metaKey(docKey)).catch(() => null))?.items || []; }
async function saveAnnos(docKey, items) {
  const prev = (await db.getMeta(metaKey(docKey)).catch(() => null)) || {};
  await db.setMeta(metaKey(docKey), { ...prev, items, updated: Date.now() });
}
/** Move annotations when a document is renamed */
export async function renameAnnos(oldKey, newKey) {
  if (oldKey === newKey) return;
  const prev = await db.getMeta(metaKey(oldKey)).catch(() => null);
  if (!prev) return;
  const now = Date.now();
  await db.setMeta(metaKey(newKey), { items: prev.items.map((a) => ({ ...a, updated: now })), updated: now });
  await db.delMeta(metaKey(oldKey));
  if (prev.remoteId) {
    const sync = (await db.getMeta("sync").catch(() => null)) || {};
    await db.setMeta("sync", { ...sync, annoTombstones: [...(sync.annoTombstones || []), prev.remoteId] });
  }
}

/* ---------- plain-text view of the rendered document ---------- */
function textMap(root) {
  const nodes = [];
  let text = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ node: n, start: text.length }); text += n.data; }
  return { nodes, text };
}

/** DOM point → index in the plain text */
function indexOf(map, node, offset) {
  if (node.nodeType === 3) {
    const e = map.nodes.find((x) => x.node === node);
    if (e) return e.start + Math.min(offset, node.length);
  }
  const r = document.createRange();
  r.setStart(node, node.nodeType === 3 ? Math.min(offset, node.length) : offset);
  for (const e of map.nodes) if (r.comparePoint(e.node, 0) >= 0) return e.start;
  return map.text.length;
}

const common = (a, b, fromEnd) => {
  let n = 0;
  const len = Math.min(a.length, b.length);
  while (n < len && (fromEnd ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n++;
  return n;
};

/** Find an annotation's text again → [start, end] or null */
export function locate(text, anchor) {
  const { exact, prefix = "", suffix = "", start = 0 } = anchor;
  if (!exact) return null;
  const at = (i) => common(text.slice(Math.max(0, i - prefix.length), i), prefix, true) + common(text.slice(i + exact.length, i + exact.length + suffix.length), suffix, false);
  if (text.slice(start, start + exact.length) === exact && at(start) >= Math.min(prefix.length + suffix.length, 8)) return [start, start + exact.length];
  let best = -1, bestScore = -Infinity;
  for (let i = text.indexOf(exact); i !== -1; i = text.indexOf(exact, i + 1)) {
    const score = at(i) - Math.abs(i - start) / 10_000;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  if (best >= 0) return [best, best + exact.length];
  // fuzzy: the text was edited a little
  if (!text.length) return null;
  const head = exact.slice(0, 32), tail = exact.slice(-32);
  const s = dmp.match_main(text, head, Math.min(start, text.length));
  if (s < 0) return null;
  if (exact.length <= 32) return [s, Math.min(text.length, s + exact.length)];
  const e = dmp.match_main(text, tail, Math.min(text.length, Math.max(0, s + exact.length - tail.length)));
  if (e < 0) return null;
  const end = e + tail.length;
  if (end <= s || end - s > exact.length * 1.5 + 20 || end - s < exact.length * 0.5) return null;
  return [s, end];
}

function wrapRange(root, s, e, make) {
  const map = textMap(root);
  const out = [];
  for (const entry of map.nodes) {
    const ns = entry.start, ne = ns + entry.node.length;
    if (ne <= s || ns >= e) continue;
    let node = entry.node;
    const a = Math.max(s, ns) - ns, b = Math.min(e, ne) - ns;
    if (b <= a) continue;
    if (b < node.length) node.splitText(b);
    if (a > 0) node = node.splitText(a);
    if (!node.data.trim() && node.parentElement?.closest("table, ul, ol") && !node.parentElement.closest("td, th, li")) continue; // whitespace between cells/items
    const w = make();
    node.parentNode.insertBefore(w, node);
    w.appendChild(node);
    out.push(w);
  }
  return out;
}

/** Insert an element right after the character at plain-text index `i` */
function insertAt(root, i, el) {
  const map = textMap(root);
  for (const entry of map.nodes) {
    const ne = entry.start + entry.node.length;
    if (i <= ne && i >= entry.start) {
      const off = i - entry.start;
      const node = off < entry.node.length ? entry.node.splitText(off) : entry.node.nextSibling;
      entry.node.parentNode.insertBefore(el, node);
      // don't sit inside the highlight/underline itself
      while (el.parentElement?.classList.contains("anno") && !el.nextSibling) el.parentElement.after(el);
      return el;
    }
  }
  root.appendChild(el);
  return el;
}

/* ---------- the controller ---------- */
export function createReader({ root, docEl, panel, getDoc, keyOf, rerender, onChange, toast, panelOn = () => true }) {
  let on = false;
  let items = [];        // all items of the current doc (incl. deleted tombstones)
  let placed = new Map(); // id → [start, end]
  let detached = [];
  let docKey = null;
  let mode = localStorage.getItem("markora.annoMode") || "highlight";
  let color = localStorage.getItem("markora.annoColor") || "yellow";
  let filter = "all", query = "";
  const live = () => items.filter((a) => !a.deleted);

  /* --- floating selection toolbar --- */
  const bar = document.createElement("div");
  bar.className = "anno-bar hidden";
  bar.innerHTML = `
    <div class="row main">
      <div class="seg"><button data-mode="highlight" title="Highlight">▮</button><button data-mode="underline" title="Underline"><u>U</u></button></div>
      ${COLORS.map((c) => `<button class="sw c-${c}" data-color="${c}" title="${c}"></button>`).join("")}
      <span class="sep"></span>
      <button data-act="comment" title="Comment (C)">💬</button>
    </div>
    <div class="row acts">
      <button data-act="copy" title="Copy">Copy</button>
      <button data-act="quote" title="Copy as a Markdown quote">Quote</button>
      ${navigator.share ? `<button data-act="share" title="Share">Share</button>` : ""}
      <button data-act="search" title="Search the web">Search</button>
      <button data-act="all" title="Select the whole paragraph">Paragraph</button>
    </div>`;
  document.body.appendChild(bar);
  // Phones show their own copy/share menu right above a selection, so there the bar docks at the
  // bottom of the screen instead of floating, and carries the same actions.
  const touch = matchMedia("(pointer: coarse)");
  const dock = () => bar.classList.toggle("docked", touch.matches);
  dock();
  touch.addEventListener?.("change", dock);
  bar.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection
  bar.addEventListener("pointerdown", (e) => e.preventDefault());
  const syncBar = () => {
    bar.querySelectorAll("[data-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
    bar.querySelectorAll("[data-color]").forEach((b) => b.classList.toggle("cur", b.dataset.color === color));
  };
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.mode) { mode = b.dataset.mode; localStorage.setItem("markora.annoMode", mode); syncBar(); return; }
    if (b.dataset.color) { color = b.dataset.color; localStorage.setItem("markora.annoColor", color); create({ type: mode, color }); return; }
    if (b.dataset.act === "comment") create({ type: mode, color, edit: true });
    const text = (selRange?.toString() || getSelection().toString()).trim();
    const act = b.dataset.act;
    if (act === "copy") { navigator.clipboard.writeText(text).then(() => toast("Copied")); clearSel(); }
    else if (act === "quote") {
      const name = getDoc()?.name?.replace(/\.\w+$/, "");
      navigator.clipboard.writeText(text.split("\n").map((l) => "> " + l).join("\n") + (name ? `\n>\n> — ${name}` : "")).then(() => toast("Copied as quote"));
      clearSel();
    }
    else if (act === "share") navigator.share({ text }).catch(() => {});
    else if (act === "search") { open("https://www.google.com/search?q=" + encodeURIComponent(text.slice(0, 300)), "_blank", "noopener"); clearSel(); }
    else if (act === "all" && selRange) {
      const el = selRange.startContainer.nodeType === 1 ? selRange.startContainer : selRange.startContainer.parentElement;
      const block = el.closest("p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th") || el.closest(".blk") || root;
      if (touchSel) { const map = textMap(root); const [a, z] = spanOf(map, block); setTouchSel(a, z); }
      else { const r = document.createRange(); r.selectNodeContents(block); getSelection().removeAllRanges(); getSelection().addRange(r); }
    }
  });
  syncBar();

  let selRange = null;
  function onSelect() {
    if (!on) return;
    if (touchSel) return showBar(rangeOf(touchSel[0], touchSel[1]));
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return hideBar();
    const r = sel.getRangeAt(0);
    if (!root.contains(r.commonAncestorContainer) || r.commonAncestorContainer.parentElement?.closest("textarea, input")) return hideBar();
    if (!sel.toString().trim()) return hideBar();
    showBar(r.cloneRange());
  }
  function showBar(r) {
    selRange = r;
    const rect = r.getBoundingClientRect();
    bar.classList.remove("hidden");
    if (bar.classList.contains("docked")) { bar.style.left = bar.style.top = ""; return; }
    const w = bar.offsetWidth, h = bar.offsetHeight;
    bar.style.left = Math.max(8, Math.min(innerWidth - w - 8, rect.left + rect.width / 2 - w / 2)) + "px";
    bar.style.top = (rect.top - h - 10 < 60 ? rect.bottom + 10 : rect.top - h - 10) + "px";
  }
  const hideBar = () => { bar.classList.add("hidden"); selRange = null; clearTouchSel(); };
  const clearSel = () => { getSelection().removeAllRanges(); hideBar(); };

  /* --- Touch selection ---------------------------------------------------------------------------
     On phones the browser's own selection menu (Copy / Select all / Search…) and "Touch to Search"
     sheet would cover ours, and a page can't switch them off. So in Reader mode on touch screens
     Markora does its own selection, like e-book readers: long-press a word, drag the two handles,
     and only Markora's menu appears. The selection is drawn with the CSS Highlight API. */
  let touchSel = null; // [start, end] in plain-text indices
  // phones/tablets: primary pointer is a finger, or the device can't hover
  const coarse = matchMedia("(pointer: coarse), (hover: none)");
  const customSel = () => on && coarse.matches;
  const handles = ["start", "end"].map((w) => {
    const h = document.createElement("div");
    h.className = `sel-handle ${w} hidden`;
    h.dataset.which = w;
    document.body.appendChild(h);
    return h;
  });
  const supportsHL = typeof Highlight !== "undefined" && CSS.highlights;

  function rangeOf(s, e) {
    const map = textMap(root);
    const pt = (i, end) => {
      for (const n of map.nodes) if (i < n.start + n.node.length || (end && i === n.start + n.node.length)) return [n.node, Math.max(0, i - n.start)];
      const last = map.nodes.at(-1);
      return last ? [last.node, last.node.length] : [root, 0];
    };
    const r = document.createRange();
    r.setStart(...pt(s, false));
    r.setEnd(...pt(e, true));
    return r;
  }
  function spanOf(map, el) {
    const inside = map.nodes.filter((n) => el.contains(n.node));
    if (!inside.length) return [0, 0];
    let a = inside[0].start, z = inside.at(-1).start + inside.at(-1).node.length;
    while (a < z && /\s/.test(map.text[a])) a++;
    while (z > a && /\s/.test(map.text[z - 1])) z--;
    return [a, z];
  }
  function indexAt(x, y) {
    // caret hit-testing ignores user-select:none text, so allow selection for this one query
    document.body.classList.add("sel-probe");
    let node = null, off = 0;
    if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); if (p) { node = p.offsetNode; off = p.offset; } }
    else if (document.caretRangeFromPoint) { const r = document.caretRangeFromPoint(x, y); if (r) { node = r.startContainer; off = r.startOffset; } }
    document.body.classList.remove("sel-probe");
    if (!node || !root.contains(node)) return null;
    return indexOf(textMap(root), node, off);
  }
  const WORD = /[\p{L}\p{N}_'’-]/u;
  function setTouchSel(s, e) {
    if (e < s) [s, e] = [e, s];
    if (e === s) e = s + 1;
    touchSel = [s, e];
    const r = rangeOf(s, e);
    if (supportsHL) CSS.highlights.set("mk-sel", new Highlight(r));
    placeHandles(r);
    showBar(r);
  }
  function clearTouchSel() {
    if (!touchSel) return;
    touchSel = null;
    if (supportsHL) CSS.highlights.delete("mk-sel");
    handles.forEach((h) => h.classList.add("hidden"));
  }
  function placeHandles(r) {
    const rects = [...r.getClientRects()].filter((x) => x.width || x.height);
    if (!rects.length) return;
    const a = rects[0], z = rects.at(-1);
    handles[0].style.left = a.left + "px"; handles[0].style.top = a.bottom + "px";
    handles[1].style.left = z.right + "px"; handles[1].style.top = z.bottom + "px";
    handles.forEach((h) => h.classList.remove("hidden"));
  }

  let press = null;
  root.addEventListener("touchstart", (e) => {
    if (!customSel() || e.touches.length !== 1 || e.target.closest("button, a.img-link, .anno-pin, input, textarea")) return;
    const t = e.touches[0];
    press = { x: t.clientX, y: t.clientY, moved: false, timer: setTimeout(() => {
      press.long = true;
      let i = indexAt(press.x, press.y);
      if (i == null) return;
      const text = textMap(root).text;
      if (!WORD.test(text[i] || "") && WORD.test(text[i - 1] || "")) i--; // pressed just after a word
      let a = i, z = i;
      while (a > 0 && WORD.test(text[a - 1])) a--;
      while (z < text.length && WORD.test(text[z])) z++;
      if (z === a) return;
      navigator.vibrate?.(8);
      setTouchSel(a, z);
    }, 420) };
  }, { passive: true });
  root.addEventListener("touchmove", (e) => {
    if (!press) return;
    const t = e.touches[0];
    if (Math.hypot(t.clientX - press.x, t.clientY - press.y) > 10) { press.moved = true; clearTimeout(press.timer); }
  }, { passive: true });
  root.addEventListener("touchend", (e) => {
    if (!press) return;
    clearTimeout(press.timer);
    if (press.long) e.preventDefault(); // no click after a long-press
    else if (!press.moved && touchSel && !e.target.closest("[data-anno], button, a")) clearSel();
    press = null;
  });
  root.addEventListener("contextmenu", (e) => { if (customSel()) e.preventDefault(); });

  // dragging the handles
  let drag = null;
  for (const h of handles) {
    h.addEventListener("touchstart", (e) => { e.preventDefault(); drag = h.dataset.which; bar.classList.add("dragging"); }, { passive: false });
  }
  addEventListener("touchmove", (e) => {
    if (!drag || !touchSel) return;
    e.preventDefault();
    const t = e.touches[0];
    const i = indexAt(t.clientX, t.clientY - 24); // aim just above the finger
    if (i == null) return;
    let [a, z] = touchSel;
    if (drag === "start") a = Math.min(i, z - 1); else z = Math.max(i, a + 1);
    touchSel = [a, z];
    const r = rangeOf(a, z);
    if (supportsHL) CSS.highlights.set("mk-sel", new Highlight(r));
    placeHandles(r);
    selRange = r;
  }, { passive: false });
  addEventListener("touchend", () => { if (drag) { drag = null; bar.classList.remove("dragging"); if (touchSel) setTouchSel(...touchSel); } });
  addEventListener("scroll", () => { if (touchSel) placeHandles(rangeOf(...touchSel)); }, { passive: true });
  const syncTouchClass = () => document.body.classList.toggle("touch-sel", customSel());
  coarse.addEventListener?.("change", syncTouchClass);
  document.addEventListener("selectionchange", () => { clearTimeout(onSelect.t); onSelect.t = setTimeout(onSelect, 120); });
  addEventListener("scroll", () => { if (!bar.classList.contains("hidden") && !touchSel) onSelect(); }, { passive: true });

  async function create({ type, color: c, edit = false, range = selRange, note = null }) {
    const d = getDoc();
    if (!d || !range && !note) return;
    const map = textMap(root);
    let s, e;
    if (note) [s, e] = note;
    else { s = indexOf(map, range.startContainer, range.startOffset); e = indexOf(map, range.endContainer, range.endOffset); }
    // trim whitespace at the edges
    while (s < e && /\s/.test(map.text[s])) s++;
    while (e > s && /\s/.test(map.text[e - 1])) e--;
    if (e <= s) return;
    const now = Date.now();
    const a = {
      id: newId(), type, color: c,
      anchor: { exact: map.text.slice(s, e), prefix: map.text.slice(Math.max(0, s - CTX), s), suffix: map.text.slice(e, e + CTX), start: s },
      comment: "", created: now, updated: now,
    };
    items.push(a);
    getSelection().removeAllRanges();
    hideBar();
    await persist();
    rerender();
    if (edit) requestAnimationFrame(() => openEditor(a.id));
  }

  let saving = Promise.resolve();
  function persist() {
    if (!docKey) return saving;
    const key = docKey, snapshot = items.map((a) => ({ ...a }));
    saving = saving.then(() => saveAnnos(key, snapshot)).then(onChange, console.error);
    return saving;
  }
  function update(id, patch) {
    const a = items.find((x) => x.id === id);
    if (!a) return;
    Object.assign(a, patch, { updated: Date.now() });
    persist();
  }

  /* --- editor popover for one annotation --- */
  const pop = document.createElement("div");
  pop.className = "anno-pop hidden";
  document.body.appendChild(pop);
  let popId = null;
  function openEditor(id, anchorEl) {
    const a = items.find((x) => x.id === id);
    if (!a) return;
    popId = id;
    pop.innerHTML = `
      <div class="row">
        <div class="seg">
          <button data-type="highlight" title="Highlight">▮</button><button data-type="underline" title="Underline"><u>U</u></button><button data-type="note" title="Comment only">💬</button>
        </div>
        ${COLORS.map((c) => `<button class="sw c-${c}${a.color === c ? " cur" : ""}" data-color="${c}" title="${c}"></button>`).join("")}
      </div>
      <blockquote class="q"></blockquote>
      <textarea placeholder="Add a comment…" rows="3"></textarea>
      <div class="row end"><button class="btn sm del">Delete</button><button class="btn sm primary done">Done</button></div>`;
    pop.querySelector(".q").textContent = a.anchor.exact.length > 160 ? a.anchor.exact.slice(0, 160) + "…" : a.anchor.exact;
    pop.querySelectorAll("[data-type]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.type === a.type)));
    const ta = pop.querySelector("textarea");
    ta.value = a.comment || "";
    pop.classList.remove("hidden");
    const target = anchorEl || root.querySelector(`[data-anno="${id}"]`);
    const rect = target?.getBoundingClientRect() || { left: innerWidth / 2, bottom: 120, top: 120 };
    const w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, rect.left)) + "px";
    pop.style.top = (rect.bottom + h + 12 > innerHeight ? Math.max(60, rect.top - h - 8) : rect.bottom + 8) + "px";
    setTimeout(() => ta.focus(), 0);
    pop.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.type) { update(id, { type: b.dataset.type }); closeEditor(true); openEditorSoon(id); }
      else if (b.dataset.color) { update(id, { color: b.dataset.color }); closeEditor(true); openEditorSoon(id); }
      else if (b.classList.contains("del")) { update(id, { deleted: true, comment: "" }); closeEditor(true); toast("Annotation deleted"); }
      else if (b.classList.contains("done")) closeEditor(true);
    };
    ta.oninput = () => { clearTimeout(ta.t); ta.t = setTimeout(() => update(id, { comment: ta.value }), 300); };
    ta.onkeydown = (e) => { if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) { e.preventDefault(); closeEditor(true); } };
  }
  const openEditorSoon = (id) => requestAnimationFrame(() => openEditor(id));
  function closeEditor(save) {
    if (!popId) return;
    const ta = pop.querySelector("textarea");
    const a = items.find((x) => x.id === popId);
    if (save && a && ta && ta.value !== (a.comment || "")) update(popId, { comment: ta.value });
    // a comment-only note with no comment is pointless → remove it
    if (a && a.type === "note" && !(ta?.value || a.comment || "").trim() && !a.deleted) update(popId, { deleted: true });
    popId = null;
    pop.classList.add("hidden");
    rerender();
  }
  document.addEventListener("pointerdown", (e) => { if (popId && !e.target.closest(".anno-pop")) closeEditor(true); });

  root.addEventListener("click", (e) => {
    const add = e.target.closest(".anno-add");
    if (add) {
      e.preventDefault();
      const blk = add.closest(".blk");
      const map = textMap(root);
      const inBlk = map.nodes.filter((n) => blk.contains(n.node) && n.node.data.trim());
      if (!inBlk.length) return;
      const last = inBlk.at(-1);
      let end = last.start + last.node.length;
      while (end > 0 && /\s/.test(map.text[end - 1])) end--;
      const start = Math.max(inBlk[0].start, end - 40);
      create({ type: "note", color, edit: true, note: [start, end] });
      return;
    }
    const hit = e.target.closest("[data-anno]");
    if (hit && (on || hit.classList.contains("anno-pin"))) {
      if (getSelection().toString()) return; // they're selecting, not clicking
      e.preventDefault();
      openEditor(hit.dataset.anno, hit);
    }
  });

  /* --- painting annotations onto the rendered document --- */
  async function apply() {
    const d = getDoc();
    docKey = d && d.kind !== "diff" ? keyOf(d) : null;
    await saving; // make sure the latest edits are stored before re-reading them
    items = docKey ? await loadAnnos(docKey) : [];
    placed = new Map(); detached = [];
    const map = textMap(root);
    const list = live().map((a) => ({ a, pos: locate(map.text, a.anchor) }));
    for (const { a, pos } of list) if (pos) placed.set(a.id, pos); else detached.push(a);
    // longer first so short marks nest inside long ones
    for (const { a, pos } of list.filter((x) => x.pos).sort((x, y) => (y.pos[1] - y.pos[0]) - (x.pos[1] - x.pos[0]))) {
      if (a.type === "note") continue;
      wrapRange(root, pos[0], pos[1], () => {
        const s = document.createElement("span");
        s.className = `anno ${a.type === "underline" ? "ul" : "hl"} c-${a.color}`;
        s.dataset.anno = a.id;
        if (a.comment) s.title = a.comment;
        return s;
      });
    }
    // comment pins at the end of each commented passage / note
    for (const { a, pos } of list.filter((x) => x.pos && (x.a.comment || x.a.type === "note")).sort((x, y) => y.pos[1] - x.pos[1])) {
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = `anno-pin c-${a.color}`;
      pin.dataset.anno = a.id;
      pin.title = a.comment || "Comment";
      pin.setAttribute("aria-label", "Comment");
      insertAt(root, pos[1], pin);
    }
    if (on) for (const blk of root.querySelectorAll(":scope > .blk")) {
      if (!blk.textContent.trim() || blk.querySelector(".mermaid-block")) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "anno-add";
      b.title = "Comment on this paragraph";
      b.setAttribute("aria-label", "Comment on this paragraph");
      blk.appendChild(b);
    }
    layoutMargin();
    if (on) buildPanel();
  }

  /* --- margin cards (wide screens) --- */
  let margin = null;
  function layoutMargin() {
    margin?.remove();
    margin = null;
    if (!on) return;
    const withNotes = live().filter((a) => a.comment && placed.has(a.id)).sort((x, y) => placed.get(x.id)[0] - placed.get(y.id)[0]);
    if (!withNotes.length) return;
    margin = document.createElement("div");
    margin.className = "anno-margin";
    docEl.appendChild(margin);
    const base = docEl.getBoundingClientRect().top;
    let bottom = 0;
    for (const a of withNotes) {
      const pin = root.querySelector(`.anno-pin[data-anno="${a.id}"]`);
      if (!pin) continue;
      const card = document.createElement("div");
      card.className = `anno-card c-${a.color}`;
      card.dataset.anno = a.id;
      card.innerHTML = `<div class="txt"></div>`;
      card.firstChild.textContent = a.comment;
      margin.appendChild(card);
      const top = Math.max(pin.getBoundingClientRect().top - base - 6, bottom);
      card.style.top = top + "px";
      bottom = top + card.offsetHeight + 8;
      card.addEventListener("click", () => openEditor(a.id, card));
      card.addEventListener("mouseenter", () => root.querySelectorAll(`[data-anno="${a.id}"]`).forEach((x) => x.classList.add("hot")));
      card.addEventListener("mouseleave", () => root.querySelectorAll(".hot").forEach((x) => x.classList.remove("hot")));
    }
  }
  addEventListener("resize", () => { clearTimeout(layoutMargin.t); layoutMargin.t = setTimeout(layoutMargin, 150); });

  /* --- notes panel --- */
  function buildPanel() {
    if (!on) return;
    const all = live();
    const counts = Object.fromEntries(COLORS.map((c) => [c, all.filter((a) => a.color === c).length]));
    const q = query.toLowerCase();
    const shown = all
      .filter((a) => (filter === "all" || a.color === filter) && (!q || a.anchor.exact.toLowerCase().includes(q) || (a.comment || "").toLowerCase().includes(q)))
      .sort((x, y) => (placed.get(x.id)?.[0] ?? 1e12) - (placed.get(y.id)?.[0] ?? 1e12));
    panel.innerHTML = `
      <h4>Notes <span class="cnt">${all.length}</span></h4>
      <div class="anno-filters">
        <button data-f="all" aria-pressed="${filter === "all"}">All</button>
        ${COLORS.filter((c) => counts[c]).map((c) => `<button data-f="${c}" aria-pressed="${filter === c}"><i class="dot c-${c}"></i>${counts[c]}</button>`).join("")}
      </div>
      <input class="anno-search" placeholder="Search notes…" value="${esc(query)}">
      <div class="anno-list">${shown.length ? "" : `<p class="empty-note">${all.length ? "No matches" : "Select text to highlight it, or hover a paragraph and click +💬 to comment."}</p>`}</div>
      <button class="btn sm anno-export" ${all.length ? "" : "disabled"}>Copy notes as Markdown</button>`;
    const list = panel.querySelector(".anno-list");
    for (const a of shown) {
      const item = document.createElement("button");
      item.className = `anno-item c-${a.color}${placed.has(a.id) ? "" : " detached"}`;
      item.innerHTML = `<span class="q"></span>${a.comment ? `<span class="c"></span>` : ""}${placed.has(a.id) ? "" : `<span class="d">Text changed: couldn't find this passage</span>`}`;
      item.querySelector(".q").textContent = a.type === "note" ? "…" + a.anchor.exact.slice(-60) : a.anchor.exact.slice(0, 140);
      if (a.comment) item.querySelector(".c").textContent = a.comment;
      item.addEventListener("click", () => {
        const el = root.querySelector(`[data-anno="${a.id}"]`);
        if (!el) return openEditor(a.id, item);
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        root.querySelectorAll(`[data-anno="${a.id}"]`).forEach((x) => { x.classList.add("flash"); setTimeout(() => x.classList.remove("flash"), 1400); });
      });
      list.appendChild(item);
    }
    panel.querySelectorAll("[data-f]").forEach((b) => b.addEventListener("click", () => { filter = b.dataset.f; buildPanel(); }));
    const search = panel.querySelector(".anno-search");
    search.addEventListener("input", () => { query = search.value; const pos = search.selectionStart; buildPanel(); const s2 = panel.querySelector(".anno-search"); s2.focus(); s2.setSelectionRange(pos, pos); });
    panel.querySelector(".anno-export").addEventListener("click", () => {
      const d = getDoc();
      const lines = [`# Notes: ${d?.name?.replace(/\.\w+$/, "") || ""}`, ""];
      for (const a of shown) {
        if (a.type !== "note") lines.push(`> ${a.anchor.exact.replace(/\n+/g, " ")}`);
        if (a.comment) lines.push(a.type === "note" ? `- ${a.comment}` : `\n${a.comment}`);
        lines.push("");
      }
      navigator.clipboard.writeText(lines.join("\n")).then(() => toast("Notes copied as Markdown"));
    });
    panel.classList.toggle("hidden", !panelOn());
  }

  addEventListener("keydown", (e) => {
    if (!on || !selRange || e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.("input, textarea")) return;
    const n = Number(e.key);
    if (n >= 1 && n <= 5) { e.preventDefault(); color = COLORS[n - 1]; localStorage.setItem("markora.annoColor", color); syncBar(); create({ type: mode, color }); }
    else if (e.key.toLowerCase() === "u") { e.preventDefault(); create({ type: "underline", color }); }
    else if (e.key.toLowerCase() === "c") { e.preventDefault(); create({ type: mode, color, edit: true }); }
  });

  return {
    isOn: () => on,
    setOn(v) { on = v; document.body.classList.toggle("reader", on); syncTouchClass(); hideBar(); if (popId) closeEditor(true); },
    apply,
    relayout: layoutMargin,
  };
}
