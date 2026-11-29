# rubiks-two-phase-solver

[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/risman18/rubiks-two-phase-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/risman18/rubiks-two-phase-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)

A from-scratch Kociemba-style two-phase Rubik's Cube solver, built for the
[make.fun "Build the best Rubik's Cube solver" bounty](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129).
One program (`main.ts`, Node 22, standard library only) solves all 10 cubes
of a set in a single run: it reads `/input/<id>/cube.txt` (54-letter facelet
string, Kociemba order) and writes `/output/<id>/solution.txt` (moves in the
half-turn metric).

## How it works

- **Cube model derived from the net geometry.** The six face turns are
  derived from 3D rotations of the cube's facelets, not copied from any
  solver: the facelet tables, the cubie parsing, and the move tables are all
  computed from the face layout at startup and verified against the kit's
  reference model.
- **Two-phase search.** Phase 1 drives the cube into the subgroup G1
  (corners and edges oriented, E-slice edges in the E-slice) with an IDA*
  search over the (twist, flip, slice) coordinates, guided by BFS pruning
  tables — including the combined (flip, slice) and (twist, slice) tables.
  Phase 2 finishes inside G1 with the 10 moves U, D, U2, D2, R2, L2, F2,
  B2, guided by the combined (corner-perm, slice-perm) and
  (edge-perm, slice-perm) pruning tables. Phase-1 endpoints are pooled,
  deduplicated, and sorted by lower bound; phase 2 runs on the best ones
  first with iterative deepening, so each endpoint yields its shortest
  phase-2 solve.
- **Six views.** Every cube is attacked from 3 whole-cube axes (U/D, F/B,
  R/L as the phase-2 axis) and from its inverse; the shortest solution found
  wins. A 14-move solution stops the search for that cube (it already
  scores the maximum against any par).
- **Deterministic.** Every budget is a node count — the program never reads
  the wall clock, so two runs on the same set write byte-identical outputs.

## Practice-set results (kit's published set, scored with the kit's scorer)

| instance | scramble L | par | solution | points |
|----------|------------|-----|----------|--------|
| i001 | 16 | 14 | 16 | 812.5 |
| i002 | 17 | 15 | 20 | 650.0 |
| i003 | 16 | 14 | 20 | 592.0 |
| i004 | 16 | 14 | 20 | 592.0 |
| i005 | 18 | 16 | 18 | 832.1 |
| i006 | 16 | 14 | 20 | 592.0 |
| i007 | 16 | 14 | 20 | 592.0 |
| i008 | 17 | 15 | 20 | 650.0 |
| i009 | 18 | 16 | 20 | 712.0 |
| i010 | 17 | 15 | 17 | 822.8 |

**Score 684,744** (house baseline two-phase 1.0.0 scores 564,967 on the same
set). Whole-set wall time ≈ 6 s locally, far inside the 60 s budget.

## Run it locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Limits

The two-phase decomposition caps how short the solutions can get on the
hard cubes: the shortest phase-1 paths reach G1 states whose phase-2
distance is still 11–14 moves, so those cubes land at 20 moves while their
optima are 15–16 (the optimal path enters G1 late, at depth 13+, which a
phase-1 search capped at depth 11 cannot see). Deeper phase-1 collection
was measured and did not pay for its node cost at these budgets.
