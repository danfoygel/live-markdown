// Sequence diff by longest common subsequence. "del" = only in a (old),
// "ins" = only in b (new). Used for block alignment everywhere: saving,
// reloading, merging, and the diff view.

export type Op =
  | { op: "eq"; a: number; b: number }
  | { op: "del"; a: number }
  | { op: "ins"; b: number };

export function lcsOps(a: readonly string[], b: readonly string[]): Op[] {
  // Trim the common prefix and suffix first: most edits touch a few blocks
  // of a long document, and this keeps the DP table tiny.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  )
    suf++;
  const n = a.length - pre - suf;
  const m = b.length - pre - suf;
  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ op: "eq", a: i, b: i });
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[pre + i] === b[pre + j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[pre + i] === b[pre + j]) {
      ops.push({ op: "eq", a: pre + i, b: pre + j });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ op: "del", a: pre + i });
      i++;
    } else {
      ops.push({ op: "ins", b: pre + j });
      j++;
    }
  }
  while (i < n) ops.push({ op: "del", a: pre + i++ });
  while (j < m) ops.push({ op: "ins", b: pre + j++ });
  for (let k = 0; k < suf; k++)
    ops.push({ op: "eq", a: a.length - suf + k, b: b.length - suf + k });
  return ops;
}

// Group an op stream into runs: each run is either all-eq or a maximal
// stretch of dels/inss (a "change").
export type Run =
  | { eq: true; pairs: [number, number][] }
  | { eq: false; dels: number[]; inss: number[] };

export function runsOf(ops: Op[]): Run[] {
  const runs: Run[] = [];
  for (const o of ops) {
    const last = runs[runs.length - 1];
    if (o.op === "eq") {
      if (last?.eq) last.pairs.push([o.a, o.b]);
      else runs.push({ eq: true, pairs: [[o.a, o.b]] });
    } else {
      const run =
        last && !last.eq
          ? last
          : (runs.push({ eq: false, dels: [], inss: [] }), runs[runs.length - 1]);
      if (run.eq) continue;
      if (o.op === "del") run.dels.push(o.a);
      else run.inss.push(o.b);
    }
  }
  return runs;
}
