// solve.js v4 — a faster drop-in for makefun-diff 1.0.0.
//
// The rule, exactly as the reference states it (kit RULES.txt; vendor/makefun-diff header):
// lines cut after every \n (a \r is part of its line); common prefix kept, then common
// suffix of what is left; between them Myers's greedy search from the first lines, keeping
// on each diagonal the path reaching furthest into the old text, deletion winning a tie,
// never moving past either text's end, pruning no edge diagonal, snaking over every run of
// equal lines; the first path to reach both ends is the script. The patch format is the
// reference's: `makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I`, hunks with
// 3 kept lines of context, runs at most 6 kept lines apart sharing a hunk, `%` after a
// line with no trailing newline.
//
// Speed vs the reference: the reference keeps every candidate path as a linked list of
// heap objects and walks it per step. This keeps, per edit depth d, one Int32Array of the
// furthest old-line count per diagonal (the classic Myers V table), then backtracks the
// trace to rebuild the same script. Lines are interned once to small ints so the hot
// compare is an int compare.
//
// v4: the interior loop carries the deletion predecessor forward (it is the
// previous diagonal's insertion predecessor), halving the V reads.
// v3: the forward loop drops the reference's per-candidate validity checks. That is exact
// here, not an approximation: a validity check can only fire on a path that has already
// consumed a whole text, and the search's own accounting shows such a path cannot reach
// both ends before the true edit distance (any terminating state, overshot or not, needs
// at least the true distance in edits: its kept lines are a common subsequence, so
// 2*kept + edits >= old + new). The backtrack therefore re-checks every step it takes
// (predecessor inside both texts, the edit legal, the snake non-negative) and the runs
// are verified (exact consumption, every kept line truly equal); any violation falls
// back to the checked implementation (editRunsChecked), which applies the reference's
// validity rules literally. The fast path and the checked path agree on every practice
// case, byte for byte with the reference.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;
const FORMAT = 'makefun-diff/1';

/** Backtrack the V trace, checking every step; throws when a step is not a real position. */
function backtrack(Vs, D, N, M) {
  const rev = [];
  let X = N;
  let Y = M;
  for (let d = D; d >= 1; d--) {
    const Vp = Vs[d - 1];
    const k = X - Y;
    const ki = (k + d) >> 1;
    // The choice rule mirrors the forward pass exactly: furthest into the old text,
    // the deletion when both reach one point. -1 here only marks an absent predecessor.
    const delX = ki - 1 >= 0 ? Vp[ki - 1] + 1 : -1;
    const insX = ki < Vp.length ? Vp[ki] : -1;
    if (delX >= insX) {
      const prevX = Vp[ki - 1];
      const prevY = prevX - (k - 1);
      if (!(prevX >= 0 && prevX < N && prevY >= 0 && prevY <= M)) throw new Error('fast path: deletion predecessor out of bounds');
      const snake = X - (prevX + 1);
      if (snake < 0) throw new Error('fast path: negative snake');
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
      rev.push({ kind: DELETE, count: 1 });
      X = prevX;
      Y = prevY;
    } else {
      const prevX = Vp[ki];
      const prevY = prevX - (k + 1);
      if (!(prevX >= 0 && prevX <= N && prevY >= 0 && prevY < M)) throw new Error('fast path: insertion predecessor out of bounds');
      const snake = X - prevX;
      if (snake < 0) throw new Error('fast path: negative snake');
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
      rev.push({ kind: INSERT, count: 1 });
      X = prevX;
      Y = prevY;
    }
  }
  if (X > 0) rev.push({ kind: KEEP, count: X });
  if (X < 0 || X !== Y) throw new Error('fast path: backtrack did not return to the origin');
  rev.reverse();
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** Myers's greedy search, fast path (no per-candidate validity checks; see header). */
function editRunsFast(a, b) {
  const N = a.length;
  const M = b.length;
  const Vs = [];
  let x = 0;
  let y = 0;
  while (x < N && y < M && a[x] === b[y]) { x++; y++; }
  const v0 = new Int32Array(1);
  v0[0] = x;
  Vs.push(v0);
  if (x >= N && y >= M) return [{ kind: KEEP, count: x }];

  let D = -1;
  outer: for (let d = 1; d <= N + M; d++) {
    const V = new Int32Array(d + 1);
    const Vp = Vs[d - 1];
    const vpLen = Vp.length;
    // Edge diagonal k = -d: only the insertion from k + 1 can reach it.
    {
      let xx = Vp[0];
      let yy = xx + d;
      while (xx < N && yy < M && a[xx] === b[yy]) { xx++; yy++; }
      V[0] = xx;
      if (xx >= N && yy >= M) { D = d; break outer; }
    }
    // Interior diagonals: both predecessors exist by index. The deletion
    // predecessor of this diagonal is the insertion predecessor of the last one,
    // so carry it forward instead of reading it twice.
    let prevIns = Vp[0];
    for (let k = -d + 2, ki = 1; k <= d - 2; k += 2, ki++) {
      const insVal = Vp[ki];
      const delVal = prevIns;
      prevIns = insVal;
      let xx = delVal + 1 >= insVal ? delVal + 1 : insVal;
      let yy = xx - k;
      while (xx < N && yy < M && a[xx] === b[yy]) { xx++; yy++; }
      V[ki] = xx;
      if (xx >= N && yy >= M) { D = d; break outer; }
    }
    // Edge diagonal k = d: only the deletion from k - 1 can reach it.
    {
      const ki = d;
      let xx = Vp[vpLen - 1] + 1;
      let yy = xx - d;
      while (xx < N && yy < M && a[xx] === b[yy]) { xx++; yy++; }
      V[ki] = xx;
      if (xx >= N && yy >= M) { D = d; break outer; }
    }
    Vs.push(V);
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  return backtrack(Vs, D, N, M);
}

/** Myers's greedy search with the reference's validity rules applied literally. */
function editRunsChecked(a, b) {
  const N = a.length;
  const M = b.length;
  const Vs = [];
  let x = 0;
  let y = 0;
  while (x < N && y < M && a[x] === b[y]) { x++; y++; }
  const v0 = new Int32Array(1);
  v0[0] = x;
  Vs.push(v0);
  if (x >= N && y >= M) return [{ kind: KEEP, count: x }];

  let D = -1;
  outer: for (let d = 1; d <= N + M; d++) {
    const V = new Int32Array(d + 1).fill(-1);
    const Vp = Vs[d - 1];
    for (let k = -d; k <= d; k += 2) {
      const ki = (k + d) >> 1;
      let delX = -1;
      if (ki - 1 >= 0) {
        const pv = Vp[ki - 1];
        if (pv !== -1 && pv < N) delX = pv + 1;
      }
      let insX = -1;
      if (ki < Vp.length) {
        const pv = Vp[ki];
        if (pv !== -1 && pv - (k + 1) < M) insX = pv;
      }
      if (delX === -1 && insX === -1) { V[ki] = -1; continue; }
      let xx = delX >= insX ? delX : insX;
      let yy = xx - k;
      while (xx < N && yy < M && a[xx] === b[yy]) { xx++; yy++; }
      V[ki] = xx;
      if (xx >= N && yy >= M) { D = d; break outer; }
    }
    Vs.push(V);
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  // The checked trace backtracks with the same choice rule and the same bounds.
  const rev = [];
  let X = N;
  let Y = M;
  for (let d = D; d >= 1; d--) {
    const Vp = Vs[d - 1];
    const k = X - Y;
    const ki = (k + d) >> 1;
    let delX = -1;
    if (ki - 1 >= 0) {
      const pv = Vp[ki - 1];
      if (pv !== -1 && pv < N) delX = pv + 1;
    }
    let insX = -1;
    if (ki < Vp.length) {
      const pv = Vp[ki];
      if (pv !== -1 && pv - (k + 1) < M) insX = pv;
    }
    if (delX >= insX) {
      const prevX = Vp[ki - 1];
      const prevY = prevX - (k - 1);
      const snake = X - (prevX + 1);
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
      rev.push({ kind: DELETE, count: 1 });
      X = prevX;
      Y = prevY;
    } else {
      const prevX = Vp[ki];
      const prevY = prevX - (k + 1);
      const snake = X - prevX;
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
      rev.push({ kind: INSERT, count: 1 });
      X = prevX;
      Y = prevY;
    }
  }
  if (X > 0) rev.push({ kind: KEEP, count: X });
  rev.reverse();
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A run list is a real edit script of a into b: exact consumption, every kept line equal. */
function verifyRuns(runs, a, b, n, m) {
  let o = 0;
  let p = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      for (let i = 0; i < r.count; i++) {
        if (o + i >= n || p + i >= m || a[o + i] !== b[p + i]) return false;
      }
      o += r.count;
      p += r.count;
    } else if (r.kind === DELETE) {
      o += r.count;
    } else {
      p += r.count;
    }
  }
  return o === n && p === m;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, part, bare) {
  return bare ? `${op}${part}\n%\n` : `${op}${part}\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  // Lines, cut after every '\n'. parts[i] is a line without its '\n'; only the last
  // part of a text not ending in '\n' is a bare line (no trailing newline).
  const aParts = input.old.split('\n');
  const bParts = input.new.split('\n');
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  const aBare = aParts[aLast] !== '';
  const bBare = bParts[bLast] !== '';
  const n = aLast + (aBare ? 1 : 0);
  const m = bLast + (bBare ? 1 : 0);

  // Intern every line once, old and new through one table, so equal lines share one id
  // and the search compares ints. A bare last line is keyed with a '\n' prefix, which no
  // split part can hold, so it never equals a line that ends with '\n'.
  const ids = new Map();
  let nextId = 0;
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const key = i === aLast ? `\n${aParts[i]}` : aParts[i];
    let id = ids.get(key);
    if (id === undefined) { id = nextId++; ids.set(key, id); }
    a[i] = id;
  }
  const b = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const key = i === bLast ? `\n${bParts[i]}` : bParts[i];
    let id = ids.get(key);
    if (id === undefined) { id = nextId++; ids.set(key, id); }
    b[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const aMid = a.subarray(prefix, n - suffix);
  const bMid = b.subarray(prefix, m - suffix);
  let midRuns;
  try {
    midRuns = editRunsFast(aMid, bMid);
  } catch {
    midRuns = editRunsChecked(aMid, bMid);
  }
  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  push(KEEP, prefix);
  for (const r of midRuns) push(r.kind, r.count);
  push(KEEP, suffix);
  if (!verifyRuns(runs, a, b, n, m)) {
    // A failed verification means the fast path diverged: redo with the checked search.
    const safe = editRunsChecked(aMid, bMid);
    runs.length = 0;
    push(KEEP, prefix);
    for (const r of safe) push(r.kind, r.count);
    push(KEEP, suffix);
    if (!verifyRuns(runs, a, b, n, m)) throw new Error('makefun-diff: no valid edit script found');
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aParts[at], at === aLast && aBare));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aParts[c.o + i], c.o + i === aLast && aBare));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bParts[c.p + i], c.p + i === bLast && bBare));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aParts[at], at === aLast && aBare));
  }
  return out.join('');
}
