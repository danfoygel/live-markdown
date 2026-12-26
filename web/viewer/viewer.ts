// The page inside a companion file (server/companion.ts): a timeline of the
// doc's edits, comments and commits, the doc as it was at any of them, what
// each edit changed, and every thread in full. It reads the data block in the
// same file and needs no server and no network.
//
// Everything shown goes in as text nodes: comments and the doc come from
// whoever can push to the repo.

import {
  type CommitEvent,
  type EditEvent,
  editsOf,
  historySetting,
  type LogEvent,
  parseEvents,
  threadsOf,
  versions,
} from "../../shared/companion";
import type { Thread } from "../../shared/types";
import { alignUnits, flatten, type Row, type Token, type TokenOp, type Unit } from "../diff/engine";

type Child = Node | string | null | false | undefined;
type Props = { class?: string; title?: string; onclick?: () => void; [k: string]: unknown };

function el(tag: string, props: Props = {}, ...children: (Child | Child[])[]): HTMLElement {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k === "onclick") n.onclick = v as () => void;
    else n.setAttribute(k === "class" ? "class" : k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) if (c) n.append(c);
  return n;
}

const WHO = { you: "User", claude: "Claude", external: "Outside edit" } as const;
const when = (ts: string) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime())
    ? ts
    : d.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
};
const day = (ts: string) =>
  new Date(ts).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
const clock = (ts: string) =>
  new Date(ts).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}...` : one;
};
/** What an edit was, leaving out labels that only say who made it. */
const editText = (e: EditEvent) =>
  e.label && !/^(Claude edit|Edited outside)$/.test(e.label) ? e.label : "edited";
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// ---------------------------------------------------------------------------
// The doc, and what changed in it (as in web/diff/DiffView.tsx, without React)
// ---------------------------------------------------------------------------

const LINK = /^(https?:|mailto:)/i;

function tokens(list: Token[], wrap?: "ins" | "del"): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < list.length; ) {
    const t = list[i];
    let j = i + 1;
    while (j < list.length && !t.br && !list[j].br && list[j].marks === t.marks && list[j].href === t.href) j++;
    const text = list.slice(i, j).map((x) => x.text).join("");
    const marks = t.marks ? t.marks.split(",") : [];
    let n: Node = t.br ? el("br") : document.createTextNode(text);
    if (marks.includes("code")) n = el("code", {}, n);
    if (marks.includes("strike")) n = el("s", {}, n);
    if (marks.includes("italic")) n = el("em", {}, n);
    if (marks.includes("bold")) n = el("strong", {}, n);
    if (marks.includes("raw")) n = el("span", { class: "raw-inline" }, n);
    if (marks.includes("link"))
      n = LINK.test(t.href ?? "")
        ? el("a", { href: t.href, target: "_blank", rel: "noreferrer" }, n)
        : el("span", { class: "link", title: t.href }, n);
    out.push(wrap ? el(wrap, {}, n) : n);
    i = j;
  }
  return out;
}

const wrapOf = (o: TokenOp) => (o.op === "eq" ? undefined : o.op);

function unit(u: Unit, cls = "", content?: Node[]): HTMLElement {
  const body = content ?? tokens(u.tokens ?? []);
  const indent = u.depth * 1.6 + (u.quote ? 0.9 : 0);
  const props = {
    class: `${cls}${u.quote ? " in-quote" : ""}`.trim() || undefined,
    style: indent ? `margin-left:${indent}em` : undefined,
  };
  switch (u.kind) {
    case "heading":
      return el(`h${Math.min(u.level ?? 1, 4)}`, props, body);
    case "item":
    case "toggle":
      return el(
        "div",
        { ...props, class: `item ${props.class ?? ""}` },
        el("span", { class: "marker" }, u.kind === "toggle" ? "▾" : u.marker),
        el("div", {}, body),
      );
    case "code":
      return el("pre", { ...props, class: `code ${cls}` }, content ?? u.value);
    case "hr":
      return el("hr", { class: cls || undefined });
    case "table": {
      const [head, ...rows] = u.rows ?? [];
      const row = (cells: Token[][], tag: string) =>
        el("tr", {}, cells.map((c, i) => el(tag, { style: u.align?.[i] ? `text-align:${u.align[i]}` : undefined }, tokens(c))));
      return el(
        "table",
        props,
        head && el("thead", {}, row(head, "th")),
        el("tbody", {}, rows.map((r) => row(r, "td"))),
      );
    }
    case "front":
    case "raw":
      return el("pre", { ...props, class: `code raw ${cls}` }, u.value);
    default:
      return el("p", props, body);
  }
}

function changed(row: Row): HTMLElement[] {
  if (row.type === "eq") return [unit(row.b)];
  if (row.type === "del") return [unit(row.a, "d-del")];
  if (row.type === "ins") return [unit(row.b, "d-ins")];
  if (row.ops) return [unit(row.b, "", row.ops.flatMap((o) => tokens(o.tokens, wrapOf(o))))];
  if (row.lineOps)
    return [
      unit(
        row.b,
        "",
        row.lineOps.flatMap((o) =>
          o.tokens.map((t) => el("span", { class: o.op === "eq" ? "line" : `line line-${o.op}` }, `${t.text || " "}\n`)),
        ),
      ),
    ];
  return [unit(row.a, "d-del"), unit(row.b, "d-ins")];
}

/** What changed, with long unchanged stretches folded away. */
function diffView(before: string, now: string): HTMLElement {
  const rows = alignUnits(flatten(before), flatten(now));
  const near = (i: number) => {
    for (let k = i - 1; k <= i + 1; k++) if (rows[k] && rows[k].type !== "eq") return true;
    return false;
  };
  const out = el("div", { class: "doc" });
  if (!rows.some((r) => r.type !== "eq"))
    out.append(el("p", { class: "muted" }, "Only spacing or markdown syntax changed, so it reads the same."));
  for (let i = 0; i < rows.length; ) {
    let j = i;
    while (j < rows.length && !near(j)) j++;
    if (j - i > 1) {
      const hidden = rows.slice(i, j);
      const fold = el("button", { class: "fold" }, `${plural(hidden.length, "unchanged block")}`);
      fold.onclick = () => fold.replaceWith(...hidden.flatMap(changed));
      out.append(fold);
      i = j;
    } else out.append(...changed(rows[i++]));
  }
  return out;
}

const docView = (text: string) => el("div", { class: "doc" }, flatten(text).map((u) => unit(u)));

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

type Item = {
  id: string;
  ts: string;
  kind: "edit" | "comment" | "commit";
  who: string;
  cls: string;
  text: string;
  edit?: EditEvent;
  commit?: CommitEvent;
  thread?: string;
};

const STATE = { waiting: "Open", delivered: "Open", working: "Open", replied: "Open", resolved: "Resolved" };

function start(): void {
  const data = [...document.querySelectorAll('script[type="application/json"]')];
  const { events } = parseEvents(data.map((s) => s.textContent).join("\n"));
  const history = historySetting(events) === true;
  const threads = threadsOf(events);
  const byThread = new Map(threads.map((t) => [t.id, t]));
  const edits = editsOf(events);
  const textOf = versions(events);
  const name = document.title.replace(/: comments and history$/, "");

  const items = timeline(events, byThread);
  let filter: "all" | Item["kind"] = "all";
  let selected: string | null = null;
  let showDoc = false;

  const list = el("nav", { class: "side", "aria-label": "Timeline" });
  const main = el("main", { class: "main" });

  /** The doc's text at a moment, and the edit that made it so. */
  const editAt = (ts: string) => edits.filter((e) => e.ts <= ts).at(-1);

  const select = (id: string, doc = false) => {
    selected = id;
    showDoc = doc;
    try {
      window.history.replaceState(null, "", `#${id}`);
    } catch {
      // A sandboxed page may not change its address.
    }
    drawMain();
    for (const b of list.querySelectorAll("[data-id]"))
      b.classList.toggle("active", b.getAttribute("data-id") === id);
    main.scrollTop = 0;
  };

  const tabs = (first: string) =>
    el(
      "div",
      { class: "tabs", role: "group" },
      [first, "Document"].map((label, i) =>
        el(
          "button",
          { "aria-pressed": String(showDoc === (i === 1)), onclick: () => select(selected!, i === 1) },
          label,
        ),
      ),
    );

  const missing = () => el("p", { class: "muted" }, "This version isn't in the file.");
  const docAt = (hash: string | undefined) => {
    const text = hash ? textOf(hash) : null;
    return text === null ? missing() : docView(text);
  };
  const diffOf = (base: string | undefined, hash: string) => {
    const now = textOf(hash);
    if (now === null) return missing();
    const before = base ? textOf(base) : null;
    return before === null ? docView(now) : diffView(before, now);
  };

  function drawMain(): void {
    const it = items.find((x) => x.id === selected);
    const t = byThread.get(it?.thread ?? selected ?? "");
    if (it?.edit) {
      const e = it.edit;
      // An edit stored in full names no base: it follows the one before it.
      const base = e.base ?? edits[edits.indexOf(e) - 1]?.hash;
      main.replaceChildren(
        head(`${it.who}: ${editText(e)}`, `${when(e.ts)}${e.head ? `, on commit ${e.head.slice(0, 7)}` : ""}`, tabs("Changes")),
        showDoc ? docAt(e.hash) : diffOf(base, e.hash),
      );
    } else if (it?.commit) {
      const c = it.commit;
      const commits = events.filter((e): e is CommitEvent => e.type === "commit");
      const prev = commits[commits.indexOf(c) - 1]?.hash ?? edits[0]?.hash;
      main.replaceChildren(
        head(c.subject, `Commit ${c.commit.slice(0, 7)} by ${c.by}, ${when(c.ts)}`, tabs("Changes since the last commit")),
        showDoc ? docAt(c.hash) : diffOf(prev, c.hash),
      );
    } else if (t) {
      const at = editAt(it?.ts ?? t.updatedAt);
      main.replaceChildren(
        head("Comment", `${STATE[t.state]}, started ${when(t.createdAt)}`, at && tabs("Conversation")),
        showDoc && at ? docAt(at.hash) : conversation(t),
      );
    } else {
      main.replaceChildren(
        el("p", { class: "muted empty" }, items.length ? "Pick something on the left." : "No open comments."),
      );
    }
  }

  const head = (title: string, sub: string, extra?: Child) =>
    el("header", { class: "head" }, el("div", {}, el("h1", {}, title), el("p", { class: "muted" }, sub)), extra);

  function drawList(): void {
    const shown = items.filter((i) => filter === "all" || i.kind === filter).reverse();
    const rows: HTMLElement[] = [];
    let last = "";
    for (const i of shown) {
      if (day(i.ts) !== last) rows.push(el("h2", {}, (last = day(i.ts))));
      rows.push(
        el(
          "button",
          {
            class: `row${i.id === selected ? " active" : ""}`,
            "data-id": i.id,
            title: when(i.ts),
            onclick: () => select(i.id),
          },
          el("span", { class: `dot ${i.cls}` }),
          el("span", { class: "row-text" }, el("b", {}, i.who), ` ${i.text}`),
          el("span", { class: "muted" }, clock(i.ts)),
        ),
      );
    }
    const kinds = (["all", "edit", "comment", "commit"] as const).filter(
      (k) => k === "all" || items.some((i) => i.kind === k),
    );
    const label = { all: "All", edit: "Edits", comment: "Comments", commit: "Commits" };
    list.replaceChildren(
      el("div", { class: "title" }, name),
      el(
        "p",
        { class: "muted" },
        history
          ? `${plural(edits.length, "version")}, ${plural(threads.length, "comment thread")}`
          : `${plural(threads.length, "open comment thread")}. History is off, so resolved ones aren't kept.`,
      ),
      kinds.length > 2 &&
        el(
          "div",
          { class: "tabs", role: "group", "aria-label": "Show" },
          kinds.map((k) =>
            el("button", { "aria-pressed": String(filter === k), onclick: () => ((filter = k), drawList()) }, label[k]),
          ),
        ) || "",
      ...rows,
    );
  }

  document.body.append(el("div", { class: "app" }, list, main));
  const wanted = location.hash.slice(1);
  selected = items.some((i) => i.id === wanted) ? wanted : (items.at(-1)?.id ?? null);
  drawList();
  drawMain();
}

function conversation(t: Thread): HTMLElement {
  const quote = t.anchor.exact || t.anchor.removed || "";
  return el(
    "div",
    { class: "thread" },
    el("blockquote", {}, !t.anchor.exact && el("span", { class: "muted" }, "On removed text: "), quote),
    t.messages.map((m) =>
      el(
        "article",
        {},
        el("p", { class: "by" }, el("b", {}, WHO[m.author]), " ", el("span", { class: "muted" }, when(m.ts))),
        el("p", { class: "body" }, m.body),
        m.reaction && el("p", { class: "muted" }, "👍 from the user"),
      ),
    ),
    t.done && el("p", { class: "muted" }, "✓ Claude marked this done"),
    t.state === "resolved" && el("p", { class: "muted" }, "Resolved"),
  );
}

function timeline(events: LogEvent[], threads: Map<string, Thread>): Item[] {
  const items: Item[] = [];
  const started = new Set<string>();
  const comment = (e: { id: string; ts: string }, t: string, by: "you" | "claude" | undefined, text: string) => {
    if (threads.has(t))
      items.push({ id: e.id, ts: e.ts, kind: "comment", who: by ? WHO[by] : "", cls: by ?? "external", text, thread: t });
  };
  for (const e of events) {
    if (e.type === "edit")
      items.push({
        id: e.id,
        ts: e.ts,
        kind: "edit",
        who: WHO[e.by],
        cls: e.by,
        text: editText(e),
        edit: e,
      });
    else if (e.type === "commit")
      items.push({ id: e.id, ts: e.ts, kind: "commit", who: "Commit", cls: "commit", text: e.subject, commit: e });
    else if (e.type === "message") {
      // The current text, as in the conversation, not one since rewritten.
      const body = threads.get(e.t)?.messages.find((m) => m.id === e.id)?.body ?? e.body;
      comment(e, e.t, e.by, `${started.has(e.t) ? "replied" : "commented"}: ${clip(body, 90)}`);
      started.add(e.t);
    } else if (e.type === "rewrite") comment(e, e.t, "you", `edited a comment: ${clip(e.body, 80)}`);
    else if (e.type === "react") comment(e, e.t, "you", e.on ? "gave a thumbs-up" : "took back a thumbs-up");
    else if (e.type === "resolved" || e.type === "reopened" || e.type === "done")
      comment(e, e.t, e.by, e.type === "done" ? "marked a comment done" : `${e.type} a comment`);
  }
  return items;
}

// A merge of two viewer versions leaves both scripts in the file.
const page = window as unknown as { liveMarkdownViewer?: boolean };
if (!page.liveMarkdownViewer) {
  page.liveMarkdownViewer = true;
  start();
}
