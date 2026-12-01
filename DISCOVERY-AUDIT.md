# x402 Bazaar — discovery audit

**Snapshot** 2026-12-01T18:33:24Z · **N = 92,364** resources · **3,537** domains · complete pull (93 pages)
**Source** `GET https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources?limit=1000&offset=N` (public, no key)

**Disclosure:** LaunchForce operates one of the services in this catalog (five forensic SEC endpoints at $0.05–$0.20). Its own listing is included in the numbers below without adjustment, and the "what this means for us" section is the seller's reading of its own position.

## Method

- Sequential offset pagination, 1,000 items per request, 200 ms pause, 120 s timeout, up to 3 attempts with 1/2/4 s backoff on 429/5xx/network errors. This run: 93 requests, 62.3 s, no retries needed.
- The API reported `total = 92,364` both at the first and last page, so this is a complete pull, not a sample.
- Every item is reduced to 13 fields in memory; raw JSON is never stored. A run that fails partway writes nothing, so a partial pull can never pass as a census.
- Re-runs are date-stamped and never overwrite: a second run on the same day writes `2026-12-01-<HHMMSS>.*`. Two runs are never byte-identical (`generated_at` and `elapsed_ms` differ) and the catalog itself drifts between runs; the aggregates are reproducible, the timestamp is not.
- **Reproduce:** `node bazaar-census.mjs --out data --delay-ms 200`
- Artifacts (committed under `data/`): `data/2026-12-01.summary.json`, `data/2026-12-01.resources.csv` (92,365 lines = header + 92,364 rows).

## Headline numbers

Share is of `92,364` fetched items unless the row says otherwise.

### Catalog shape

| Metric | Count | Share |
| --- | ---: | ---: |
| Resources returned | 92,364 | — |
| Unique resource URLs | 92,077 | 99.69% |
| Duplicate resource URLs | 287 | 0.31% |
| Unique domains (hostnames) | 3,537 | — |
| Resources on `eip155:8453` (Base) | 91,046 | 98.57% |
| Distinct networks seen | 17 | — |
| 30-day calls, all resources | 4,303,327 | — |

### Price (USDC, Base scope: n = 91,192 = 98.73% of items)

| Metric | USD |
| --- | ---: |
| p10 | $0.002 |
| p50 | $0.003 |
| p90 | $0.01 |
| max | $1,000 |
| modal price | $0.003 (49,714 items, 54.52%) |

Excluded from the price block: 1,172 items (1.27%) whose `accepts[0].asset` is not the Base USDC contract, because `amount/1e6` is not a USD price for other token decimals. 0 items had an unparseable amount.

### Metadata completeness

| Metric | Count | Share |
| --- | ---: | ---: |
| Missing description | 89 | 0.10% |
| Description shorter than 40 chars | 907 | 0.98% |
| No `extensions.bazaar` block | 0 | 0.00% |
| No bazaar input schema | 0 | 0.00% |
| No concrete request example (no body, no query params) | 6,804 | 7.37% |
| No `quality` block | 0 | 0.00% |
| `quality` block present but without call counts | 448 | 0.49% |
| No `accepts[]` entry | 0 | 0.00% |

### Usage

| Metric | Count | Share |
| --- | ---: | ---: |
| Zero 30-day calls | 503 | 0.54% |
| Zero 30-day unique payers | 503 | 0.54% |
| Resources with ≤ 1 call in 30 days | 68,686 | 74.36% |
| Resources with ≤ 2 calls in 30 days | 84,016 | 90.96% |
| Median calls per resource (p90) | 1 (p90 = 2) | — |
| Calls captured by top 1% of domains (36 of 3,537) | 4,139,840 of 4,303,327 | 96.20% |

### Staleness (`lastUpdated` age at pull completion)

| Metric | Value |
| --- | ---: |
| Median age | 6.61 days |
| p90 age | 15.77 days |
| Items with missing/invalid `lastUpdated` | 0 |

## What this means for us

- **We are a premium listing, and the data says so.** Our $0.05 entry price sits above 97.10% of the catalog — only 2,682 of 92,364 resources cost more than $0.05 — against a p50 of $0.003 and a p90 of $0.01. That is 16.7× the median and 5× the p90. The $0.65 full audit is above 99.53% (437 of 92,364 cost more). A chart that plots the 53.98% cluster at $0.003 and puts us at the right edge is honest and still makes the "one call replaces a workflow" point; a chart that hides the price gap gets corrected in public.
- **Metadata presence is table stakes; example depth is the gap.** 92,275 of 92,364 (99.90%) have a description and 0 lack a bazaar block or input schema, so "we ship metadata" differentiates nothing. But 6,804 (7.37%) ship no concrete request example and 907 (0.98%) describe themselves in under 40 characters. Our full request/response examples per route are a visible edge in that 7% tail, not a category-leading claim.
- **"Zero usage" is rare; "one call and done" is the norm.** Only 503 resources (0.54%) have zero recorded calls, and 448 of those simply omit the count fields. The real distribution: median 1 call in 30 days, p90 = 2, 74.36% at ≤ 1 call, mean 46.6. The story is not dead listings, it is a long tail that never gets a second call — which is exactly the retention problem our paid corpus can speak to.
- **Concentration is the real headline — and the real risk.** 36 domains (1.02% of 3,537) capture 96.20% of 4,303,327 calls; one resource (`console.ax1.vc` q-verdict) takes 42.60% alone; the other 3,501 domains share 3.80%. Meanwhile 46,146 resources (49.96% of the catalog) sit on one host, `agent-data.centorprat.workers.dev`, which draws 51,306 calls (1.19%). Listing count is a vanity metric; being inside the 1% that gets calls is the only thing that compounds.
- **Freshness is not a differentiator either.** Median `lastUpdated` age is 6.61 days and p90 is 15.77 days, with zero missing timestamps: the catalog is actively re-crawled. Our listing cannot win on being "fresher"; it has to win on what a paid call returns. Any "recently updated" marketing angle is noise here.

## Limitations

- **Snapshot in time.** The catalog drifts: totals read 92,364 at both ends of this run, but a run 7 minutes earlier differed slightly (91,190 vs 91,192 USDC-scoped items; 4,303,366 vs 4,303,327 calls). Treat every number as "as of 2026-12-01T18:33Z" and re-run for a new chart.
- **Offset pagination under drift.** Pages are fetched sequentially against a moving list; 287 duplicate resource URLs (0.31%) were observed, and a small number of items may be skipped or double-counted between page boundaries.
- **`accepts[0]` only.** Price, network and scheme describe the first payment option. Some resources publish several `accepts[]` entries; those alternatives are not reflected in the headline numbers.
- **Price is scoped.** `amount/1e6` is only a USD price for 6-decimal USD stablecoins. 1,172 resources (1.27%) quote other assets (Solana USDC, USDT0, RLUSD, 18-decimal BNB-chain tokens). Applying the naive formula to all of them yields a bogus $3,000,000,000,000 max — recorded in the summary as `price_usd_all_quoted_assets` purely so the artifact shows the artifact. The $1,000 max in the headline is a real listing (an invoice product), not a units error.
- **`quality` lags and hides omissions.** 30-day counts are trailing. For never-called resources the API drops `l30DaysTotalCalls` / `l30DaysUniquePayers` entirely instead of sending 0; those are counted as 0 here and surfaced separately as `quality_block_without_call_counts` (448). `lastCalledAt` can be present while the counts are absent.
- **Domain ≠ brand.** Domains are hostnames as returned (`www.` kept, subdomains separate). The top two hosts, `console.ax1.vc` (42.60%) and `ax1-new.vercel.app` (8.50%), appear to belong to one operator, so brand-level concentration is higher than the 96.20% per-host figure. No cross-host deduplication was performed.
- **Not verified.** The API's own usage numbers were not cross-checked against on-chain settlement (no independent indexer used), duplicate services across different hosts were not merged, and no historical comparison is possible from a first snapshot.
