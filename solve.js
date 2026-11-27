// solve.js v1 — a faster drop-in for makefun-diff 1.0.0.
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
// furthest old-line count per diagonal (the classic Myers V table, with the reference's
// exact validity and tie-break rules), then backtracks the trace to rebuild the same
// script. Lines are interned once to small ints so the hot compare is an int compare.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;
const FORMAT = 'makefun-diff/1';

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** Myers's greedy search over the trimmed middle, returning the edit runs [{kind, count}]. */
function editRuns(a, b) {
  const N = a.length;
  const M = b.length;
  // Vs[d] is the furthest old-line count reached at depth d, indexed (k + d) >> 1 for
  // k = -d..d step 2; -1 means no path on that diagonal (the reference's undefined).
  const Vs = [];
  // Depth 0: the opening snake from (0, 0).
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
      // Deletion from diagonal k-1 (Vp[ki-1]): valid while it still has an old line to delete.
      let delX = -1;
      if (ki - 1 >= 0) {
        const pv = Vp[ki - 1];
        if (pv !== -1 && pv < N) delX = pv + 1;
      }
      // Insertion from diagonal k+1 (Vp[ki]): valid while it still has a new line to insert.
      let insX = -1;
      if (ki < Vp.length) {
        const pv = Vp[ki];
        if (pv !== -1 && pv - (k + 1) < M) insX = pv;
      }
      if (delX === -1 && insX === -1) { V[ki] = -1; continue; }
      // Furthest into the old text; the deletion when both reach one point.
      let xx = delX >= insX ? delX : insX;
      let yy = xx - k;
      while (xx < N && yy < M && a[xx] === b[yy]) { xx++; yy++; }
      V[ki] = xx;
      if (xx >= N && yy >= M) { D = d; break outer; }
    }
    Vs.push(V);
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack the trace: the same choice rule retraces the forward path exactly.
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
  // Merge adjacent runs of one kind.
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern every line once, old and new through one table, so equal lines share one id
  // and the search compares ints.
  const ids = new Map();
  let nextId = 0;
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = aLines[i];
    let id = ids.get(s);
    if (id === undefined) { id = nextId++; ids.set(s, id); }
    a[i] = id;
  }
  const b = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const s = bLines[i];
    let id = ids.get(s);
    if (id === undefined) { id = nextId++; ids.set(s, id); }
    b[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const midRuns = editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix));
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
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
