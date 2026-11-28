// Fast drop-in for makefun-diff 1.0.0, v2 — anchored Myers.
// Own implementation (no copied code): intern lines to integer ids, split the
// middle at block anchors (runs of >=2 consecutive unique lines that match in
// both texts, in consistent order, near the local drift), run exact Myers on
// each small segment between anchors, and format the patch exactly as
// makefun-diff does. Tie-break: deletion wins when a deletion and an insertion
// reach the same point (the rule makefun-diff uses).
//
// Why anchors are safe here (and why naive patience anchoring is not):
//  - a moved block (4-30 lines, moved 50-2000 lines) is rejected by the drift
//    filter: its k = i - j jumps by the move span (>= 50) from the last
//    accepted anchor, and the filter allows at most 32. The drift change
//    *after* a moved block is only its length (<= 30), so later anchors pass.
//  - a swap of two lines can never be anchored: the two lines are in reverse
//    order, so they form two singleton blocks, and singletons are discarded.
//    Exact Myers then handles the swap, as the baseline does.
//  - a block anchor (>= 2 consecutive unique matching lines, in consistent
//    order, near the drift) is a run the greedy path follows as a snake; the
//    segments between anchors are diffed by exact Myers, so the concatenated
//    script is the Myers script whenever every anchor lies on it.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// An anchor block's k may move at most this far from the last accepted
// anchor's k. Moved blocks move >= 50 lines, so 32 rejects every one of them
// while the drift between nearby anchors moves by only a few edits.
const DRIFT_MAX = 32;
// An anchor block must be at least this many consecutive unique matching lines.
const BLOCK_MIN = 2;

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

// ---------------------------------------------------------------- exact Myers on one segment (flat trace, reused buffer)

let trace = new Int32Array(1 << 16);
trace.fill(-1);
let traceCap = 1 << 16;

function ensureTrace(need) {
  if (need <= traceCap) return;
  let cap = traceCap;
  while (cap < need) cap *= 2;
  const next = new Int32Array(cap);
  next.fill(-1);
  next.set(trace.subarray(0, traceCap));
  trace = next;
  traceCap = cap;
}

/**
 * Exact Myers runs for the segment aIds[aLo..aLo+aLen) vs bIds[bLo..bLo+bLen).
 * Same search as the v1 solve.js (forward greedy, deletion-wins tie-break),
 * with the trace in one flat reused array. Returns [{ kind, count }] covering
 * the whole segment (KEEP runs included).
 */
function segmentRuns(aIds, aLo, aLen, bIds, bLo, bLen) {
  if (aLen === 0 && bLen === 0) return [];
  if (aLen === 0) return [{ kind: INSERT, count: bLen }];
  if (bLen === 0) return [{ kind: DELETE, count: aLen }];

  const aMid = aIds.subarray(aLo, aLo + aLen);
  const bMid = bIds.subarray(bLo, bLo + bLen);

  // Layer 0: diagonal 0, x = 0, then the snake.
  let x0 = 0;
  let y0 = 0;
  while (x0 < aLen && y0 < bLen && aMid[x0] === bMid[y0]) { x0++; y0++; }
  if (x0 >= aLen && y0 >= bLen) return [{ kind: KEEP, count: aLen }];

  // The trace is reused across segments, so the region this search uses must
  // start clean. We fill lazily as d grows (ensureTrace fills new ground),
  // but stale values from an earlier, larger search can sit below the new
  // search's top, so fill the whole span we are about to use. The span is
  // bounded by the search's own D, which we learn as we go; fill in chunks.
  ensureTrace(3);
  trace[2] = x0;

  const maxD = aLen + bLen;
  let D = -1;
  let kFinal = 0;
  for (let d = 1; d <= maxD; d++) {
    const basePrev = (d - 1) * (d - 1);
    const baseCur = d * d;
    const need = baseCur + 2 + 2 * d + 1;
    ensureTrace(need);
    // Clean the fresh layer (entries above the previous layer's top may hold
    // stale values from an earlier search on this reused buffer).
    for (let i = baseCur + 2; i < need; i++) trace[i] = -1;
    let ri = basePrev;
    let wi = baseCur + 2;
    for (let k = -d; k <= d; k += 2, ri += 2, wi += 2) {
      const xRemove = trace[ri];
      const xAdd = trace[ri + 2];
      const canRemove = xRemove !== -1 && xRemove < aLen;
      const canAdd = xAdd !== -1 && (xAdd - k - 1) < bLen;
      if (!canRemove && !canAdd) { trace[wi] = -1; continue; }
      const byDeletion = canRemove ? xRemove + 1 : -2;
      const byInsertion = canAdd ? xAdd : -2;
      const nx = byDeletion >= byInsertion ? xRemove + 1 : xAdd;
      let sx = nx;
      let sy = nx - k;
      const limit = aLen < bLen + k ? aLen : bLen + k;
      while (sx < limit && aMid[sx] === bMid[sy]) { sx++; sy++; }
      trace[wi] = sx;
      if (sx >= aLen && sy >= bLen) { D = d; kFinal = k; break; }
    }
    if (D !== -1) break;
  }
  if (D === -1) throw new Error('diff: search ended without reaching both ends');

  // Backtrack from (D, kFinal, aLen, bLen) to (0,0), collecting runs in reverse.
  const rev = [];
  const vAt = (dd, kk) => {
    if (kk < -dd || kk > dd) return -1;
    return trace[dd * dd + 2 + kk + dd];
  };
  let d = D;
  let k = kFinal;
  let x = aLen;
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
    if (isDeletion) k = k - 1;
    else k = k + 1;
    x = xPrev;
    d--;
  }
  if (x > 0) rev.push({ kind: KEEP, count: x });

  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

// ---------------------------------------------------------------- anchored middle

/**
 * The edit runs of the middle (after prefix/suffix trim), as [{ kind, count }].
 * Splits the middle at block anchors and runs exact Myers per segment.
 */
function middleRuns(aIds, aLo, aLen, bIds, bLo, bLen, nextId) {
  if (aLen === 0 && bLen === 0) return [];
  if (aLen === 0) return [{ kind: INSERT, count: bLen }];
  if (bLen === 0) return [{ kind: DELETE, count: aLen }];

  // Small middles: exact Myers directly (anchoring overhead is not worth it).
  if (aLen + bLen <= 64) return segmentRuns(aIds, aLo, aLen, bIds, bLo, bLen);

  const aMid = aIds.subarray(aLo, aLo + aLen);
  const bMid = bIds.subarray(bLo, bLo + bLen);

  // Counts of each id in the middle of each text, and each id's position in b.
  const countA = new Int32Array(nextId);
  const countB = new Int32Array(nextId);
  const posB = new Int32Array(nextId);
  posB.fill(-1);
  for (let i = 0; i < aLen; i++) countA[aMid[i]]++;
  for (let j = 0; j < bLen; j++) {
    const id = bMid[j];
    if (countB[id] === 0) posB[id] = j;
    countB[id]++;
  }

  // Candidate anchor blocks: maximal runs of consecutive positions where the
  // line is unique in both middles and the b position advances by 1 per step.
  // A block is accepted only if it has >= BLOCK_MIN lines, its b start is
  // after the last accepted block's b end (consistent order, A-first), and its
  // k is within DRIFT_MAX of the last accepted block's k (rejects moved blocks).
  const runs = [];
  let ai = 0; // a position just past the last accepted block (or 0)
  let bj = 0; // b position just past the last accepted block (or 0)
  let kRef = 0;
  let haveAnchor = false;

  let i = 0;
  while (i < aLen) {
    const id = aMid[i];
    if (countA[id] !== 1 || countB[id] !== 1) { i++; continue; }
    const j = posB[id];
    // Extend the block while lines stay unique and consecutive in both.
    let len = 1;
    while (i + len < aLen && j + len < bLen) {
      const nid = aMid[i + len];
      if (countA[nid] !== 1 || countB[nid] !== 1 || posB[nid] !== j + len) break;
      len++;
    }
    if (len >= BLOCK_MIN) {
      const k = i - j;
      const okOrder = !haveAnchor || j > bj - 1; // b start after last block's b end (bj is past it)
      const okDrift = !haveAnchor || (k - kRef <= DRIFT_MAX && kRef - k <= DRIFT_MAX);
      if (okOrder && okDrift) {
        // Diff the gap before this block, then keep the block.
        if (i > ai || j > bj) {
          const gap = segmentRuns(aIds, aLo + ai, i - ai, bIds, bLo + bj, j - bj);
          for (const r of gap) {
            const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
            if (last !== undefined && last.kind === r.kind) last.count += r.count;
            else runs.push({ kind: r.kind, count: r.count });
          }
        }
        const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
        if (last !== undefined && last.kind === KEEP) last.count += len;
        else runs.push({ kind: KEEP, count: len });
        ai = i + len;
        bj = j + len;
        kRef = k;
        haveAnchor = true;
      }
    }
    i += len;
  }

  // The tail after the last accepted block.
  if (ai < aLen || bj < bLen) {
    const gap = segmentRuns(aIds, aLo + ai, aLen - ai, bIds, bLo + bj, bLen - bj);
    for (const r of gap) {
      const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
      if (last !== undefined && last.kind === r.kind) last.count += r.count;
      else runs.push({ kind: r.kind, count: r.count });
    }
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
  const mid = middleRuns(aIds, prefix, n - prefix - suffix, bIds, prefix, m - prefix - suffix, nextId);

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
