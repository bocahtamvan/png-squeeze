# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/bocahtamvan/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/bocahtamvan/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG squeezer: it re-encodes 1280x720 screenshots into the smallest PNG that decodes pixel-exact. Built for the [make.fun png-squeeze-01-run-20261127 bounty](https://make.fun/bounty/png-squeeze-01-run-20261127?ref=w7bqg8nj).

## What it does

`main.ts` (Node 22, standard library only) reads every `/input/<id>/image.png` and writes `/output/<id>/image.png`. For each screenshot it:

- decodes the stored PNG to RGBA with its own decoder,
- screens the forms a PNG can hold the image in — palette (by count and by luminance), grey, RGB, RGBA, with a tRNS key when one transparent value covers every non-opaque pixel — and the filters each row can carry (one fixed filter, or per-row by the minimum-sum, distinct-pairs, or brute-force heuristics),
- weighs every choice by zlib at level 6, then writes the best two screenings with the smallest deflate stream found across levels 6–9, default and filtered strategies — or, on the winner, its own optimal-parsing deflate in the manner of zopfli (a shortest-path parse under a Huffman cost model, iterated, with two match candidates per position and dynamic or fixed blocks with block splitting), keeping whichever stream is smaller.

Everything is deterministic: fixed work, no clock, no randomness, so two runs agree byte for byte. Practice-set score: **713,084 of 1,000,000** (all 8 instances exact; the scale compressor's own size scores 666,667).

## Local run

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT. See [LICENSE](LICENSE).
