// Pangram AI-detection. Shells out to lab/pangram's stdlib client (which
// handles retries, polling and the pangram-4 model selector). The editor
// builds the plain text to submit (excluded sections already removed) and
// maps the returned window offsets back onto the document.
//
// Window handling is ported from lab/ashby/postings/preview/pangram.ts:
// Pangram may echo a normalized copy of the text, so offsets are remapped to
// the submitted text and kept only if they tile it exactly.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PangramFile, PangramResult, PangramWindow } from "../shared/types";
import { countWords, planChunk, spliceWindows, summarizeWindows } from "./pangram-splice";
import { DATA_DIR, EDITOR_DIR, fileKey, readJSON, sha1, writeJSON } from "./store";

const PANGRAM_DIR = join(EDITOR_DIR, "pangram");

type Raw = {
  start_index: number;
  end_index: number;
  ai_assistance_score: number;
  label?: string;
  confidence?: string;
};

function sanitize(raw: unknown): Raw[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: Raw[] = [];
  for (const e of raw) {
    const c = e as Record<string, unknown>;
    if (
      typeof c?.start_index !== "number" ||
      typeof c.end_index !== "number" ||
      typeof c.ai_assistance_score !== "number"
    ) {
      return null;
    }
    out.push({
      start_index: c.start_index,
      end_index: c.end_index,
      ai_assistance_score: c.ai_assistance_score,
      ...(typeof c.label === "string" ? { label: c.label } : {}),
      ...(typeof c.confidence === "string" ? { confidence: c.confidence } : {}),
    });
  }
  return out;
}

function tiles(windows: Raw[], length: number): boolean {
  let cursor = 0;
  for (const w of windows) {
    if (w.start_index !== cursor || w.end_index <= w.start_index) return false;
    cursor = w.end_index;
  }
  return cursor === length;
}

function remap(windows: Raw[], echoed: string, submitted: string): Raw[] | null {
  if (!tiles(windows, echoed.length)) return null;
  const map = Array.from({ length: echoed.length + 1 }, () => 0);
  let si = 0;
  for (let ei = 0; ei < echoed.length; ei++) {
    while (si < submitted.length && submitted[si] !== echoed[ei]) si++;
    if (si >= submitted.length) return null;
    map[ei] = si++;
  }
  map[echoed.length] = submitted.length;
  return windows.map((w, i) => ({
    ...w,
    start_index: i === 0 ? 0 : map[w.start_index],
    end_index: map[w.end_index],
  }));
}

function env(): Record<string, string> {
  const e: Record<string, string> = { ...(process.env as Record<string, string>) };
  const f = join(PANGRAM_DIR, ".env");
  if (existsSync(f)) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$/);
      if (m) e[m[1]] = m[2];
    }
  }
  return e;
}

export async function detect(text: string): Promise<PangramResult | { error: string }> {
  if (!text.trim()) return { error: "Nothing to check" };
  const e = env();
  if (!e.PANGRAM_API_KEY) {
    return {
      error: "PANGRAM_API_KEY is missing: add it to pangram/.env in the editor's folder",
    };
  }
  const proc = Bun.spawn(["python3", join(PANGRAM_DIR, "lib", "pangram.py"), "detect", "-"], {
    env: e,
    stdin: new Blob([text]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  let res: Record<string, unknown>;
  try {
    res = JSON.parse(out);
  } catch {
    return {
      error:
        (code !== 0 && err.trim().split("\n").pop()) ||
        `unparseable pangram output: ${out.slice(0, 200)}`,
    };
  }
  if (res.error) return { error: String(res.error) };
  let windows = sanitize(res.windows);
  const echoed = typeof res.text === "string" ? res.text : null;
  if (windows && echoed !== null && echoed !== text) windows = remap(windows, echoed, text);
  if (windows && !tiles(windows, text.length)) windows = null;
  return {
    hash: sha1(text),
    verdict: String(res.prediction_short ?? "?"),
    fractionAi: Number(res.fraction_ai ?? 0),
    fractionAiAssisted: Number(res.fraction_ai_assisted ?? 0),
    fractionHuman: Number(res.fraction_human ?? 0),
    checkedAt: new Date().toISOString(),
    windows: windows
      ? windows.map(
          (w): PangramWindow => ({
            start: w.start_index,
            end: w.end_index,
            score: w.ai_assistance_score,
            label: w.label,
            confidence: w.confidence,
          }),
        )
      : null,
    words: countWords(text),
    billedWords: countWords(text),
  };
}

// ---- Spending less (Jesse, 2026-09-27, after about $15 in two hours) -------
// - The same text is never scored twice: results are cached by text hash
//   (in memory, so a restart clears it), and a request for the text the
//   latest check already scored returns that check.
// - Two tabs asking at once share one request.
// - Automatic checks run at most once per MIN_AUTO_INTERVAL_MS per file.
// - Automatic checks re-score only the paragraphs around the edit
//   (pangram-splice.ts) when that's well under the whole document.

export const MIN_AUTO_INTERVAL_MS = 30_000;
const lastStart = new Map<string, number>();
const inflight = new Map<string, Promise<CheckOutcome>>();
const cache = new Map<string, PangramResult>();

async function detectCached(text: string): Promise<PangramResult | { error: string }> {
  const h = sha1(text);
  const hit = cache.get(h);
  if (hit) return { ...hit, checkedAt: new Date().toISOString(), billedWords: 0 };
  const r = await detect(text);
  if (!("error" in r)) {
    cache.set(h, r);
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
  }
  return r;
}

export type CheckOutcome =
  | { result: PangramResult; file: PangramFile; reused?: boolean }
  | { throttled: true; retryInMs: number }
  | { error: string };

/** Scores a whole document (`auto` for the editor's automatic re-checks). */
export function check(absPath: string, text: string, auto: boolean): Promise<CheckOutcome> {
  const hash = sha1(text);
  const f = pangramFor(absPath);
  // A manual check of text the latest partial check covered still runs, since
  // it asks for a full score.
  if (f.latest?.hash === hash && (auto || !f.latest.partial)) {
    return Promise.resolve({ result: f.latest, file: f, reused: true });
  }
  const key = `${absPath}\0${hash}\0${auto}`;
  const running = inflight.get(key);
  if (running) return running;
  if (auto) {
    const wait = (lastStart.get(absPath) ?? 0) + MIN_AUTO_INTERVAL_MS - Date.now();
    if (wait > 0) return Promise.resolve({ throttled: true, retryInMs: wait });
  }
  lastStart.set(absPath, Date.now());
  const p = run(absPath, text, auto, f).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function run(
  absPath: string,
  text: string,
  auto: boolean,
  f: PangramFile,
): Promise<CheckOutcome> {
  let result: PangramResult | null = null;
  const prev = f.latest;
  const plan = auto && prev?.text !== undefined && prev.windows ? planChunk(prev.text, text) : null;
  if (plan && prev?.text !== undefined && prev.windows) {
    const chunk = await detectCached(text.slice(plan.start, plan.end));
    if ("error" in chunk) return chunk;
    const windows = chunk.windows
      ? spliceWindows(prev.windows, prev.text.length, text.length, plan, chunk.windows)
      : null;
    if (windows) {
      result = {
        hash: sha1(text),
        ...summarizeWindows(windows, text.length),
        checkedAt: new Date().toISOString(),
        windows,
        words: countWords(text),
        partial: true,
        billedWords: chunk.billedWords,
      };
    }
  }
  if (!result) {
    const full = await detectCached(text);
    if ("error" in full) return full;
    result = full;
  }
  return { result, file: recordResult(absPath, { ...result, text }) };
}

export async function checkSelection(text: string): Promise<PangramResult | { error: string }> {
  return detectCached(text);
}

function pangramPath(absPath: string): string {
  return join(DATA_DIR, "pangram", `${fileKey(absPath)}.json`);
}

export function pangramFor(absPath: string): PangramFile {
  return readJSON<PangramFile>(pangramPath(absPath), { latest: null, history: [], excluded: [] });
}

export function recordResult(absPath: string, r: PangramResult): PangramFile {
  const f = pangramFor(absPath);
  f.latest = r;
  f.history.push({
    hash: r.hash,
    verdict: r.verdict,
    fractionAi: r.fractionAi,
    checkedAt: r.checkedAt,
    words: r.words,
    ...(r.partial ? { partial: true } : {}),
    ...(r.billedWords !== undefined ? { billedWords: r.billedWords } : {}),
  });
  f.history = f.history.slice(-60);
  writeJSON(pangramPath(absPath), f);
  return f;
}

export function setExcluded(absPath: string, excluded: string[]): PangramFile {
  const f = pangramFor(absPath);
  f.excluded = excluded;
  writeJSON(pangramPath(absPath), f);
  return f;
}
