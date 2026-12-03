# Context payload comparison — 3 December 2026

Page as Context 2.2.8, commit `d9be8a39c7cf43c4d459da3f6b14befa1dac3b02`. See [methodology and reproduction](#methodology-and-reproduction).

## Download evidence

- [Full evidence archive](./page-as-context-2.2.8-context-benchmark-2026-12-03.zip) (about 6.5 MB; use GitHub's **Download raw file** button).
- [Archive SHA-256](./page-as-context-2.2.8-context-benchmark-2026-12-03.zip.sha256).
- [Per-page token counts](tokens-per-case.csv), [paired comparisons and sensitivity subsets](comparison.json), and [run manifest](run-manifest.json).

## Total tokens across 18 synthetic pages

| Method | Tokens |
|---|---:|
| cac-compact | 8,091 |
| cac-maximum | 7,144 |
| agent-compact-semantic-text | 6,517 |
| agent-maximum-semantic-text | 5,570 |
| devtools-default | 8,407 |
| playwright | 13,648 |

## Paired comparisons

Positive reduction means a smaller text payload. Wins count individual pages; totals weight longer pages more heavily.

| Page as Context method | Baseline | Token reduction | Wins / ties / losses |
|---|---|---:|---|
| cac-compact | devtools-default | 3.76% | 3 / 0 / 15 |
| cac-compact | playwright | 40.72% | 9 / 0 / 9 |
| cac-maximum | devtools-default | 15.02% | 3 / 0 / 15 |
| cac-maximum | playwright | 47.66% | 9 / 0 / 9 |
| agent-compact-semantic-text | devtools-default | 22.48% | 16 / 0 / 2 |
| agent-compact-semantic-text | playwright | 52.25% | 18 / 0 / 0 |
| agent-maximum-semantic-text | devtools-default | 33.75% | 16 / 0 / 2 |
| agent-maximum-semantic-text | playwright | 59.19% | 18 / 0 / 0 |

## Evidence checks

- 378 capture outputs; no MCP capture errors in run-manifest.json.
- 144/144 structural checks passed over compressed normalized trees.
- 0 semantic page-state changes observed.
- Standard and Agent context Compact/Maximum retained all 55 candidate evidence checks and 10 explicit-state probes in this corpus; DevTools default also retained 55/55 and 10/10. Playwright retained 53/55 and 8/10 under these lexical checks. Missing explicit text does not prove a model would fail.
- No LLM answers were generated. These are payload-size and finite preservation checks, not proof of equivalent information on arbitrary pages.

## Interpretation

On these 18 synthetic pages, Agent context Compact used 22.48% fewer tokens than Chrome DevTools MCP default snapshots and 52.25% fewer than Playwright MCP snapshots. This describes the tested Page as Context capture/export pipeline and the tool versions recorded in the manifest, not every MCP response or website.

The corpus is the same as the October study, not an independent holdout. Many totals remain unchanged; this rerun verifies current source and current installed comparator packages, rather than establishing a new general quality claim. See comparison.json for exclusions of the long noise case and the privacy case.

## Suggested public wording

> In a reproducible test on 18 synthetic pages, Page as Context 2.2.8 Agent context (Compact, Semantic Text) produced 22.5% fewer tokens than Chrome DevTools MCP 1.15.0 default snapshots and 52.2% fewer than Playwright MCP 0.0.86 snapshots, using o200k_base. Results vary by page; this test measures context size, not AI answer quality.

## Methodology and reproduction

This is a capture/export pipeline benchmark, not an end-to-end Page as Context MCP server or AI answer evaluation. It imports the actual 2.2.8 Chrome frame capturer and export functions from the source commit recorded above. The Agent context presentation profile is measured separately from Standard export. Tool schemas, JSON-RPC envelopes, tab discovery, action references and model responses are outside the comparison.

Chrome DevTools MCP take_snapshot uses verbose=false for the main baseline; Playwright MCP browser_snapshot uses defaults. Complete returned text blocks, including text headers and refs, are counted. Page as Context includes its export header but excludes clipboard boundaries. Its default redaction is enabled; the privacy fixture therefore differs from unfiltered snapshots. comparison.json includes results excluding that fixture and the long noise fixture.

The environment was macOS arm64, Node 24.10.0 and headless Chrome 158.0.8127.107 at 1280×900. Exact dependency versions are in run-manifest.json; Playwright itself resolved to prerelease 1.66.0-alpha-2026-11-18. The archive contains lockfiles, synthetic HTML fixtures, screenshots, raw responses, measured text, normalized trees, scoring scripts, and the source commit as source.tar.gz. The source snapshot is GPL-3.0-only; its license is included.

To reproduce, download and extract the archive into a fresh directory, then follow its README.md. This requires Chrome, Node/npm, Python 3 and network access for pinned dependencies. Verify the external checksum before extraction and the internal SHA256SUMS.txt afterward. The scripts start a loopback fixture server and an isolated temporary Chrome profile; they do not use personal browser sessions. Reproduction overwrites measurements, so preserve the downloaded evidence separately.

The corpus has 18 developer-authored synthetic pages reused from the October study. It is small and not an independent or representative sample of real websites. There is one observation per method/page in fixed order, so elapsed times are not a latency benchmark. Token reductions are aggregate totals, not average per-page percentages; per-page wins and losses are shown above. No model calls were made. Structural and lexical checks cover specific authored assertions, not all information a user might need. Smaller payloads do not by themselves prove better AI answers.

The analyzer found 105 raw HTML serialization differences (such as empty style attributes) but no semantic-state or control-value changes. The report generator was corrected to use the semantic comparison rather than labeling those raw differences semantic changes; captured evidence and token totals were not changed.
