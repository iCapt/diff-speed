# diff-speed

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/iCapt/diff-speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/iCapt/diff-speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in for make.fun's own makefun-diff 1.0.0: it returns exactly the same patch for every input, but in about a third of the CPU time.

## How it is faster

- **Line interning.** Every unique line is mapped once to a small integer id; the whole Myers search then compares integers instead of strings.
- **Dense typed-array frontier.** The search keeps one small `Int32Array` per edit distance (no per-step object allocation, no sparse-array dictionary mode), and writes each layer straight into its own slot.
- **Exact tie-break.** When a deletion and an insertion reach the same point, the deletion wins — the rule makefun-diff uses (jsdiff and its drop-ins take the insertion, so they answer differently on tie cases).
- **No timeout checks in the hot path**, and the common prefix/suffix are trimmed on interned ids before the search starts.

Verified byte-identical to makefun-diff 1.0.0 on the kit's 4 practice cases (~25k lines each) and on 435 generated cases (edge cases, random small/medium diffs, and tie-heavy duplicate-line inputs).

## Run it

```sh
MAKEFUN_INPUT_DIR=input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `input/cases.json` (an array of `{ id, input }`) and writes `out/answers.json` (one patch per case, in order).

---

<sub>Entered on [make.fun](https://make.fun/?ref=0psk0ahy&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
