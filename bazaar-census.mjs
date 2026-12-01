#!/usr/bin/env node
/**
 * x402 Bazaar census.
 *
 * Pulls the public x402 discovery catalog and writes two aggregate artifacts:
 *   <out>/<YYYY-MM-DD>.summary.json   aggregate metrics
 *   <out>/<YYYY-MM-DD>.resources.csv  one row per fetched item
 *
 * No dependencies. Node 20+ (global fetch, AbortSignal.timeout).
 *
 * Usage:
 *   node bazaar-census.mjs
 *   node bazaar-census.mjs --out data --max-pages 3 --delay-ms 200
 *
 * Field semantics (also recorded in the summary "meta.semantics"):
 *   - price_usdc comes from accepts[0].amount, falling back to
 *     accepts[0].maxAmountRequired for x402 v1 records. Integer strings are
 *     atomic USDC (6 decimals) and are divided by 1e6; strings with a decimal
 *     point are already USD and are used verbatim. Unparseable -> missing.
 *   - The discovery API omits l30DaysTotalCalls / l30DaysUniquePayers from the
 *     quality block for resources with no recorded calls. Those are treated as
 *     0 for "zero calls" metrics and counted separately as
 *     "quality_block_without_call_counts" so the omission stays visible.
 *   - domain is the URL hostname, lowercased, no www-stripping.
 *   - Percentiles use linear interpolation between order statistics.
 *   - A run that fails partway writes nothing, so a partial snapshot can never
 *     be mistaken for a complete census.
 */

import { mkdir, writeFile, access } from 'node:fs/promises';
import path from 'node:path';

const API_BASE =
  'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources';
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 120000;
const USER_AGENT = 'x402-bazaar-census/1.0 (+https://github.com/launchforce/x402-bazaar-census)';

// ---------------------------------------------------------------- args

function die(message) {
  process.stderr.write('error: ' + message + '\n');
  process.exit(1);
}

function parseInteger(raw, flag, { min = 0, allowInfinity = false } = {}) {
  if (allowInfinity && (raw === 'inf' || raw === 'Infinity')) return Infinity;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) die(flag + ' expects an integer >= ' + min + ', got "' + raw + '"');
  return n;
}

function usage() {
  process.stdout.write(
    [
      'x402 Bazaar census',
      '',
      '  --out <dir>        output directory (default data)',
      '  --max-pages <n>    stop after n pages (default: all)',
      '  --delay-ms <n>     pause between requests (default 200)',
      '  --page-size <n>    items per request (default 1000)',
      '  --help             show this message',
      '',
    ].join('\n'),
  );
}

const argv = process.argv.slice(2);
const options = {
  out: path.resolve(process.cwd() + '/data'),
  maxPages: Infinity,
  delayMs: 200,
  pageSize: 1000,
};

for (let i = 0; i < argv.length; i += 1) {
  const flag = argv[i];
  const take = () => {
    const value = argv[i + 1];
    if (value === undefined) die(flag + ' requires a value');
    i += 1;
    return value;
  };
  switch (flag) {
    case '--out':
      options.out = path.resolve(take());
      break;
    case '--max-pages':
      options.maxPages = parseInteger(take(), flag, { min: 1, allowInfinity: true });
      break;
    case '--delay-ms':
      options.delayMs = parseInteger(take(), flag, { min: 0 });
      break;
    case '--page-size':
      options.pageSize = parseInteger(take(), flag, { min: 1 });
      break;
    case '--help':
    case '-h':
      usage();
      process.exit(0);
      break;
    default:
      die('unknown flag "' + flag + '" (try --help)');
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- http

class FetchFailure extends Error {
  constructor(message, { retryable }) {
    super(message);
    this.retryable = retryable;
  }
}

async function fetchPage(offset) {
  const url = API_BASE + '?limit=' + options.pageSize + '&offset=' + offset;
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.ok) {
        const text = await res.text();
        try {
          return JSON.parse(text);
        } catch {
          throw new FetchFailure('invalid JSON at offset ' + offset + ' (' + text.length + ' bytes)', {
            retryable: true,
          });
        }
      }

      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      const detail = (await res.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ');
      throw new FetchFailure(
        'HTTP ' + res.status + ' at offset ' + offset + (detail ? ': ' + detail : ''),
        { retryable },
      );
    } catch (err) {
      let failure;
      if (err instanceof FetchFailure) {
        if (!err.retryable) throw err;
        failure = err;
      } else if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        failure = new FetchFailure('timeout at offset ' + offset, { retryable: true });
      } else {
        failure = new FetchFailure(
          'network error at offset ' + offset + ': ' + (err && err.message ? err.message : err),
          { retryable: true },
        );
      }

      lastError = failure;
      if (attempt === MAX_ATTEMPTS) break;

      const backoff = Math.min(8000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      process.stderr.write(
        '  retry ' + attempt + '/' + (MAX_ATTEMPTS - 1) + ' in ' + backoff + 'ms - ' + failure.message + '\n',
      );
      await sleep(backoff);
    }
  }

  throw lastError || new FetchFailure('failed at offset ' + offset, { retryable: false });
}

// ---------------------------------------------------------------- extract

function parsePrice(accept) {
  if (!accept || typeof accept !== 'object') return null;
  const raw = accept.amount !== undefined && accept.amount !== null ? accept.amount : accept.maxAmountRequired;
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) return Number(text) / 1e6; // atomic USDC, 6 decimals
  if (/^\d+\.\d+$/.test(text)) return Number(text); // already denominated in USD
  return null;
}

function readDomain(resource) {
  if (typeof resource !== 'string' || resource === '') return '';
  try {
    return new URL(resource).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

function extractRecord(item) {
  const resource = item && typeof item.resource === 'string' ? item.resource : '';
  const accepts = item && Array.isArray(item.accepts) ? item.accepts : [];
  const first = accepts[0] || null;

  const description = item && typeof item.description === 'string' ? item.description : '';
  const bazaar =
    item && item.extensions && typeof item.extensions.bazaar === 'object' && item.extensions.bazaar !== null
      ? item.extensions.bazaar
      : null;
  const hasBazaar = Boolean(bazaar) && Object.keys(bazaar).length > 0;
  const input =
    hasBazaar && bazaar.info && typeof bazaar.info === 'object' ? bazaar.info.input : null;
  const hasInputExample =
    Boolean(input) && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length > 0;
  // Stricter companion metric: an actual request payload example (body or query
  // params), not just a declared input schema with method/type.
  const inputBody = hasInputExample && input.body && typeof input.body === 'object' ? input.body : null;
  const inputQuery =
    hasInputExample && input.queryParams && typeof input.queryParams === 'object'
      ? input.queryParams
      : null;
  const hasConcreteInput =
    (Boolean(inputBody) && Object.keys(inputBody).length > 0) ||
    (Boolean(inputQuery) && Object.keys(inputQuery).length > 0);

  const quality =
    item && item.quality && typeof item.quality === 'object' && item.quality !== null ? item.quality : null;
  const hasQualityBlock = Boolean(quality) && Object.keys(quality).length > 0;
  const callsRaw =
    quality && typeof quality.l30DaysTotalCalls === 'number' ? quality.l30DaysTotalCalls : null;
  const payersRaw =
    quality && typeof quality.l30DaysUniquePayers === 'number' ? quality.l30DaysUniquePayers : null;

  return {
    resource,
    domain: readDomain(resource),
    asset: first && typeof first.asset === 'string' ? first.asset.toLowerCase() : '',
    price_usd: parsePrice(first),
    network: first && typeof first.network === 'string' && first.network !== '' ? first.network : 'unknown',
    scheme: first && typeof first.scheme === 'string' && first.scheme !== '' ? first.scheme : 'unknown',
    has_accepts: accepts.length > 0,
    has_description: description.trim().length > 0,
    description_len: description.length,
    has_bazaar: hasBazaar,
    has_input_example: hasInputExample,
    has_concrete_input: hasConcreteInput,
    has_quality_block: hasQualityBlock,
    calls_30d: callsRaw === null ? 0 : callsRaw,
    calls_30d_reported: callsRaw,
    payers_30d: payersRaw === null ? 0 : payersRaw,
    payers_30d_reported: payersRaw,
    last_called_at: quality && typeof quality.lastCalledAt === 'string' ? quality.lastCalledAt : '',
    last_updated: item && typeof item.lastUpdated === 'string' ? item.lastUpdated : '',
  };
}

// ---------------------------------------------------------------- stats

const round = (value, digits = 6) => Number(value.toFixed(digits));

function quantile(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
}

function shareOf(count, total) {
  return total > 0 ? round(count / total, 6) : 0;
}

function ageDays(iso, nowMs) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const age = (nowMs - ms) / 86400000;
  return age >= 0 ? age : 0;
}

function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
  return text;
}

function formatUsd(value) {
  if (value === null || value === undefined) return 'n/a';
  if (value === 0) return '$0';
  if (value < 0.01) return '$' + value.toPrecision(3);
  return '$' + round(value, 4);
}

// ---------------------------------------------------------------- main

async function main() {
  const startedAt = Date.now();
  await mkdir(options.out, { recursive: true });

  const records = [];
  let pagesFetched = 0;
  let offset = 0;
  let apiTotalAtStart = null;
  let apiTotalAtEnd = null;

  process.stderr.write(
    'fetching ' + API_BASE + ' (page_size=' + options.pageSize + ', delay=' + options.delayMs + 'ms)\n',
  );

  for (;;) {
    if (pagesFetched >= options.maxPages) break;

    let page;
    try {
      page = await fetchPage(offset);
    } catch (err) {
      process.stderr.write(
        '\nABORTED after ' + pagesFetched + ' page(s) / ' + records.length + ' resource(s) at offset ' + offset + '.\n' +
          'reason: ' + err.message + '\nno files written.\n',
      );
      process.exit(1);
    }

    const items = page && Array.isArray(page.items) ? page.items : null;
    if (!items) {
      process.stderr.write('\nABORTED: response at offset ' + offset + ' has no items array.\n');
      process.exit(1);
    }

    const total =
      page && page.pagination && page.pagination.pagination && typeof page.pagination.pagination.total === 'number'
        ? page.pagination.pagination.total
        : page && page.pagination && typeof page.pagination.total === 'number'
          ? page.pagination.total
          : null;
    if (apiTotalAtStart === null && typeof total === 'number') apiTotalAtStart = total;
    if (typeof total === 'number') apiTotalAtEnd = total;

    for (const item of items) records.push(extractRecord(item));

    pagesFetched += 1;
    offset += items.length;

    process.stderr.write(
      '  page ' + String(pagesFetched).padStart(3) + ' offset=' + String(offset).padStart(6) +
        ' items=' + records.length + (apiTotalAtEnd !== null ? ' / ' + apiTotalAtEnd : '') + '\n',
    );

    if (items.length === 0) break;
    if (apiTotalAtEnd !== null && offset >= apiTotalAtEnd) break;
    if (items.length < options.pageSize) break;

    if (options.delayMs > 0) await sleep(options.delayMs);
  }

  const nowMs = Date.now();
  const fetchedTotal = records.length;
  if (fetchedTotal === 0) {
    process.stderr.write('ABORTED: no records fetched.\n');
    process.exit(1);
  }

  // ---- aggregates
  const resourcesWithUrl = records.filter((r) => r.resource !== '');
  const resourceCounts = new Map();
  for (const record of resourcesWithUrl) {
    resourceCounts.set(record.resource, (resourceCounts.get(record.resource) || 0) + 1);
  }
  const uniqueResources = resourceCounts.size;
  const duplicateResourceUrls = resourcesWithUrl.length - uniqueResources;
  const topDuplicateResources = [...resourceCounts.entries()]
    .filter(([, countValue]) => countValue > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([resource, countValue]) => ({ resource, fetches: countValue }));

  const domainStats = new Map();
  for (const record of records) {
    if (record.domain === '') continue;
    let entry = domainStats.get(record.domain);
    if (!entry) {
      entry = { domain: record.domain, resources: 0, calls_30d: 0, payers_30d: 0 };
      domainStats.set(record.domain, entry);
    }
    entry.resources += 1;
    entry.calls_30d += record.calls_30d;
    entry.payers_30d += record.payers_30d;
  }
  const domains = [...domainStats.values()];
  const uniqueDomains = domains.length;

  const networkCounts = {};
  for (const record of records) {
    networkCounts[record.network] = (networkCounts[record.network] || 0) + 1;
  }
  const networksSorted = Object.fromEntries(
    Object.entries(networkCounts).sort((a, b) => b[1] - a[1]),
  );

  // The catalog quotes several assets with different decimal conventions, so
  // amount/1e6 is only a USD price for 6-decimal USD stablecoins. Headline
  // quantiles are therefore scoped to the single most-quoted asset (the Base
  // USDC contract today); the naive all-asset distribution is reported too so
  // nothing is hidden.
  const assetCounts = new Map();
  for (const record of records) {
    if (record.asset === '') continue;
    assetCounts.set(record.asset, (assetCounts.get(record.asset) || 0) + 1);
  }
  let modalAsset = '';
  let modalAssetCount = 0;
  for (const [asset, assetCount] of assetCounts) {
    if (assetCount > modalAssetCount) {
      modalAsset = asset;
      modalAssetCount = assetCount;
    }
  }
  const scopedRecords = records.filter((r) => r.asset !== '' && r.asset === modalAsset);
  const scopeNetworks = {};
  for (const record of scopedRecords) {
    scopeNetworks[record.network] = (scopeNetworks[record.network] || 0) + 1;
  }
  const scopeNetwork =
    Object.entries(scopeNetworks).sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown';
  const priceUnparseable = records.filter((r) => r.price_usd === null).length;
  const priceOtherAsset = records.filter(
    (r) => r.price_usd !== null && (r.asset === '' || r.asset !== modalAsset),
  ).length;

  const allPrices = records
    .map((r) => r.price_usd)
    .filter((p) => typeof p === 'number' && Number.isFinite(p))
    .sort((a, b) => a - b);
  const prices = scopedRecords
    .map((r) => r.price_usd)
    .filter((p) => typeof p === 'number' && Number.isFinite(p))
    .sort((a, b) => a - b);

  const count = (predicate) => records.filter(predicate).length;
  const missingDescription = count((r) => !r.has_description);
  const shortDescription = count((r) => r.description_len < 40);
  const noBazaar = count((r) => !r.has_bazaar);
  const noInputExample = count((r) => !r.has_input_example);
  const noConcreteInput = count((r) => !r.has_concrete_input);
  const absentQuality = count((r) => !r.has_quality_block);
  const zeroCalls = count((r) => r.calls_30d === 0);
  const zeroPayers = count((r) => r.payers_30d === 0);
  const qualityWithoutCallCounts = count((r) => r.has_quality_block && r.calls_30d_reported === null);
  const noAccepts = count((r) => !r.has_accepts);
  const callsTotal = records.reduce((sum, r) => sum + r.calls_30d, 0);

  const ages = records
    .map((r) => ageDays(r.last_updated, nowMs))
    .filter((a) => typeof a === 'number')
    .sort((a, b) => a - b);
  const ageMissing = fetchedTotal - ages.length;

  const domainsByCalls = [...domains].sort(
    (a, b) => b.calls_30d - a.calls_30d || b.resources - a.resources,
  );
  const topDomains = domainsByCalls.slice(0, 10).map((d) => ({
    domain: d.domain,
    calls_30d: d.calls_30d,
    resources: d.resources,
    share_of_calls: shareOf(d.calls_30d, callsTotal),
  }));

  const topOnePercentCount = uniqueDomains > 0 ? Math.max(1, Math.ceil(uniqueDomains * 0.01)) : 0;
  const topOnePercentCalls = domainsByCalls
    .slice(0, topOnePercentCount)
    .reduce((sum, d) => sum + d.calls_30d, 0);

  const elapsedMs = Date.now() - startedAt;
  const snapshotDate = new Date(nowMs).toISOString().slice(0, 10);
  const stoppedEarly = Number.isFinite(options.maxPages) && pagesFetched >= options.maxPages;

  const summary = {
    meta: {
      generated_at: new Date(nowMs).toISOString(),
      snapshot_date: snapshotDate,
      source: API_BASE,
      page_size: options.pageSize,
      pages_fetched: pagesFetched,
      delay_ms: options.delayMs,
      elapsed_ms: elapsedMs,
      api_total_at_start: apiTotalAtStart,
      api_total_at_end: apiTotalAtEnd,
      stopped_early: stoppedEarly,
      complete_snapshot: !stoppedEarly,
      semantics: {
        price:
          'accepts[0].amount (accepts[0].maxAmountRequired for x402 v1); integer => atomic USDC / 1e6, decimal point => USD verbatim',
        fetched_total:
          'counts every item returned; unique_resources counts distinct resource URLs',
        zero_calls: 'l30DaysTotalCalls absent from quality => counted as 0 calls',
        zero_payers: 'l30DaysUniquePayers absent from quality => counted as 0 payers',
        absent_quality_block: 'quality missing or empty object',
        domain: 'URL hostname, lowercased, www retained',
        percentile: 'linear interpolation between order statistics (type 7)',
        age_reference: 'lastUpdated age measured at pull completion',
      },
    },
    fetched_total: fetchedTotal,
    unique_resources: uniqueResources,
    duplicate_resource_urls: duplicateResourceUrls,
    top_duplicate_resources: topDuplicateResources,
    unique_domains: uniqueDomains,
    networks: networksSorted,
    network_missing: networkCounts.unknown || 0,
    price_usd: {
      scope: 'single most-quoted asset (accepts[0].asset), the only population where amount/1e6 is a USD price',
      asset: modalAsset,
      network: scopeNetwork,
      count: prices.length,
      scope_share: shareOf(prices.length, fetchedTotal),
      excluded_other_asset: priceOtherAsset,
      unparseable: priceUnparseable,
      min: prices.length ? round(prices[0]) : null,
      p10: prices.length ? round(quantile(prices, 0.1)) : null,
      p50: prices.length ? round(quantile(prices, 0.5)) : null,
      p90: prices.length ? round(quantile(prices, 0.9)) : null,
      max: prices.length ? round(prices[prices.length - 1]) : null,
    },
    price_usd_all_quoted_assets: {
      note:
        'amount/1e6 applied to every parseable amount regardless of asset decimals; the max is a units artifact, not a USD price',
      count: allPrices.length,
      p10: allPrices.length ? round(quantile(allPrices, 0.1)) : null,
      p50: allPrices.length ? round(quantile(allPrices, 0.5)) : null,
      p90: allPrices.length ? round(quantile(allPrices, 0.9)) : null,
      max: allPrices.length ? round(allPrices[allPrices.length - 1]) : null,
    },
    missing_description: { count: missingDescription, share: shareOf(missingDescription, fetchedTotal) },
    description_len_lt_40: { count: shortDescription, share: shareOf(shortDescription, fetchedTotal) },
    no_bazaar_extension: { count: noBazaar, share: shareOf(noBazaar, fetchedTotal) },
    no_input_example: { count: noInputExample, share: shareOf(noInputExample, fetchedTotal) },
    no_concrete_request_example: {
      count: noConcreteInput,
      share: shareOf(noConcreteInput, fetchedTotal),
      note: 'bazaar input declares neither a body nor query params (request shape is only method/type)',
    },
    absent_quality_block: { count: absentQuality, share: shareOf(absentQuality, fetchedTotal) },
    quality_block_without_call_counts: {
      count: qualityWithoutCallCounts,
      share: shareOf(qualityWithoutCallCounts, fetchedTotal),
    },
    no_accepts: { count: noAccepts, share: shareOf(noAccepts, fetchedTotal) },
    zero_calls_30d: { count: zeroCalls, share: shareOf(zeroCalls, fetchedTotal) },
    zero_payers_30d: { count: zeroPayers, share: shareOf(zeroPayers, fetchedTotal) },
    calls_30d_total: callsTotal,
    last_updated_age_days: {
      median: ages.length ? round(quantile(ages, 0.5), 3) : null,
      p90: ages.length ? round(quantile(ages, 0.9), 3) : null,
      missing: ageMissing,
    },
    top_domains_by_calls: topDomains,
    top1pct_domain_call_share: {
      domains: topOnePercentCount,
      domains_total: uniqueDomains,
      calls: topOnePercentCalls,
      calls_total: callsTotal,
      share: shareOf(topOnePercentCalls, callsTotal),
    },
  };

  // ---- write artifacts (never overwrite an earlier dated snapshot)
  const stamp = new Date(nowMs).toISOString().slice(11, 19).replace(/:/g, '');
  const exists = async (candidate) => {
    try {
      await access(path.join(options.out, candidate));
      return true;
    } catch {
      return false;
    }
  };
  let stem = snapshotDate;
  if ((await exists(stem + '.summary.json')) || (await exists(stem + '.resources.csv'))) {
    stem = snapshotDate + '-' + stamp;
  }
  let suffix = 1;
  while ((await exists(stem + '.summary.json')) || (await exists(stem + '.resources.csv'))) {
    stem = snapshotDate + '-' + stamp + '-' + suffix;
    suffix += 1;
  }

  const summaryPath = path.join(options.out, stem + '.summary.json');
  const csvPath = path.join(options.out, stem + '.resources.csv');

  const csvHeader = [
    'resource',
    'domain',
    'price_usdc',
    'network',
    'scheme',
    'has_description',
    'description_len',
    'has_bazaar',
    'has_input_example',
    'calls_30d',
    'payers_30d',
    'last_called_at',
    'last_updated',
  ];
  const csvLines = [csvHeader.join(',')];
  for (const r of records) {
    csvLines.push(
      [
        csvField(r.resource),
        csvField(r.domain),
        r.price_usd === null ? '' : csvField(round(r.price_usd, 6)),
        csvField(r.network),
        csvField(r.scheme),
        csvField(r.has_description),
        csvField(r.description_len),
        csvField(r.has_bazaar),
        csvField(r.has_input_example),
        csvField(r.calls_30d),
        csvField(r.payers_30d),
        csvField(r.last_called_at),
        csvField(r.last_updated),
      ].join(','),
    );
  }

  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  await writeFile(csvPath, csvLines.join('\n') + '\n', 'utf8');

  // ---- stdout table
  const out = [];
  const pct = (n) => ((n / fetchedTotal) * 100).toFixed(2) + '%';
  const row = (label, value, extra) =>
    out.push('  ' + label.padEnd(41) + ' ' + String(value).padStart(10) + '  ' + (extra || ''));

  out.push('');
  out.push('x402 Bazaar census - ' + snapshotDate);
  out.push(
    '  ' + fetchedTotal.toLocaleString('en-US') + ' items over ' + pagesFetched + ' page(s)' +
      ' in ' + (elapsedMs / 1000).toFixed(1) + 's' +
      (apiTotalAtStart !== null ? '  (api total ' + apiTotalAtStart + '->' + apiTotalAtEnd + ')' : '') +
      (stoppedEarly ? '  [PARTIAL: --max-pages]' : ''),
  );
  out.push('');
  out.push('  ' + 'metric'.padEnd(41) + ' ' + 'count'.padStart(10) + '   share');
  out.push('  ' + '-'.repeat(41) + ' ' + '-'.repeat(10) + '   -----');
  row('resources fetched', fetchedTotal.toLocaleString('en-US'));
  row('unique resources', uniqueResources.toLocaleString('en-US'));
  row('duplicate resource URLs', duplicateResourceUrls.toLocaleString('en-US'));
  row('unique domains', uniqueDomains.toLocaleString('en-US'));
  row('missing description', missingDescription.toLocaleString('en-US'), pct(missingDescription));
  row('description < 40 chars', shortDescription.toLocaleString('en-US'), pct(shortDescription));
  row('no bazaar extension', noBazaar.toLocaleString('en-US'), pct(noBazaar));
  row('no input example', noInputExample.toLocaleString('en-US'), pct(noInputExample));
  row('no concrete request example', noConcreteInput.toLocaleString('en-US'), pct(noConcreteInput));
  row('absent quality block', absentQuality.toLocaleString('en-US'), pct(absentQuality));
  row('quality w/o call counts', qualityWithoutCallCounts.toLocaleString('en-US'), pct(qualityWithoutCallCounts));
  row('zero 30d calls', zeroCalls.toLocaleString('en-US'), pct(zeroCalls));
  row('zero 30d payers', zeroPayers.toLocaleString('en-US'), pct(zeroPayers));
  out.push('');
  out.push(
    '  price USD (Base-USDC scope)  p10 ' + formatUsd(summary.price_usd.p10) +
      '  p50 ' + formatUsd(summary.price_usd.p50) + '  p90 ' + formatUsd(summary.price_usd.p90) +
      '  max ' + formatUsd(summary.price_usd.max) +
      '  (n=' + summary.price_usd.count.toLocaleString('en-US') +
      ', other-asset=' + priceOtherAsset.toLocaleString('en-US') +
      ', unparseable=' + priceUnparseable.toLocaleString('en-US') + ')',
  );
  out.push(
    '  price USD (all assets, naive)  p10 ' + formatUsd(summary.price_usd_all_quoted_assets.p10) +
      '  p50 ' + formatUsd(summary.price_usd_all_quoted_assets.p50) +
      '  p90 ' + formatUsd(summary.price_usd_all_quoted_assets.p90) +
      '  max ' + formatUsd(summary.price_usd_all_quoted_assets.max) + '  <- max is a units artifact',
  );
  out.push(
    '  lastUpdated age: median ' + summary.last_updated_age_days.median + 'd' +
      '  p90 ' + summary.last_updated_age_days.p90 + 'd' +
      '  (missing=' + ageMissing.toLocaleString('en-US') + ')',
  );
  out.push('  30d calls total: ' + callsTotal.toLocaleString('en-US'));
  out.push(
    '  top ' + summary.top1pct_domain_call_share.domains + ' of ' + uniqueDomains + ' domains ' +
      'capture ' + ((summary.top1pct_domain_call_share.share || 0) * 100).toFixed(2) + '% of calls',
  );
  out.push('');
  out.push('  top domains by 30d calls:');
  for (const d of topDomains.slice(0, 5)) {
    out.push(
      '    ' + d.domain.padEnd(46) + ' ' + String(d.calls_30d).padStart(11) + '  ' +
        ((d.share_of_calls || 0) * 100).toFixed(2) + '%',
    );
  }
  out.push('');
  out.push('  summary: ' + summaryPath);
  out.push('  csv:     ' + csvPath);
  out.push('');

  process.stdout.write(out.join('\n') + '\n');
}

main().catch((err) => {
  process.stderr.write('unexpected failure: ' + (err && err.stack ? err.stack : err) + '\n');
  process.exit(1);
});
