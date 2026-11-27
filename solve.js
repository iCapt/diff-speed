// Fast drop-in for makefun-diff 1.0.0.
// Own implementation (no copied code): intern lines to integer ids, run Myers on
// ids with a dense Int32Array frontier, record the V history, backtrack to rebuild
// the exact edit script, then format the patch exactly as makefun-diff does.
// Tie-break: deletion wins when a deletion and an insertion reach the same point.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Split a text into lines, each with its "\n" except possibly the last. */
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) {
      if (start < text.length) lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
  return lines;
}

/** A line as the patch writes it: op, the line, a newline, and "%" when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/**
 * The edit runs of the middle (after prefix/suffix trim), as [{ kind, count }],
 * where kind is KEEP / DELETE / INSERT. aIds and bIds are the interned id arrays
 * (Int32Array), aLo/aHi and bLo/bHi the middle ranges. aLen/bLen are the lengths.
 * Returns the runs of the middle only.
 */
function middleRuns(aIds, aLo, aLen, bIds, bLo, bLen) {
  if (aLen === 0 && bLen === 0) return [];
  if (aLen === 0) return [{ kind: INSERT, count: bLen }];
  if (bLen === 0) return [{ kind: DELETE, count: aLen }];

  // Views of the middle, so the hot loop indexes with bare sx / sy.
  const aMid = aIds.subarray(aLo, aLo + aLen);
  const bMid = bIds.subarray(bLo, bLo + bLen);

  const maxD = aLen + bLen;
  // Layers: one Int32Array per edit distance d, holding the furthest x for
  // each diagonal. Layer d has 2d+5 slots (a pad slot on each side, so the
  // reads for k-1 / k+1 never go out of bounds); diagonal k lives at
  // index k+d+2. Each layer is a stable const array, so the hot loop stays
  // optimizable, and the backtrack reads the layers back afterwards.
  const layers = [];
  const layer0 = new Int32Array(5);
  layer0.fill(-1);

  // Layer 0: diagonal 0, x = 0, then the snake.
  let x0 = 0;
  let y0 = 0;
  while (x0 < aLen && y0 < bLen && aMid[x0] === bMid[y0]) { x0++; y0++; }
  layer0[2] = x0;
  layers.push(layer0);
  if (x0 >= aLen && y0 >= bLen) return []; // middle identical (should not happen after trim)

  let D = -1;
  let kFinal = 0;
  for (let d = 1; d <= maxD; d++) {
    const prev = layers[d - 1];
    const cur = new Int32Array(2 * d + 5);
    cur.fill(-1);
    // ri is the index of prev[k-1]; wi is the index of cur[k].
    // Both advance by 2 as k advances by 2. prev index of diagonal kk is
    // kk+d+1, so for kk=k-1 it is k+d (0 when k=-d); cur index of k is k+d+2.
    let ri = 0;
    let wi = 2;
    for (let k = -d; k <= d; k += 2, ri += 2, wi += 2) {
      const xRemove = prev[ri];
      const xAdd = prev[ri + 2];
      const canRemove = xRemove !== -1 && xRemove < aLen;
      const canAdd = xAdd !== -1 && (xAdd - k - 1) < bLen;
      if (!canRemove && !canAdd) { cur[wi] = -1; continue; }
      const byDeletion = canRemove ? xRemove + 1 : -2;
      const byInsertion = canAdd ? xAdd : -2;
      let nx;
      if (byDeletion >= byInsertion) nx = xRemove + 1;
      else nx = xAdd;
      let sx = nx;
      let sy = nx - k;
      const limit = aLen < bLen + k ? aLen : bLen + k;
      while (sx < limit && aMid[sx] === bMid[sy]) { sx++; sy++; }
      cur[wi] = sx;
      if (sx >= aLen && sy >= bLen) { D = d; kFinal = k; layers.push(cur); break; }
    }
    if (D === -1) layers.push(cur);
    else break;
  }
  if (D === -1) throw new Error('diff: search ended without reaching both ends');

  // Backtrack from (D, kFinal, aLen, bLen) to (0,0), collecting runs in reverse.
  const rev = []; // { kind, count } in reverse order (last operation first)
  const vAt = (dd, kk) => {
    if (kk < -dd || kk > dd) return -1;
    return layers[dd][kk + dd + 2];
  };
  let d = D;
  let k = kFinal;
  let x = aLen;
  // y = x - k at every step (kept implicit).
  while (d > 0) {
    const xDel = vAt(d - 1, k - 1);
    const xIns = vAt(d - 1, k + 1);
    const canRemove = xDel !== -1 && xDel < aLen;
    const canAdd = xIns !== -1 && (xIns - k - 1) < bLen;
    const byDeletion = canRemove ? xDel + 1 : -2;
    const byInsertion = canAdd ? xIns : -2;
    const isDeletion = byDeletion >= byInsertion;
    let xPrev;
    let snakeLen;
    if (isDeletion) {
      xPrev = xDel;
      snakeLen = x - (xDel + 1);
    } else {
      xPrev = xIns;
      snakeLen = x - xIns;
    }
    if (snakeLen > 0) rev.push({ kind: KEEP, count: snakeLen });
    rev.push({ kind: isDeletion ? DELETE : INSERT, count: 1 });
    // Move to the predecessor.
    if (isDeletion) { k = k - 1; }
    else { k = k + 1; }
    x = xPrev;
    d--;
  }
  // Initial snake at layer 0 (from (0,0) to (x, x)); x should be 0 after trim, but keep it general.
  if (x > 0) rev.push({ kind: KEEP, count: x });

  // Reverse into forward order and merge consecutive runs of the same kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** makefun-diff 1.0.0's answer for one case's input { old, new }. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aStr = splitLines(input.old);
  const bStr = splitLines(input.new);
  const n = aStr.length;
  const m = bStr.length;
  // Intern lines to integer ids (shared map so equal lines share an id).
  const idMap = new Map();
  let nextId = 0;
  const aIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const line = aStr[i];
    let id = idMap.get(line);
    if (id === undefined) { id = nextId++; idMap.set(line, id); }
    aIds[i] = id;
  }
  const bIds = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const line = bStr[i];
    let id = idMap.get(line);
    if (id === undefined) { id = nextId++; idMap.set(line, id); }
    bIds[i] = id;
  }
  // Common prefix, then common suffix of what is left (on ids).
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const mid = middleRuns(aIds, prefix, n - prefix - suffix, bIds, prefix, m - prefix - suffix);

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [FORMAT + ' old=' + n + ' new=' + m + ' hunks=' + hunks.length + ' deleted=' + deleted + ' inserted=' + inserted + '\n'];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push('@ ' + (oldStart + 1) + ' ' + (oldEnd - oldStart) + ' ' + (newStart + 1) + ' ' + (newEnd - newStart) + '\n');
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aStr[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aStr[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bStr[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aStr[at]));
  }
  return out.join('');
}
