// The companion file: what it holds with history on and off, how two branches'
// files combine, how older comments and local versions move in, and that what's
// in it can't break out of the page.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CommentStore } from "../server/comments";
import { companionPath, docOf, placeOf, readCompanion, updateCompanion } from "../server/companion";
import { VIEWER_JS, VIEWER_VERSION } from "../server/viewer";
import {
  applyDiff,
  diffTexts,
  editEvent,
  editsOf,
  type LogEvent,
  normalize,
  parseEvents,
  threadsOf,
  versions,
} from "../shared/companion";
import type { Anchor, Thread } from "../shared/types";

const anchor: Anchor = { exact: "storage", prefix: "durable ", suffix: ".", start: 8 };
const sha = (s: string) => new Bun.CryptoHasher("sha1").update(s).digest("hex");

let dir: string;
let repo: string;
let doc: string;
const git = (...args: string[]) => {
  const r = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo },
  );
  if (!r.success) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout.toString();
};
const commit = (msg: string) => (git("add", "-A"), git("commit", "-qm", msg));
const make = () => new CommentStore(join(dir, "data"), repo);
const file = () => companionPath(doc);
const text = () => readFileSync(file(), "utf8");
const events = () => parseEvents(text()).events;
const json = () => join(repo, ".comments", "PLAN.md.json");

function edit(at: string, id: string, ts: string, body: string): void {
  updateCompanion(placeOf(at)!, (es) => [...es, editEvent(es, body, { id, ts, by: "you", hash: sha(body) })]);
}

/** The older format, as the server wrote it before companion files. */
function legacy(): Thread[] {
  const thread = (id: string, state: Thread["state"]): Omit<Thread, "path"> => ({
    id,
    anchor,
    state,
    done: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T11:00:00.000Z",
    messages: [
      { id: `m_${id}1`, author: "you", body: `ask ${id}`, ts: "2026-12-01T10:00:00.000Z" },
      { id: `m_${id}2`, author: "claude", body: "answer", ts: "2026-12-01T11:00:00.000Z", reaction: "up" },
    ],
  });
  const threads = [thread("t_open", "replied"), thread("t_shut", "resolved")];
  mkdirSync(dirname(json()), { recursive: true });
  writeFileSync(json(), JSON.stringify({ version: 1, path: "PLAN.md", threads }));
  return threads as Thread[];
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "companion-")));
  repo = join(dir, "repo");
  doc = join(repo, "PLAN.md");
  mkdirSync(repo);
  mkdirSync(join(dir, "data"));
  git("init", "-q", "-b", "main");
  writeFileSync(doc, "# Plan\n");
  commit("one");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("each doc has its own file, and the file names its doc", () => {
  expect(companionPath("/a/PLAN.md")).toBe("/a/PLAN.history.html");
  expect(companionPath("/a/PLAN.markdown")).toBe("/a/PLAN.markdown.history.html");
  for (const d of ["/a/PLAN.md", "/a/PLAN.markdown"]) expect(docOf(companionPath(d))).toBe(d);
});

describe("the page", () => {
  test("no comment can end the data block, and it comes back as written", () => {
    const nasty = '</script><img src=x onerror=alert(1)><!-- \u2028 "quoted"\n\nnull\n]\n</script>\n<<<<<<< HEAD';
    const s = make();
    s.setHistory(doc, true);
    const t = s.createThread(doc, anchor, nasty);
    expect(text().match(/<\/script>/g)).toHaveLength(2);
    expect(text()).not.toContain("<img");
    expect(make().getThread(t.id)?.messages[0].body).toBe(nasty);
  });

  test("the data block is valid JSON, and the viewer is one line that parses", () => {
    make().createThread(doc, anchor, "q");
    const block = text().match(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/)![1];
    expect(JSON.parse(block).at(-1)).toBeNull();
    expect(VIEWER_JS).not.toContain("\n");
    expect(() => new Bun.Transpiler({ loader: "js" }).scan(VIEWER_JS)).not.toThrow();
  });

  test("an older viewer is replaced on the next write, a newer one is kept", () => {
    const s = make();
    const t = s.createThread(doc, anchor, "q");
    const as = (n: number, js: string) =>
      writeFileSync(
        file(),
        text()
          .replaceAll(/data-viewer="\d+"/g, `data-viewer="${n}"`)
          .replace(/(<script data-viewer="\d+">).*(<\/script>)/, (_, a, b) => a + js + b),
      );
    as(0, "old()");
    s.addMessage(t.id, "claude", "a");
    expect(text()).not.toContain("old()");
    as(VIEWER_VERSION + 1, "newer()");
    s.addMessage(t.id, "claude", "b");
    expect(text()).toContain("newer()");
    expect(s.getThread(t.id)?.messages).toHaveLength(3);
  });

  test("someone else's file under that name, or a newer format, isn't written over", () => {
    writeFileSync(file(), "<h1>mine</h1>");
    const s = make();
    expect(() => s.createThread(doc, anchor, "q")).toThrow("isn't a companion file");
    expect(s.threadsFor(doc)).toEqual([]);
    expect(text()).toBe("<h1>mine</h1>");
    rmSync(file());
    const t = s.createThread(doc, anchor, "q");
    writeFileSync(file(), text().replace('data-format="1"', 'data-format="2"'));
    expect(() => s.addMessage(t.id, "you", "more")).toThrow("newer version");
  });

  test("an event line that doesn't parse, or is of a kind not known here, is kept", () => {
    const s = make();
    const t = s.createThread(doc, anchor, "q");
    const future = '{"id":"z_1","ts":"2026-12-01T00:00:00.000Z","type":"from-a-later-version","t":"z"},';
    writeFileSync(file(), text().replace("\nnull\n", `\n${future}\n{"id":"broken\nnull\n`));
    s.addMessage(t.id, "claude", "a");
    expect(text()).toContain(future);
    expect(text()).toContain('{"id":"broken');
  });
});

describe("versions", () => {
  test("a diff takes one text to the other, whatever is in them", () => {
    for (const [a, b] of [
      ["", "abc"],
      ["abc", ""],
      ["one two three\n", "one 2 three\nfour\n"],
      ["a 😀 b", "a 😃 b"],
    ])
      expect(applyDiff(a, JSON.parse(JSON.stringify(diffTexts(a, b))))).toBe(b);
  });

  test("every version rebuilds, undone ones too, with a full copy now and then", () => {
    let es: LogEvent[] = [];
    const texts: string[] = [];
    for (let i = 0; i < 120; i++) {
      const body = i % 7 === 6 ? texts[i - 2] : `# Doc\n\n${"Some long unchanged text. ".repeat(20)}\n\nLine ${i}.\n`;
      texts.push(body);
      es = [...es, editEvent(es, body, { id: `s${i}`, ts: new Date(i).toISOString(), by: "you", hash: sha(body) })];
    }
    const textOf = versions(parseEvents(es.map((e) => JSON.stringify(e)).join("\n")).events);
    for (const t of texts) expect(textOf(sha(t))).toBe(t);
    expect(editsOf(es).filter((e) => e.text !== undefined)).toHaveLength(3);
  });
});

describe("history on", () => {
  test("keeps resolved threads, what a message said before, and who resolved it", () => {
    const s = make();
    s.setHistory(doc, true);
    const t = s.createThread(doc, anchor, "first draft");
    s.editMessage(t.id, t.messages[0].id, "second draft");
    s.setState(t.id, "resolved", "you");
    expect(make().getThread(t.id)).toMatchObject({ state: "resolved", messages: [{ body: "second draft" }] });
    expect(text()).toContain("first draft");
    expect(events().find((e) => e.type === "resolved")).toMatchObject({ t: t.id, by: "you" });
  });

  test("marks that come and go take one line per thread, not one each", () => {
    const s = make();
    s.setHistory(doc, true);
    const t = s.createThread(doc, anchor, "q");
    const lines = events().length;
    for (const state of ["delivered", "working", "waiting", "delivered"] as const) s.setState(t.id, state);
    for (let i = 0; i < 5; i++) s.updateAnchor(t.id, { ...anchor, start: i });
    expect(events()).toHaveLength(lines);
    expect(make().getThread(t.id)).toMatchObject({ state: "delivered", anchor: { start: 4 } });
  });

  test("a deleted thread's text goes, unlike a resolved one's", () => {
    const s = make();
    s.setHistory(doc, true);
    const t = s.createThread(doc, anchor, "oops, a secret");
    s.deleteThread(t.id);
    expect(text()).not.toContain("a secret");
  });
});

describe("history off", () => {
  test("a rewritten message leaves nothing of what it said once Claude has it", () => {
    const s = make();
    const t = s.createThread(doc, anchor, "harsh");
    s.setState(t.id, "delivered");
    s.editMessage(t.id, t.messages[0].id, "kind");
    s.setState(t.id, "delivered");
    expect(text()).not.toContain("harsh");
  });

  test("turning it off drops edits and resolved threads and keeps the open ones", () => {
    const s = make();
    s.setHistory(doc, true);
    const open = s.createThread(doc, anchor, "open one");
    s.setState(s.createThread(doc, anchor, "shut one").id, "resolved");
    edit(doc, "s1", new Date().toISOString(), "typed then deleted");
    s.setHistory(doc, false);
    expect(s.threadsFor(doc).map((t) => t.id)).toEqual([open.id]);
    expect(text()).not.toContain("shut one");
    expect(text()).not.toContain("typed then deleted");
    expect(s.companion(doc)?.history).toBe(false);
  });
});

describe("moving in the older comments file", () => {
  test("until the user answers, it stays in use with every thread in it", () => {
    legacy();
    const s = make();
    s.addMessage("t_open", "you", "more");
    expect(s.companion(doc)).toMatchObject({ history: null, resolved: 1 });
    expect(existsSync(file())).toBe(false);
    expect(JSON.parse(readFileSync(json(), "utf8")).threads).toHaveLength(2);
  });

  test("history on: every thread moves as it was, and the old file goes", () => {
    const was = legacy();
    make().setHistory(doc, true);
    expect(existsSync(join(repo, ".comments"))).toBe(false);
    expect(make().threadsFor(doc)).toEqual(was.map((t) => ({ ...t, path: doc })));
  });

  test("history off: only the open ones move", () => {
    legacy();
    make().setHistory(doc, false);
    expect(existsSync(json())).toBe(false);
    expect(make().threadsFor(doc).map((t) => t.id)).toEqual(["t_open"]);
    expect(text()).not.toContain("ask t_shut");
  });

  test("one that can't be read is left alone", () => {
    legacy();
    writeFileSync(json(), "<<<<<<< not json");
    expect(() => make().setHistory(doc, true)).toThrow("can't be read");
    expect(existsSync(json())).toBe(true);
  });

  test("beside a new file nobody was asked about, no resolved thread is lost", () => {
    const s = make();
    const mine = s.createThread(doc, anchor, "new");
    legacy(); // merged in from a branch that still had it
    s.addMessage(mine.id, "claude", "a");
    expect(s.threadsFor(doc).map((t) => t.id).sort()).toEqual([mine.id, "t_open", "t_shut"].sort());
    s.setHistory(doc, true);
    expect(make().threadsFor(doc)).toHaveLength(3);
  });

  test("beside a new file, only that file's threads move out of it", () => {
    const s = make();
    const mine = s.createThread(doc, anchor, "new");
    const shut = s.createThread(doc, anchor, "shut");
    s.setState(shut.id, "resolved");
    const future = '{"id":"p_1","ts":"2026-12-01T00:00:00.000Z","type":"proposal","t":"p"},';
    writeFileSync(file(), text().replace("\nnull\n", `\n${future}\n{"id":"broken\nnull\n`));
    legacy();
    s.addMessage(mine.id, "claude", "a");
    expect(text()).toContain(future);
    expect(text()).toContain('{"id":"broken');
    expect(events().map((e) => e.id).sort()).toEqual(["p_1", `x_${shut.id}`].sort());
    expect(make().getThread(mine.id)?.messages).toHaveLength(2);
    s.deleteThread(mine.id);
    expect(make().getThread(mine.id)).toBeUndefined();
    s.setHistory(doc, true);
    expect(text()).toContain(future);
    expect(make().threadsFor(doc)).toHaveLength(2);
  });

  test("one that comes back after the answer is taken in", () => {
    const s = make();
    s.setHistory(doc, true);
    legacy();
    s.absorb(doc);
    expect(existsSync(json())).toBe(false);
    expect(s.threadsFor(doc)).toHaveLength(2);
  });
});

describe("two branches", () => {
  const branch = (name: string, work: () => void) => {
    git("checkout", "-qb", name, "main");
    work();
    commit(name);
  };

  test("the repo is told how to merge these files, once, after what's there", () => {
    writeFileSync(join(repo, ".gitattributes"), "*.png binary");
    const s = make();
    s.createThread(doc, anchor, "q");
    writeFileSync(join(repo, "B.md"), "b\n");
    s.createThread(join(repo, "B.md"), anchor, "q");
    expect(readFileSync(join(repo, ".gitattributes"), "utf8")).toBe(
      "*.png binary\n*.history.html merge=union\n",
    );
  });

  test("git combines their comments and edits, and every version still rebuilds", () => {
    make().setHistory(doc, true);
    edit(doc, "s0", "2026-12-25T10:00:00.000Z", "base text\n");
    const shared = make().createThread(doc, anchor, "shared");
    commit("start");
    branch("a", () => {
      make().addMessage(shared.id, "you", "from a");
      edit(doc, "s1", "2026-12-25T11:00:00.000Z", "base text, a\n");
      edit(doc, "s3", "2026-12-25T13:00:00.000Z", "base text, a again\n");
    });
    branch("b", () => {
      make().addMessage(shared.id, "claude", "from b");
      make().createThread(doc, anchor, "b's own");
      edit(doc, "s2", "2026-12-25T12:00:00.000Z", "b base text\n");
    });
    git("merge", "-q", "a", "-m", "merge");
    const s = make();
    expect(s.threadsFor(doc)).toHaveLength(2);
    expect(s.getThread(shared.id)?.messages.map((m) => m.body)).toEqual(["shared", "from a", "from b"]);
    expect(editsOf(events()).map((e) => e.id)).toEqual(["s0", "s1", "s2", "s3"]);
    const textOf = versions(events());
    for (const t of ["base text\n", "base text, a\n", "base text, a again\n", "b base text\n"])
      expect(textOf(sha(t))).toBe(t);
    // The next write leaves one clean page.
    s.addMessage(shared.id, "you", "after");
    expect(text().match(/<script/g)).toHaveLength(2);
    expect(new Set(events().map((e) => e.id)).size).toBe(events().length);
  });

  test("a file each branch started for itself combines too", () => {
    branch("a", () => make().createThread(doc, anchor, "a"));
    branch("b", () => make().createThread(doc, anchor, "b"));
    git("merge", "-q", "a", "-m", "merge");
    expect(make().threadsFor(doc).map((t) => t.messages[0].body).sort()).toEqual(["a", "b"]);
  });

  test("with history off, a thread one branch closed doesn't come back", () => {
    const t = make().createThread(doc, anchor, "q");
    commit("start");
    branch("a", () => make().addMessage(t.id, "claude", "still open here"));
    branch("b", () => make().setState(t.id, "resolved"));
    git("merge", "-q", "a", "-m", "merge");
    const s = make();
    expect(s.threadsFor(doc)).toEqual([]);
    s.createThread(doc, anchor, "next");
    expect(text()).not.toContain("still open here");
  });

  test("conflict markers, where the merge setting is missing, lose nothing", () => {
    make().createThread(doc, anchor, "start");
    rmSync(join(repo, ".gitattributes"));
    commit("start");
    // Commits only the file: the store puts the setting back when it starts one.
    branch("a", () => make().createThread(doc, anchor, "a"));
    branch("b", () => make().createThread(doc, anchor, "b"));
    expect(() => git("merge", "-q", "a", "-m", "merge")).toThrow("CONFLICT");
    expect(text()).toContain("<<<<<<<");
    const s = make();
    expect(s.threadsFor(doc)).toHaveLength(3);
    s.createThread(doc, anchor, "after");
    expect(text()).not.toContain("<<<<<<<");
    expect(make().threadsFor(doc)).toHaveLength(4);
  });

  test("the order the lines come in doesn't matter", () => {
    const s = make();
    s.setHistory(doc, true);
    s.addMessage(s.createThread(doc, anchor, "q").id, "claude", "a");
    const es = readCompanion(file())!.events;
    expect(threadsOf(normalize([...es].reverse()))).toEqual(threadsOf(es));
  });
});

describe("a renamed doc", () => {
  test("its companion file follows, history and answer included", () => {
    const s = make();
    s.setHistory(doc, true);
    edit(doc, "s1", new Date().toISOString(), "v1");
    s.createThread(doc, anchor, "q");
    git("mv", "PLAN.md", "NEW.md");
    const now = join(repo, "NEW.md");
    expect(s.followRename(now)).toBe("PLAN.md");
    expect(existsSync(file())).toBe(false);
    expect(s.companion(now)?.history).toBe(true);
    expect(editsOf(readCompanion(companionPath(now))!.events)).toHaveLength(1);
    expect(s.threadsFor(now)).toHaveLength(1);
  });

  test("a history isn't attached to a doc told not to keep one", () => {
    const s = make();
    s.setHistory(doc, true);
    s.createThread(doc, anchor, "q");
    rmSync(doc);
    const other = join(repo, "OTHER.md");
    writeFileSync(other, "x\n");
    s.setHistory(other, false);
    expect(() => s.attach(other, "PLAN.md")).toThrow("Turn history on");
    expect(existsSync(file())).toBe(true);
  });
});
