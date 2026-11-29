// Two-phase Rubik's Cube solver (Kociemba-style), written from scratch.
// Node 22, standard library only, no network, no clock: every budget is a
// node count, so two runs on the same set write the same bytes.
// Solves 3x3x3 cubes given as 54-letter facelet strings (Kociemba order,
// faces U,R,F,D,L,B) with short move strings in the half-turn metric.
//
// How it works: a cube state is kept in cubie form (corner/edge permutation
// + orientation). Phase 1 drives the cube into the subgroup G1 (all edges
// and corners oriented, E-slice edges in the E-slice) with an IDA* search
// over the (twist, flip, slice) coordinates and BFS pruning tables.
// Phase 2 finishes inside G1 with the 10 moves U,D,U2,D2,R2,L2,F2,B2,
// guided by combined (corner-perm, slice-perm) and (edge-perm, slice-perm)
// pruning tables. Each cube is attacked from 3 whole-cube axes and from
// its inverse, and the shortest solution found within the node budget wins.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- geometry
// Faces U=0 R=1 F=2 D=3 L=4 B=5. A facelet string reads each face row by
// row as seen from outside, U up for the side faces, F at the bottom of
// U's picture and F at the top of D's. NORM/RIGHT/DOWN give, per face,
// the outward normal and the picture's right/down directions in space.
const FACES = 'URFDLB';
const NORM = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
const RIGHT = [[1, 0, 0], [0, 0, -1], [1, 0, 0], [1, 0, 0], [0, 0, 1], [-1, 0, 0]];
const DOWN = [[0, 0, 1], [0, -1, 0], [0, -1, 0], [0, 0, -1], [0, -1, 0], [0, -1, 0]];
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of each face

// Facelet index of the sticker on face f at 3D point p (p on f's plane).
function faceletIndex(f, p) {
  const dx = p[0] - NORM[f][0], dy = p[1] - NORM[f][1], dz = p[2] - NORM[f][2];
  const c = RIGHT[f][0] * dx + RIGHT[f][1] * dy + RIGHT[f][2] * dz + 1;
  const r = DOWN[f][0] * dx + DOWN[f][1] * dy + DOWN[f][2] * dz + 1;
  return f * 9 + r * 3 + c;
}
// 3D position of facelet index i.
const POS = new Array(54);
for (let f = 0; f < 6; f++) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
  const i = f * 9 + r * 3 + c;
  POS[i] = [NORM[f][0] + RIGHT[f][0] * (c - 1) + DOWN[f][0] * (r - 1),
            NORM[f][1] + RIGHT[f][1] * (c - 1) + DOWN[f][1] * (r - 1),
            NORM[f][2] + RIGHT[f][2] * (c - 1) + DOWN[f][2] * (r - 1)];
}

// Cubie home positions (Kociemba's order) and their colour names.
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const CORNER_PT = [[1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1], [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1]];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
const EDGE_PT = [[1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1], [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1]];
// Facelet indices of each cubie position, in the colour-name order above.
const CORNER_FACELET = CORNER_PT.map((pt, i) => CORNER_COLOR[i].split('').map((ch) => faceletIndex(FACES.indexOf(ch), pt)));
const EDGE_FACELET = EDGE_PT.map((pt, i) => EDGE_COLOR[i].split('').map((ch) => faceletIndex(FACES.indexOf(ch), pt)));

// ------------------------------------------------------------ cubie states
// A state is {cp, co, ep, eo}: corner/edge permutation and orientation.
// co[i] is the rotation offset of the corner at position i: the cubie's
// colour listed at (n + co[i]) % 3 sits on CORNER_FACELET[i][n].
function solvedState() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
           ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function cloneState(s) {
  return { cp: s.cp.slice(), co: s.co.slice(), ep: s.ep.slice(), eo: s.eo.slice() };
}
// Apply cubie move m to state s in place (m is itself a state: the move's
// permutation). new[to] = old[m.cp[to]], orientation adds m's delta.
function applyMove(s, m) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let to = 0; to < 8; to++) { const from = m.cp[to]; cp[to] = s.cp[from]; co[to] = (s.co[from] + m.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { const from = m.ep[to]; ep[to] = s.ep[from]; eo[to] = (s.eo[from] + m.eo[to]) % 2; }
  s.cp = cp; s.co = co; s.ep = ep; s.eo = eo;
  return s;
}
function composeMove(a, b) { // the move "a then b", as one cubie move
  const s = cloneState(a);
  applyMove(s, b);
  return s;
}
function toFacelets(s) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + s.co[i]) % 3]] = CORNER_COLOR[s.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + s.eo[i]) % 2]] = EDGE_COLOR[s.ep[i]][n];
  return out.join('');
}
function fromFacelets(str) {
  if (typeof str !== 'string' || !/^[URFDLB]{54}$/.test(str)) return null;
  for (let i = 0; i < 6; i++) if (str[9 * i + 4] !== FACES[i]) return null;
  const s = solvedState();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && str[CORNER_FACELET[i][ori]] !== 'U' && str[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const c1 = str[CORNER_FACELET[i][(ori + 1) % 3]];
    const c2 = str[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === str[CORNER_FACELET[i][ori]] && cc[1] === c1 && cc[2] === c2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    s.cp[i] = j; s.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = str[EDGE_FACELET[i][0]], b = str[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    s.ep[i] = j; s.eo[i] = o;
  }
  if (toFacelets(s) !== str) return null;
  return s;
}
function isSolved(s) {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}
function inverseState(s) {
  const t = solvedState();
  for (let i = 0; i < 8; i++) { t.cp[s.cp[i]] = i; t.co[s.cp[i]] = (3 - s.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { t.ep[s.ep[i]] = i; t.eo[s.ep[i]] = s.eo[i]; }
  return t;
}

// ------------------------------------------------------- basic moves (derived)
// Quarter-turn rotations about the coordinate axes (+90 deg, right-hand rule).
function rotX(v, k) { let [x, y, z] = v; k = ((k % 4) + 4) % 4; for (let i = 0; i < k; i++) { const t = y; y = -z; z = t; } return [x, y, z]; }
function rotY(v, k) { let [x, y, z] = v; k = ((k % 4) + 4) % 4; for (let i = 0; i < k; i++) { const t = x; x = z; z = -t; } return [x, y, z]; }
function rotZ(v, k) { let [x, y, z] = v; k = ((k % 4) + 4) % 4; for (let i = 0; i < k; i++) { const t = x; x = -y; y = t; } return [x, y, z]; }
// Rotation of one clockwise quarter turn of face f, seen from outside the
// face: a -90 deg rotation about the face's outward normal.
function faceTurnRot(f, p) {
  const n = NORM[f];
  if (n[0] === 1) return rotX(p, -1);
  if (n[0] === -1) return rotX(p, 1);
  if (n[1] === 1) return rotY(p, -1);
  if (n[1] === -1) return rotY(p, 1);
  if (n[2] === 1) return rotZ(p, -1);
  return rotZ(p, 1);
}
// The six basic face turns as cubie moves, derived from the geometry: turn
// the solved cube's stickers and read the cubie state back.
function basicMove(f) {
  const perm = new Array(54);
  for (let q = 0; q < 54; q++) {
    const p = POS[q];
    const inLayer = NORM[f][0] * p[0] + NORM[f][1] * p[1] + NORM[f][2] * p[2] === 1;
    if (!inLayer) { perm[q] = q; continue; }
    const np = faceTurnRot(f, p);
    // The sticker's face rotates with it: its face normal maps by the turn.
    const qf = (q / 9) | 0;
    const nn = faceTurnRot(f, NORM[qf]);
    const nf = NORM.findIndex((v) => v[0] === nn[0] && v[1] === nn[1] && v[2] === nn[2]);
    perm[q] = faceletIndex(nf, np);
  }
  const s = solvedState();
  const letters = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB'.split('');
  const moved = new Array(54);
  for (let q = 0; q < 54; q++) moved[perm[q]] = letters[q];
  const st = fromFacelets(moved.join(''));
  if (st === null) throw new Error('basic move derivation failed for face ' + FACES[f]);
  return st;
}
const BASIC = [0, 1, 2, 3, 4, 5].map(basicMove);
// The 18 moves: move m = face*3 + power, power 0 quarter, 1 half, 2 counter.
const MOVES = [];
for (let f = 0; f < 6; f++) {
  MOVES.push(BASIC[f]);
  MOVES.push(composeMove(BASIC[f], BASIC[f]));
  MOVES.push(composeMove(MOVES[f * 3 + 1], BASIC[f]));
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
const moveFace = (m) => (m / 3) | 0;
// Phase-2 moves: U,U2,U',D,D2,D',R2,F2,L2,B2.
const P2MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

// ------------------------------------------------------------- coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function binom(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}
function permToIndex(p) {
  let idx = 0;
  for (let i = 0; i < p.length - 1; i++) {
    let c = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) c++;
    idx = idx * (p.length - i) + c;
  }
  return idx;
}
function indexToPerm(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const c = (idx / f) | 0;
    idx %= f;
    p[i] = avail.splice(c, 1)[0];
  }
  return p;
}
// Twist: co[0..6] as a base-3 number (co[7] is forced by the sum).
function twistOf(s) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + s.co[i]; return t; }
function twistToCo(t) {
  const co = new Array(8);
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; t = (t / 3) | 0; sum += co[i]; }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
// Flip: eo[0..10] as a base-2 number (eo[11] is forced by parity).
function flipOf(s) { let t = 0; for (let i = 0; i < 11; i++) t = t * 2 + s.eo[i]; return t; }
function flipToEo(t) {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = t % 2; t = (t / 2) | 0; sum += eo[i]; }
  eo[11] = sum % 2;
  return eo;
}
// Slice: the positions of the 4 E-slice edges (FR,FL,BL,BR = ids 8..11)
// among the 12 edge slots, as one combination index 0..494. Positions are
// counted from the far end so the solved cube (edges at slots 8..11)
// has index 0: with the positions sorted p0<p1<p2<p3, the index is the
// colex rank of q_k = 11 - p_{3-k}. (The order of the four edges inside
// the slice is not part of phase 1; it is the phase-2 sp coordinate.)
function sliceOf(s) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (s.ep[i] >= 8) pos.push(i);
  let comb = 0;
  for (let k = 0; k < 4; k++) comb += binom(11 - pos[3 - k], k + 1);
  return comb;
}
function sliceToEp(sl) {
  const q = new Array(4);
  let comb = sl;
  for (let k = 3; k >= 0; k--) {
    let n = k;
    while (binom(n + 1, k + 1) <= comb) n++;
    q[k] = n;
    comb -= binom(n, k + 1);
  }
  const pos = new Array(4);
  for (let k = 0; k < 4; k++) pos[3 - k] = 11 - q[k];
  const ep = new Array(12);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7];
  let ri = 0;
  for (let i = 0; i < 12; i++) {
    if (pos.includes(i)) ep[i] = 8 + pos.indexOf(i);
    else ep[i] = rest[ri++];
  }
  return ep;
}
// Corner permutation (Lehmer code) and U/D-layer edge permutation.
function cpOf(s) { return permToIndex(s.cp); }
function epUDOf(s) { return permToIndex(s.ep.slice(0, 8)); }
// Permutation of the 4 E-slice edges in slots 8..11.
function spOf(s) { return permToIndex(s.ep.slice(8, 12).map((e) => e - 8)); }

// ------------------------------------------------------------ move tables
// Coordinate transitions under each move, built by decoding a coordinate,
// applying the cubie move, and re-encoding.
function buildCoordMove(size, decode, encode, moves) {
  const tab = new Uint16Array(size * moves.length);
  const s = solvedState();
  const t = solvedState();
  for (let c = 0; c < size; c++) {
    decode(c, s);
    for (let k = 0; k < moves.length; k++) {
      applyMoveInto(t, s, MOVES[moves[k]]);
      tab[c * moves.length + k] = encode(t);
    }
  }
  return tab;
}
// Apply cubie move m to src, writing the result into dst's arrays in place.
function applyMoveInto(dst, src, m) {
  for (let to = 0; to < 8; to++) { const from = m.cp[to]; dst.cp[to] = src.cp[from]; dst.co[to] = (src.co[from] + m.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { const from = m.ep[to]; dst.ep[to] = src.ep[from]; dst.eo[to] = (src.eo[from] + m.eo[to]) % 2; }
}
const ALL18 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
let twistM, flipM, sliceM, cpM, epM, spM;
function buildMoveTables() {
  twistM = buildCoordMove(2187, (c, s) => { s.co = twistToCo(c); }, twistOf, ALL18);
  flipM = buildCoordMove(2048, (c, s) => { s.eo = flipToEo(c); }, flipOf, ALL18);
  sliceM = buildCoordMove(495, (c, s) => { s.ep = sliceToEp(c); }, sliceOf, ALL18);
  cpM = buildCoordMove(40320, (c, s) => { s.cp = indexToPerm(c, 8); }, cpOf, P2MOVES);
  epM = buildCoordMove(40320, (c, s) => {
    const p = indexToPerm(c, 8);
    s.ep = p.concat([8, 9, 10, 11]);
  }, epUDOf, P2MOVES);
  spM = buildCoordMove(24, (c, s) => {
    const p = indexToPerm(c, 4);
    s.ep = [0, 1, 2, 3, 4, 5, 6, 7].concat(p.map((e) => e + 8));
  }, spOf, P2MOVES);
}

// ---------------------------------------------------------- pruning tables
// BFS distances from solved for each coordinate. A table entry is the
// fewest moves that reach the coordinate (255 = unvisited during build).
function bfs(size, moves, tab) {
  const dist = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const c = queue[head++];
    const d = dist[c] + 1;
    for (let k = 0; k < moves; k++) {
      const n = tab[c * moves + k];
      if (dist[n] === 255) { dist[n] = d; queue[tail++] = n; }
    }
  }
  return dist;
}
function bfsPair(sizeA, sizeB, tabA, tabB, moves) {
  // Combined table over (a, b): index a*sizeB + b.
  const size = sizeA * sizeB;
  const dist = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const c = queue[head++];
    const a = (c / sizeB) | 0, b = c % sizeB;
    const d = dist[c] + 1;
    for (let k = 0; k < moves; k++) {
      const n = tabA[a * moves + k] * sizeB + tabB[b * moves + k];
      if (dist[n] === 255) { dist[n] = d; queue[tail++] = n; }
    }
  }
  return dist;
}
let twistP, flipP, sliceP, cpP, epP, spP, cpSpP, epSpP, flipSliceP, twistSliceP;
function buildPruningTables() {
  twistP = bfs(2187, 18, twistM);
  flipP = bfs(2048, 18, flipM);
  sliceP = bfs(495, 18, sliceM);
  cpP = bfs(40320, 10, cpM);
  epP = bfs(40320, 10, epM);
  spP = bfs(24, 10, spM);
  cpSpP = bfsPair(40320, 24, cpM, spM, 10);
  epSpP = bfsPair(40320, 24, epM, spM, 10);
  flipSliceP = bfsPair(2048, 495, flipM, sliceM, 18);
  twistSliceP = bfsPair(2187, 495, twistM, sliceM, 18);
}
function initTables() {
  buildMoveTables();
  buildPruningTables();
}

// ------------------------------------------------------------------ search
// Node budgets (deterministic: no clock is ever read).
const CUBE_BUDGET = 12000000;  // nodes per cube across all attempts
const ATTEMPT_CAP = 2000000;   // nodes per attempt (axis x inverse)
const P1_MAXD = 10;            // phase-1 depth cap for endpoint collection
const P1_DEEP = 11;            // deeper phase-1 cap when nothing good was found
const P2_PER_ENDPOINT = 400000; // nodes per phase-2 level on one endpoint
const MAX_ENDPOINTS = 120;     // endpoints phase 2 is tried on, best first

let nodes = 0;        // nodes spent in the current search call
let nodeLimit = 0;    // cap for the current search call
let aborted = false;  // set when nodeLimit is hit

// Phase-1 heuristic: max of the combined (flip,slice) / (twist,slice)
// pruning tables (a lower bound on the moves still needed to reach G1).
function h1(tw, fl, sl) {
  const a = flipSliceP[fl * 495 + sl];
  const b = twistSliceP[tw * 495 + sl];
  return a > b ? a : b;
}
// Phase-2 heuristic: max of the combined (corner,slice) / (edge,slice)
// pruning tables (a lower bound on the G1 moves still needed to solve).
function h2(cp, ep, sp) {
  const a = cpSpP[cp * 24 + sp];
  const b = epSpP[ep * 24 + sp];
  return a > b ? a : b;
}

// Collect G1 endpoints: DFS over phase-1 moves to depth maxD1, recording
// every state that reaches G1, with its phase-1 path and phase-2 coords.
// Endpoints are deduplicated by their phase-2 coordinates (keeping the
// shortest phase-1 path to each).
function collectEndpoints(init, maxD1, budget) {
  const endpoints = [];
  const seen = new Set();
  const path = new Array(12);
  nodes = 0;
  nodeLimit = budget;
  aborted = false;
  const tw0 = twistOf(init), fl0 = flipOf(init), sl0 = sliceOf(init);
  function dfs(tw, fl, sl, depth, lastFace, prevFace) {
    nodes++;
    if (nodes > nodeLimit) { aborted = true; return; }
    const h = h1(tw, fl, sl);
    if (h === 0) {
      // Reached G1: reconstruct the endpoint's phase-2 coordinates.
      const st = cloneState(init);
      for (let i = 0; i < depth; i++) applyMove(st, MOVES[path[i]]);
      const cp = cpOf(st), ep = epUDOf(st), sp = spOf(st);
      const key = (cp * 24 + sp) * 40320 + ep;
      if (!seen.has(key)) {
        seen.add(key);
        endpoints.push({ d1: depth, cp, ep, sp, h2: h2(cp, ep, sp), moves: path.slice(0, depth) });
      }
      return;
    }
    if (depth >= maxD1) return;
    if (h > maxD1 - depth) return;
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      if (f === lastFace) continue;
      if (prevFace >= 0 && f === prevFace && lastFace === OPP[f]) continue;
      path[depth] = m;
      dfs(twistM[tw * 18 + m], flipM[fl * 18 + m], sliceM[sl * 18 + m], depth + 1, f, lastFace);
      if (aborted) return;
    }
  }
  dfs(tw0, fl0, sl0, 0, -1, -1);
  return { endpoints, used: nodes };
}

// Phase-2 DFS from one G1 endpoint: find a solve within `limit` moves.
// Returns the move list (or null), nodes used, and whether the node cap
// cut the search short (aborted) as opposed to exhausting the tree.
function searchPhase2(ep, limit, budget) {
  const path = new Array(24);
  let found = null;
  nodes = 0;
  nodeLimit = budget;
  aborted = false;
  function dfs(cp, e, sp, depth, lastFace, prevFace) {
    nodes++;
    if (nodes > nodeLimit) { aborted = true; return false; }
    const h = h2(cp, e, sp);
    if (h === 0) { found = path.slice(0, depth); return true; }
    if (depth >= limit) return false;
    if (h > limit - depth) return false;
    for (let k = 0; k < 10; k++) {
      const m = P2MOVES[k];
      const f = (m / 3) | 0;
      if (f === lastFace) continue;
      if (prevFace >= 0 && f === prevFace && lastFace === OPP[f]) continue;
      path[depth] = m;
      if (dfs(cpM[cp * 10 + k], epM[e * 10 + k], spM[sp * 10 + k], depth + 1, f, lastFace)) return true;
      if (aborted) return false;
    }
    return false;
  }
  dfs(ep.cp, ep.ep, ep.sp, 0, -1, -1);
  return { moves: found, used: nodes, aborted };
}

// One attempt: pooled phase-1 endpoints, phase 2 on the best ones first,
// with iterative deepening on the phase-2 limit so each endpoint yields
// its shortest phase-2 solve (not just the first one found under a loose
// cap). Returns the shortest move list found within `budget` nodes, or
// null, plus the nodes spent.
function searchAttempt(init, budget) {
  let best = null;
  let bestLen = Infinity;
  let spent = 0;
  for (const maxD1 of [P1_MAXD, P1_DEEP]) {
    if (spent >= budget || (best && bestLen <= 14)) break;
    // Deeper phase-1 collection only pays when the current best is still
    // far from par; a good solution already found is improved cheaper by
    // the other orientations.
    if (maxD1 > P1_MAXD && best && bestLen <= 16) break;
    const p1Budget = Math.min(budget - spent, 2000000);
    const { endpoints, used } = collectEndpoints(init, maxD1, p1Budget);
    spent += used;
    endpoints.sort((a, b) => (a.d1 + a.h2) - (b.d1 + b.h2) || a.d1 - b.d1);
    let tried = 0;
    for (const ep of endpoints) {
      if (tried >= MAX_ENDPOINTS || spent >= budget || (best && bestLen <= 14)) break;
      const target = best ? bestLen - 1 - ep.d1 : Math.min(ep.h2 + 6, 16);
      if (target < ep.h2) continue;
      // Iterative deepening: the first limit that yields a solution gives
      // this endpoint's shortest phase-2 solve.
      for (let L = ep.h2; L <= target; L++) {
        if (spent >= budget) break;
        const cap = Math.min(P2_PER_ENDPOINT, budget - spent);
        if (cap <= 0) break;
        const r = searchPhase2(ep, L, cap);
        spent += r.used;
        if (r.moves) {
          const total = ep.moves.concat(r.moves);
          if (total.length < bestLen) { best = total; bestLen = total.length; }
          break;
        }
        if (r.aborted) break; // capped: cannot conclude, try next endpoint
      }
      tried++;
    }
    if (best && bestLen <= 16) break;
  }
  return { moves: best, used: spent };
}

// ------------------------------------------------------- rotations + inverse
// A whole-cube rotation, as a function on 3D vectors. Rotating the cube
// and renaming its faces by the same rotation conjugates the state:
// S' = R S R^-1. A solution M' of S' maps back to R^-1 M' R for S, i.e.
// each move's face is relabelled by the inverse face map, same power.
function makeRotation(rot) {
  const pi = new Array(6); // face map: old face -> new face
  for (let f = 0; f < 6; f++) {
    const nn = rot(NORM[f]);
    pi[f] = NORM.findIndex((v) => v[0] === nn[0] && v[1] === nn[1] && v[2] === nn[2]);
  }
  const rho = new Array(54); // facelet position permutation
  for (let q = 0; q < 54; q++) {
    const np = rot(POS[q]);
    const qf = (q / 9) | 0;
    rho[q] = faceletIndex(pi[qf], np);
  }
  const piInv = new Array(6);
  for (let f = 0; f < 6; f++) piInv[pi[f]] = f;
  return { pi, rho, piInv };
}
function rotateString(s, r) {
  const out = new Array(54);
  for (let q = 0; q < 54; q++) out[r.rho[q]] = FACES[r.pi[FACES.indexOf(s[q])]];
  return out.join('');
}
function unrotateMoves(moves, r) {
  return moves.map((m) => r.piInv[(m / 3) | 0] * 3 + (m % 3));
}
function invertMoves(moves) {
  const out = new Array(moves.length);
  for (let i = 0; i < moves.length; i++) {
    const m = moves[moves.length - 1 - i];
    out[i] = ((m / 3) | 0) * 3 + (m % 3 === 0 ? 2 : m % 3 === 2 ? 0 : 1);
  }
  return out;
}
// The three axes: identity (U/D), x-rotation (F/B becomes U/D), z-rotation
// (R/L becomes U/D).
const ROTATIONS = [
  makeRotation((v) => v),
  makeRotation((v) => rotX(v, 1)),
  makeRotation((v) => rotZ(v, 1)),
];

// ------------------------------------------------------------- per-cube solve
function solveCube(state) {
  let best = null;
  let bestLen = Infinity;
  let remaining = CUBE_BUDGET;
  for (let a = 0; a < ROTATIONS.length && remaining > 0; a++) {
    const rot = ROTATIONS[a];
    for (let inv = 0; inv < 2 && remaining > 0; inv++) {
      if (best && bestLen <= 14) break;
      const cap = Math.min(ATTEMPT_CAP, remaining);
      let target = state;
      if (a > 0) {
        const rs = rotateString(toFacelets(state), rot);
        target = fromFacelets(rs);
      }
      if (inv === 1) target = inverseState(target);
      const { moves: sol, used } = searchAttempt(target, cap);
      remaining -= used;
      if (!sol) continue;
      let moves = sol;
      if (inv === 1) moves = invertMoves(moves);
      if (a > 0) moves = unrotateMoves(moves, rot);
      if (moves.length < bestLen) { best = moves; bestLen = moves.length; }
    }
    if (best && bestLen <= 14) break;
  }
  return best;
}

// ------------------------------------------------------------------- main
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

initTables();
for (const id of readdirSync(INPUT_DIR).sort()) {
  const text = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  const cube = fromFacelets(text);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  let moves = solveCube(cube);
  if (moves === null) {
    // Last resort: one more attempt on the plain orientation. (Two-phase
    // search essentially always finds a solution; this only guards the
    // pathological case so every instance still gets a valid answer.)
    const r = searchAttempt(cube, 500000);
    moves = r.moves;
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), (moves ?? []).map(moveName).join(' ') + '\n');
}
