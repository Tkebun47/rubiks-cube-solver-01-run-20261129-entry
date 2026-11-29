// lib/test-solver.mjs
//
// Verification harness for lib/solver.mjs.
//  - Sanity-checks the move tables (4x same face turn = solved, etc.).
//  - Generates 30 seeded random scrambles (16-18 moves), solves all of
//    them, and verifies each solution by applying scramble + solution and
//    checking the cube is solved.
//  - Checks determinism: same input solved twice -> identical output.
//  - Reports: avg/min/max solution length (HTM), total time for the first
//    10 cubes, table-generation time, failure count (must be 0).
//
// Run:  node lib/test-solver.mjs

import {
  solve,
  parseScramble,
  applyMoves,
  applyMove,
  isSolved,
  solvedCube,
  randomScramble,
  initTables,
  lastSolveStats,
  MOVE_NAMES,
} from './solver.mjs';

let failures = 0;
function check(cond, label) {
  if (!cond) {
    failures++;
    console.log(`  FAIL: ${label}`);
  }
}

// --- 0. Move-table sanity checks -------------------------------------------
console.log('== move-table sanity ==');
for (let f = 0; f < 6; f++) {
  let c = solvedCube();
  for (let i = 0; i < 4; i++) c = applyMove(c, f * 3);
  check(isSolved(c), `${MOVE_NAMES[f * 3]} x4 = solved`);
  const c2 = applyMove(applyMove(solvedCube(), f * 3), f * 3 + 2);
  check(isSolved(c2), `${MOVE_NAMES[f * 3]} then ${MOVE_NAMES[f * 3 + 2]} = solved`);
}
check(isSolved(parseScramble('')), 'empty scramble = solved');
console.log(failures === 0 ? '  all sanity checks passed' : `  ${failures} sanity failure(s)`);

// --- 1. Table generation time ----------------------------------------------
const t0 = performance.now();
initTables();
const tableMs = performance.now() - t0;
console.log(`\n== table generation ==\n  ${tableMs.toFixed(0)} ms`);

// --- 2. Determinism ---------------------------------------------------------
const probe = "R U R' U2 F D L B2 U' R2 F' D2 L' U B R";
const detA = solve(probe);
const detB = solve(probe);
const deterministic = JSON.stringify(detA) === JSON.stringify(detB);
console.log(`\n== determinism ==\n  probe: ${probe}\n  sol A: ${detA.join(' ')}\n  sol B: ${detB.join(' ')}\n  identical: ${deterministic}`);
if (!deterministic) failures++;

// --- 3. Solve 30 seeded scrambles -------------------------------------------
const N = 30;
const lengths = [];
const p1Depths = [];
let timeFirst10 = 0;
let solveFailures = 0;
let totalPhase1Nodes = 0;
let totalPhase2Nodes = 0;
console.log(`\n== solving ${N} scrambles (seeded, 16-18 moves) ==`);
for (let i = 0; i < N; i++) {
  const len = 16 + (i % 3);
  const scr = randomScramble(20261129 + i, len);
  const s0 = performance.now();
  const sol = solve(scr);
  const dt = performance.now() - s0;
  if (i < 10) timeFirst10 += dt;
  if (!sol) {
    solveFailures++;
    console.log(`  #${i} FAIL (no solution): ${scr}`);
    continue;
  }
  // Verify: scramble, then solution, must be solved.
  const cube = applyMoves(parseScramble(scr), sol);
  if (!isSolved(cube)) {
    solveFailures++;
    console.log(`  #${i} FAIL (bad solution): ${scr} -> ${sol.join(' ')}`);
    continue;
  }
  lengths.push(sol.length);
  p1Depths.push(lastSolveStats.phase1Depth);
  totalPhase1Nodes += lastSolveStats.phase1Nodes;
  totalPhase2Nodes += lastSolveStats.phase2Nodes;
  console.log(
    `  #${i} len=${String(sol.length).padStart(2)} p1=${lastSolveStats.phase1Depth} ` +
      `p1sols=${lastSolveStats.phase1Solutions} p2att=${lastSolveStats.phase2Attempts} ` +
      `${dt.toFixed(0)}ms  ${scr}`,
  );
}

const avg = lengths.reduce((a, b) => a + b, 0) / Math.max(1, lengths.length);
const min = Math.min(...lengths);
const max = Math.max(...lengths);
const avgP1 = p1Depths.reduce((a, b) => a + b, 0) / Math.max(1, p1Depths.length);

console.log('\n== summary ==');
console.log(`  cubes solved:        ${lengths.length}/${N}`);
console.log(`  failures:            ${solveFailures}`);
console.log(`  solution length HTM: avg=${avg.toFixed(2)} min=${min} max=${max}`);
console.log(`  phase-1 depth:       avg=${avgP1.toFixed(2)}`);
console.log(`  table generation:    ${tableMs.toFixed(0)} ms`);
console.log(`  total time 10 cubes: ${timeFirst10.toFixed(0)} ms`);
console.log(`  avg phase-1 nodes:   ${(totalPhase1Nodes / Math.max(1, lengths.length)).toFixed(0)}`);
console.log(`  avg phase-2 nodes:   ${(totalPhase2Nodes / Math.max(1, lengths.length)).toFixed(0)}`);
console.log(`  determinism:         ${deterministic ? 'OK' : 'FAIL'}`);

if (solveFailures > 0 || !deterministic) {
  console.log('\nRESULT: FAIL');
  process.exit(1);
}
console.log('\nRESULT: PASS');
