// lib/solver.mjs
//
// Two-phase (Kociemba-style) Rubik's Cube solver, written from scratch
// from first principles. No copied solver code, no dependencies, no network.
//
// Model: cubie model (corner permutation/orientation + edge
// permutation/orientation). Phase 1 drives the cube into the G1 subgroup
// (all edges oriented, all corners oriented, middle-slice edges inside the
// slice). Phase 2 finishes the cube using only quarter-turns of U/D and
// half-turns of the other faces.
//
// Move tables and pruning tables are generated at run time from the move
// definitions (typed arrays, BFS from the solved state), so the solver is
// fully deterministic: same input -> byte-identical output. No randomness
// and no wall-clock use anywhere in the solve path; search is bounded by
// depth limits and deterministic node counters.
//
// Solution length is measured in the half-turn metric (HTM): every move
// in the returned array counts as 1, including "U2".

// ---------------------------------------------------------------- moves

export const MOVE_NAMES = [
  'U', 'U2', "U'",
  'D', 'D2', "D'",
  'R', 'R2', "R'",
  'L', 'L2', "L'",
  'F', 'F2', "F'",
  'B', 'B2', "B'",
];

const MOVE_INDEX = Object.fromEntries(MOVE_NAMES.map((n, i) => [n, i]));

// Face of move m (0=U, 1=D, 2=R, 3=L, 4=F, 5=B).
const FACE_OF = new Uint8Array(18);
for (let m = 0; m < 18; m++) FACE_OF[m] = (m / 3) | 0;

// G1 moves (phase 2): quarter-turns of U/D, half-turns of R/L/F/B.
const G1_MOVES = [0, 1, 2, 3, 4, 5, 7, 10, 13, 16];

// ---------------------------------------------------------------- cubie model
//
// Corner positions: 0=URF 1=UFL 2=ULB 3=UBR 4=DFR 5=DLF 6=DBL 7=DRB
// Edge   positions: 0=UR 1=UF 2=UL 3=UB 4=DR 5=DF 6=DL 7=DB
//                    8=FR 9=FL 10=BL 11=BR  (8..11 are the UD-slice edges)
// A move is a permutation: newCp[i] = oldCp[move.cp[i]], and the
// orientation of the cubie arriving at i is
//   (oldCo[move.cp[i]] + move.co[i]) mod 3   (corners)
//   (oldEo[move.ep[i]] + move.eo[i]) mod 2   (edges)
// Base quarter-turns are clockwise as seen looking at that face, and match
// the competition kit's cube model (cubejs) exactly — including the L and B
// edge cycles, which must rotate the same way as their corners.

// Base moves: [cp, co, ep, eo] for U, D, R, L, F, B (clockwise).
const BASE_MOVES = [
  { // U
    cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // D
    cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // R
    cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2],
    ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // L
    cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0],
    ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // F
    cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0],
    ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  },
  { // B
    cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1],
    ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
  },
];

// Compose two moves: apply `a`, then `b`.
function composeMove(a, b) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

// All 18 moves: face turn, double turn, inverse turn.
const MOVES = [];
for (let f = 0; f < 6; f++) {
  const base = BASE_MOVES[f];
  const dbl = composeMove(base, base);
  MOVES.push(base, dbl, composeMove(dbl, base));
}

// ---------------------------------------------------------------- cube state

export function solvedCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

export function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// Apply one move (index 0..17, or a move name) to a cube, returning a new cube.
export function applyMove(c, m) {
  const mv = MOVES[typeof m === 'string' ? MOVE_INDEX[m] : m];
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = c.cp[mv.cp[i]];
    co[i] = (c.co[mv.cp[i]] + mv.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = c.ep[mv.ep[i]];
    eo[i] = (c.eo[mv.ep[i]] + mv.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

// Apply a list of moves (indices or names) to a cube, returning a new cube.
export function applyMoves(c, moves) {
  let r = c;
  for (const m of moves) r = applyMove(r, m);
  return r;
}

// Parse a Singmaster scramble string ("R U R' U2 F") into a cube.
// Empty string -> solved cube. Throws on an unknown token.
export function parseScramble(scramble) {
  let c = solvedCube();
  if (!scramble || !scramble.trim()) return c;
  for (const tok of scramble.trim().split(/\s+/)) {
    const m = MOVE_INDEX[tok];
    if (m === undefined) throw new Error(`invalid move token: ${tok}`);
    c = applyMove(c, m);
  }
  return c;
}

// ---------------------------------------------------------------- combinatorics

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function binom(n, k) {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// Lehmer-code index of a permutation of 0..n-1.
function permToIndex(arr) {
  let idx = 0;
  const n = arr.length;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (arr[j] < arr[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}

// Inverse of permToIndex: writes the permutation of 0..n-1 into `out`.
function indexToPerm(idx, n, out) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    idx %= f;
    out[i] = avail.splice(q, 1)[0];
  }
}

// ---------------------------------------------------------------- coordinates
//
// twist: corner orientation, 0..2186  (co[0..6] in base 3; co[7] implied)
// flip:  edge orientation,   0..2047  (eo[0..10] in base 2; eo[11] implied)
// slice: UD-slice edges,     0..11879 (combination rank of their 4 positions
//          among 12, * 24 + Lehmer index of their order)
//   Solved slice index is 494*24 = 11856; the phase-1 goal set is
//   11856..11879 (slice edges inside the slice, any order).
// cp: corner permutation,    0..40319 (phase 2)
// ep: U/D edge permutation,  0..40319 (phase 2)
// sp: slice edge permutation, 0..23   (phase 2)

const N_TWIST = 2187;
const N_FLIP = 2048;
const N_SLICE = 11880;
const N_CP = 40320;
const N_EP = 40320;
const N_SP = 24;
const SLICE_SOLVED_BASE = 494 * 24; // 11856

function twistIndex(c) {
  let t = 0;
  let p = 1;
  for (let i = 0; i < 7; i++) {
    t += c.co[i] * p;
    p *= 3;
  }
  return t;
}

function flipIndex(c) {
  let f = 0;
  let p = 1;
  for (let i = 0; i < 11; i++) {
    f += c.eo[i] * p;
    p *= 2;
  }
  return f;
}

function sliceIndex(c) {
  const pos = [];
  const vals = [];
  for (let i = 0; i < 12; i++) {
    if (c.ep[i] >= 8) {
      pos.push(i);
      vals.push(c.ep[i] - 8);
    }
  }
  let comb = 0;
  for (let j = 0; j < 4; j++) comb += binom(pos[j], j + 1);
  return comb * 24 + permToIndex(vals);
}

function twistToCube(t) {
  const co = new Array(8).fill(0);
  let s = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = t % 3;
    s += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (s % 3)) % 3;
  const c = solvedCube();
  c.co = co;
  return c;
}

function flipToCube(f) {
  const eo = new Array(12).fill(0);
  let s = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = f % 2;
    s += eo[i];
    f = (f / 2) | 0;
  }
  eo[11] = s % 2;
  const c = solvedCube();
  c.eo = eo;
  return c;
}

function sliceToCube(s) {
  const comb = (s / 24) | 0;
  const permIdx = s % 24;
  // Decode the combination (positions of the 4 slice edges, ascending).
  let rem = comb;
  const pos = new Array(4);
  for (let j = 3; j >= 0; j--) {
    let p = j;
    while (binom(p + 1, j + 1) <= rem) p++;
    pos[j] = p;
    rem -= binom(p, j + 1);
  }
  const perm = new Array(4);
  indexToPerm(permIdx, 4, perm);
  // Representative: slice edges at their positions in `perm` order,
  // the other 8 edges in increasing order elsewhere.
  const ep = new Array(12);
  let next = 0;
  const sliceSet = new Set(pos);
  for (let i = 0; i < 12; i++) {
    if (sliceSet.has(i)) {
      ep[i] = 8 + perm[pos.indexOf(i)];
    } else {
      ep[i] = next++;
    }
  }
  const c = solvedCube();
  c.ep = ep;
  return c;
}

function cpToCube(cpIdx) {
  const cp = new Array(8);
  indexToPerm(cpIdx, 8, cp);
  const c = solvedCube();
  c.cp = cp;
  return c;
}

function epToCube(epIdx) {
  const perm = new Array(8);
  indexToPerm(epIdx, 8, perm);
  const ep = new Array(12);
  for (let i = 0; i < 8; i++) ep[i] = perm[i];
  for (let i = 8; i < 12; i++) ep[i] = i;
  const c = solvedCube();
  c.ep = ep;
  return c;
}

function spToCube(spIdx) {
  const perm = new Array(4);
  indexToPerm(spIdx, 4, perm);
  const ep = new Array(12);
  for (let i = 0; i < 8; i++) ep[i] = i;
  for (let i = 8; i < 12; i++) ep[i] = 8 + perm[i - 8];
  const c = solvedCube();
  c.ep = ep;
  return c;
}

// ---------------------------------------------------------------- table generation

let tables = null;

// BFS pruning table over one coordinate. `seeds` are the goal states
// (depth 0); every other entry is the distance to the nearest goal state.
function bfsPrune(moveTable, n, numMoves, seeds) {
  const dist = new Int8Array(n).fill(-1);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (const s of seeds) {
    dist[s] = 0;
    queue[tail++] = s;
  }
  while (head < tail) {
    const x = queue[head++];
    const d = dist[x];
    for (let m = 0; m < numMoves; m++) {
      const y = moveTable[m * n + x];
      if (dist[y] === -1) {
        dist[y] = d + 1;
        queue[tail++] = y;
      }
    }
  }
  return dist;
}

// BFS pruning table over a pair of coordinates (a in [0,nA), b in [0,nB)),
// state index a*nB + b, goal state (0,0).
function bfsPrunePair(tableA, tableB, nA, nB, numMoves) {
  const N = nA * nB;
  const dist = new Int8Array(N).fill(-1);
  const queue = new Int32Array(N);
  let head = 0;
  let tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const x = queue[head++];
    const d = dist[x];
    const a = (x / nB) | 0;
    const b = x % nB;
    for (let m = 0; m < numMoves; m++) {
      const y = tableA[m * nA + a] * nB + tableB[m * nB + b];
      if (dist[y] === -1) {
        dist[y] = d + 1;
        queue[tail++] = y;
      }
    }
  }
  return dist;
}

// Generate all move tables and pruning tables. Runs once, lazily.
export function initTables() {
  if (tables) return;
  const T = {};

  // Phase-1 coordinate move tables (18 moves).
  T.twistMove = new Uint16Array(18 * N_TWIST);
  T.flipMove = new Uint16Array(18 * N_FLIP);
  T.sliceMove = new Uint16Array(18 * N_SLICE);
  for (let m = 0; m < 18; m++) {
    for (let t = 0; t < N_TWIST; t++) {
      T.twistMove[m * N_TWIST + t] = twistIndex(applyMove(twistToCube(t), m));
    }
    for (let f = 0; f < N_FLIP; f++) {
      T.flipMove[m * N_FLIP + f] = flipIndex(applyMove(flipToCube(f), m));
    }
    for (let s = 0; s < N_SLICE; s++) {
      T.sliceMove[m * N_SLICE + s] = sliceIndex(applyMove(sliceToCube(s), m));
    }
  }

  // Phase-1 pruning tables (BFS from the goal set). The separate twist /
  // flip tables are not needed: the combined table below subsumes them.
  const sliceSeeds = [];
  for (let p = 0; p < 24; p++) sliceSeeds.push(SLICE_SOLVED_BASE + p);
  T.sliceP = bfsPrune(T.sliceMove, N_SLICE, 18, sliceSeeds);
  // Combined twist+flip pruning table: the exact distance to the goal in
  // the (twist, flip) coordinate space. Always >= max(twistP, flipP) and
  // typically 1-2 higher, which prunes the phase-1 search tree by an
  // order of magnitude or more. State index = twist*2048 + flip.
  T.twistFlipP = bfsPrunePair(T.twistMove, T.flipMove, N_TWIST, N_FLIP, 18);

  // Phase-2 coordinate move tables (10 G1 moves).
  T.cpMove = new Uint16Array(10 * N_CP);
  T.epMove = new Uint16Array(10 * N_EP);
  T.spMove = new Uint8Array(10 * N_SP);
  for (let mi = 0; mi < 10; mi++) {
    const m = G1_MOVES[mi];
    for (let cp = 0; cp < N_CP; cp++) {
      T.cpMove[mi * N_CP + cp] = permToIndex(applyMove(cpToCube(cp), m).cp);
    }
    for (let ep = 0; ep < N_EP; ep++) {
      const c2 = applyMove(epToCube(ep), m);
      T.epMove[mi * N_EP + ep] = permToIndex(c2.ep.slice(0, 8));
    }
    for (let sp = 0; sp < N_SP; sp++) {
      const c2 = applyMove(spToCube(sp), m);
      T.spMove[mi * N_SP + sp] = permToIndex([
        c2.ep[8] - 8,
        c2.ep[9] - 8,
        c2.ep[10] - 8,
        c2.ep[11] - 8,
      ]);
    }
  }

  // Phase-2 pruning tables (BFS from solved).
  T.cpP = bfsPrune(T.cpMove, N_CP, 10, [0]);
  T.epP = bfsPrune(T.epMove, N_EP, 10, [0]);
  // Combined tables give much tighter phase-2 bounds.
  T.cpSpP = bfsPrunePair(T.cpMove, T.spMove, N_CP, N_SP, 10);
  T.epSpP = bfsPrunePair(T.epMove, T.spMove, N_EP, N_SP, 10);

  tables = T;
}

// ---------------------------------------------------------------- search

// Tunables (deterministic: fixed counts, no wall clock). Exported so tests
// and tuning harnesses can raise/lower them; defaults are the shipped ones.
export const config = {
  maxDepth1: 12, // proven phase-1 maximum
  maxDepth2: 18, // proven phase-2 maximum
  maxSolutions1: 20, // phase-1 solutions collected at minimal depth
  // If > 0, also collect up to `maxSolutions1Extra` phase-1 solutions at
  // minimal depth + 1. Deeper phase 1 sometimes yields a much shorter
  // phase 2, so this usually shortens the total by a few tenths of a move.
  extraDepth1: 1,
  maxSolutions1Extra: 10,
  nodeLimit1: 8_000_000, // per phase-1 depth level
  nodeLimit2: 3_000_000, // per phase-2 attempt
};

// Stats of the most recent solve() call (for reporting / tuning).
export const lastSolveStats = {
  phase1Depth: -1,
  phase1Solutions: 0,
  phase1Nodes: 0,
  phase2Attempts: 0,
  phase2Nodes: 0,
  totalLength: -1,
  // null on success; 'phase1' if phase 1 found no solution within its
  // node budget, 'phase2' if every phase-1 solution failed phase 2.
  failReason: null,
};

// Collect up to `cap` phase-1 solutions at exactly `depth` moves.
// Returns { solutions, nodes, aborted }.
function collectPhase1AtDepth(tw0, fl0, sl0, depth, cap) {
  const { twistMove, flipMove, sliceMove, twistFlipP, sliceP } = tables;
  let nodes = 0;
  let aborted = false;
  const sols = [];
  const path = new Int8Array(depth);
  const dfs = (tw, fl, sl, d, prevFace) => {
    if (aborted || sols.length >= cap) return;
    nodes++;
    if (nodes > config.nodeLimit1) {
      aborted = true;
      return;
    }
    if (d === 0) {
      if (tw === 0 && fl === 0 && sl >= SLICE_SOLVED_BASE) {
        sols.push(Array.from(path));
      }
      return;
    }
    if (Math.max(twistFlipP[tw * N_FLIP + fl], sliceP[sl]) > d) return;
    const at = depth - d;
    for (let m = 0; m < 18; m++) {
      if (FACE_OF[m] === prevFace) continue;
      path[at] = m;
      dfs(
        twistMove[m * N_TWIST + tw],
        flipMove[m * N_FLIP + fl],
        sliceMove[m * N_SLICE + sl],
        d - 1,
        FACE_OF[m],
      );
      if (aborted || sols.length >= cap) return;
    }
  };
  dfs(tw0, fl0, sl0, depth, -1);
  return { solutions: sols, nodes, aborted };
}

// Phase 1: IDA* to the G1 subgroup. Returns { depth, solutions, nodes }
// with up to maxSolutions1 solutions (arrays of move indices) at the
// minimal depth (plus, if configured, extra solutions at minimal depth
// + 1), or null if the node budget ran out with no solution.
function phase1Search(tw0, fl0, sl0) {
  const { twistFlipP, sliceP } = tables;
  const lb = Math.max(twistFlipP[tw0 * N_FLIP + fl0], sliceP[sl0]);
  for (let depth = lb; depth <= config.maxDepth1; depth++) {
    const r = collectPhase1AtDepth(tw0, fl0, sl0, depth, config.maxSolutions1);
    if (r.solutions.length > 0) {
      let nodes = r.nodes;
      const sols = r.solutions;
      if (config.extraDepth1 > 0 && depth + 1 <= config.maxDepth1) {
        const r2 = collectPhase1AtDepth(tw0, fl0, sl0, depth + 1, config.maxSolutions1Extra);
        nodes += r2.nodes;
        sols.push(...r2.solutions);
      }
      return { depth, solutions: sols, nodes };
    }
    if (r.aborted) return null;
  }
  return null;
}

// Phase 2: IDA* inside G1. Returns the shortest completion (array of move
// names) for the given in-G1 cube, or null if the node budget ran out.
function phase2Search(cube) {
  const { cpMove, epMove, spMove, cpP, epP, cpSpP, epSpP } = tables;
  const cp0 = permToIndex(cube.cp);
  const ep0 = permToIndex(cube.ep.slice(0, 8));
  const sp0 = permToIndex([
    cube.ep[8] - 8,
    cube.ep[9] - 8,
    cube.ep[10] - 8,
    cube.ep[11] - 8,
  ]);
  const lb = Math.max(cpP[cp0], epP[ep0], cpSpP[cp0 * N_SP + sp0], epSpP[ep0 * N_SP + sp0]);
  let totalNodes = 0;
  for (let depth = lb; depth <= config.maxDepth2; depth++) {
    let nodes = 0;
    let aborted = false;
    let found = null;
    const path = new Int8Array(depth);
    const dfs = (cp, ep, sp, d, prevFace) => {
      if (aborted || found) return;
      nodes++;
      if (nodes > config.nodeLimit2) {
        aborted = true;
        return;
      }
      if (d === 0) {
        if (cp === 0 && ep === 0 && sp === 0) found = Array.from(path);
        return;
      }
      if (Math.max(cpP[cp], epP[ep], cpSpP[cp * N_SP + sp], epSpP[ep * N_SP + sp]) > d) return;
      const at = depth - d;
      for (let mi = 0; mi < 10; mi++) {
        const m = G1_MOVES[mi];
        if (FACE_OF[m] === prevFace) continue;
        path[at] = mi;
        dfs(
          cpMove[mi * N_CP + cp],
          epMove[mi * N_EP + ep],
          spMove[mi * N_SP + sp],
          d - 1,
          FACE_OF[m],
        );
        if (aborted || found) return;
      }
    };
    dfs(cp0, ep0, sp0, depth, -1);
    totalNodes += nodes;
    if (found) {
      lastSolveStats.phase2Nodes += totalNodes;
      return found.map((mi) => MOVE_NAMES[G1_MOVES[mi]]);
    }
    if (aborted) {
      lastSolveStats.phase2Nodes += totalNodes;
      return null;
    }
  }
  lastSolveStats.phase2Nodes += totalNodes;
  return null;
}

// ---------------------------------------------------------------- public API

// Solve a scramble (Singmaster string, e.g. "R U R' U2 F").
// Returns an array of move names, or null if no solution was found within
// the deterministic search budgets (should not happen for a valid cube).
export function solve(scramble) {
  initTables();
  const cube = typeof scramble === 'string' ? parseScramble(scramble) : scramble;
  lastSolveStats.phase1Depth = -1;
  lastSolveStats.phase1Solutions = 0;
  lastSolveStats.phase1Nodes = 0;
  lastSolveStats.phase2Attempts = 0;
  lastSolveStats.phase2Nodes = 0;
  lastSolveStats.totalLength = -1;
  lastSolveStats.failReason = null;
  if (isSolved(cube)) {
    lastSolveStats.totalLength = 0;
    return [];
  }
  const p1 = phase1Search(twistIndex(cube), flipIndex(cube), sliceIndex(cube));
  if (!p1) {
    lastSolveStats.failReason = 'phase1';
    return null;
  }
  lastSolveStats.phase1Depth = p1.depth;
  lastSolveStats.phase1Solutions = p1.solutions.length;
  lastSolveStats.phase1Nodes = p1.nodes;
  let best = null;
  for (const sol1 of p1.solutions) {
    const cube2 = applyMoves(cube, sol1);
    lastSolveStats.phase2Attempts++;
    const sol2 = phase2Search(cube2);
    if (!sol2) continue;
    const total = sol1.length + sol2.length;
    if (!best || total < best.length) {
      best = [...sol1.map((m) => MOVE_NAMES[m]), ...sol2];
    }
  }
  if (best) lastSolveStats.totalLength = best.length;
  else lastSolveStats.failReason = 'phase2';
  return best;
}

// ---------------------------------------------------------------- seeded random scrambles (tests only)

// Deterministic PRNG (mulberry32). Used only by randomScramble.
function mulberry32(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Random scramble of `length` moves from a fixed seed. Never picks two
// moves on the same face in a row.
export function randomScramble(seed, length = 18) {
  const rnd = mulberry32(seed);
  const moves = [];
  let prevFace = -1;
  while (moves.length < length) {
    const f = (rnd() * 6) | 0;
    if (f === prevFace) continue;
    const v = (rnd() * 3) | 0;
    moves.push(MOVE_NAMES[f * 3 + v]);
    prevFace = f;
  }
  return moves.join(' ');
}
