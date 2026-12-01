# The x402 Bazaar, measured

[![ci](https://github.com/launchforce/x402-bazaar-census/actions/workflows/ci.yml/badge.svg)](https://github.com/launchforce/x402-bazaar-census/actions/workflows/ci.yml)

A complete, reproducible census of the public [Coinbase x402 Bazaar](https://agentic.market)
discovery catalog: **92,364 resources** pulled on **1 December 2026**, plus the
script that produced it.

The headline: the paid-agent catalog is not a long tail. It is winner-take-most.

- **96.7%** of endpoints got fewer than 10 recorded calls in 30 days; the median
  endpoint got **1**.
- **50 endpoints** (0.05%) account for **90.6%** of all recorded calls.
- **36 domains** (1.0% of 3,537) account for **96.2%**; one domain alone is 42.6%.
- The median price is **$0.003** (p90 $0.01); the most common price is $0.003.
- **46,146 resources — half the catalog — sit on a single host.**

![The x402 long tail](charts/chart-1-long-tail.png)

More in [`DISCOVERY-AUDIT.md`](DISCOVERY-AUDIT.md), including method and limits.

## Reproduce

Requires Node.js 20+ (global `fetch`). No dependencies.

```bash
node bazaar-census.mjs --out data --delay-ms 200
```

The script pages the public discovery API 1,000 items at a time (93 requests,
~60 s), pauses 200 ms between requests, retries 429/5xx with backoff, and writes:

- `data/<YYYY-MM-DD>.summary.json` — aggregate metrics
- `data/<YYYY-MM-DD>.resources.csv` — one row per fetched item

A run that fails partway writes nothing, so a partial pull cannot pass as a
census. Re-runs are date-stamped and never overwrite an earlier run, including a second pull on the same day (it gets a `-HHMMSS` suffix). Use
`--max-pages N` for a quick smoke test; the summary then says
`complete_snapshot: false`.

The catalog drifts daily. The committed snapshot is **2026-12-01T18:33Z**; the API
reported 92,364 resources at both the first and last page of the pull.

## Files

| Path | What |
| --- | --- |
| `bazaar-census.mjs` | The census script (no dependencies) |
| `data/2026-12-01.summary.json` | Aggregate metrics for the snapshot |
| `data/2026-12-01.resources.csv` | 92,364 rows, one per resource |
| `charts/chart-1-long-tail.png` | Publication chart (2400×1350) |
| `charts/chart-1-long-tail.html` | Reproducible source of the chart |
| `DISCOVERY-AUDIT.md` | Method, findings, limitations, seller implications |

### CSV columns

`resource, domain, price_usdc, network, scheme, has_description,
description_len, has_bazaar, has_input_example, calls_30d, payers_30d,
last_called_at, last_updated`

`price_usdc` is `accepts[0].amount / 1e6` and is a USD price only when the first
accepted asset is a 6-decimal USD stablecoin (98.7% of rows are Base USDC). For
the other 1.3% treat the value as a token amount, not dollars. `calls_30d` and
`payers_30d` come from the catalog's own `quality.l30DaysTotalCalls` /
`l30DaysUniquePayers` fields; the API omits them for never-called resources, and
the census counts that as zero and records the omission separately in the summary.

## Caveats

- **A snapshot, not a time series.** Catalog totals moved by a few items and ~39
  calls between two pulls seven minutes apart.
- **The source's own counters.** `calls_30d` is the Bazaar's reported 30-day call
  count. It is not cross-checked against on-chain settlement; "recorded calls" is
  the honest phrase, not "paid calls".
- **Only the first payment option** is represented (`accepts[0]`).
- **Domain ≠ brand.** Hostnames were not merged across subdomains; the top two
  hosts appear to be one operator.
- **Offset pagination under drift** can skip or duplicate items across page
  boundaries; 287 duplicate resource URLs (0.31%) were observed.

The full method and limitations are in [`DISCOVERY-AUDIT.md`](DISCOVERY-AUDIT.md).

## Who made this

[LaunchForce](https://launchforce.com). We operate one of the services in this
catalog — five forensic SEC endpoints at $0.05–$0.20 — and it is included in every
number above without adjustment. The companion agent skill is
[launchforce/forensic-equity-audit](https://github.com/launchforce/forensic-equity-audit).

If you reuse the data, cite this repository and the snapshot date:
`launchforce/x402-bazaar-census, 2026-12-01`.

## License

- **Code** (the script, chart source): MIT — see [LICENSE](LICENSE).
- **Data** (`data/`, the chart image): CC BY 4.0 — see [DATA-LICENSE.md](DATA-LICENSE.md).
