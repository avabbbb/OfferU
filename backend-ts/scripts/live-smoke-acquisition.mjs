#!/usr/bin/env node
// Live upstream smoke test for Module B job acquisition (B13).
//
// Usage (manual only; real network requests, never part of unit tests):
//   OFFERU_LIVE_SMOKE=1 npx tsx backend-ts/scripts/live-smoke-acquisition.mjs
//
// Hard pass/fail thresholds (exit code 0 iff every threshold passes):
//   - Shixiseng: PUA residual == 0% and >= 5 full-JD jobs, no font_decode_failed drops.
//   - Beisen: Duty/Require non-empty >= 95%, LocNames non-empty >= 90%,
//             >= 10 raw rows / >= 5 adapter jobs across 2 verified tenants.
//   - Public ATS (Feishu, Moka, 6 overseas ATSs): empty-JD rate == 0% with
//             >= 5 total jobs across >= 2 companies per multi-tenant source.
//
// The script prints a structured JSON summary to stdout and never lowers a
// threshold on failure.

import { AtsAdapter } from "../src/routes/companion/acquisition/adapters/ats.ts";
import { BeisenAdapter, BEISEN_DISPLAY_FIELDS } from "../src/routes/companion/acquisition/adapters/beisen.ts";
import { FeishuAdapter } from "../src/routes/companion/acquisition/adapters/feishu.ts";
import { MokaAdapter } from "../src/routes/companion/acquisition/adapters/moka.ts";
import { sharedBrowserPool } from "../src/routes/companion/acquisition/browser/pool.ts";
import { INDUSTRY_DIRECTORY } from "../src/routes/companion/acquisition/catalogs/industry-directory.ts";
import { hasPuaChar } from "../src/routes/companion/acquisition/woff-decoder.ts";
import { ShixisengFetcher } from "../src/routes/companion/shixiseng.ts";

const THRESHOLDS = Object.freeze({
  shixiseng: Object.freeze({
    min_full_jd_jobs: 5,
    max_pua_residual_rate: 0,
    require_no_font_decode_failed: true,
  }),
  beisen: Object.freeze({
    min_raw_rows: 10,
    min_adapter_items: 5,
    duty_nonempty_rate_min: 0.95,
    require_nonempty_rate_min: 0.95,
    duty_require_nonempty_rate_min: 0.95,
    locnames_nonempty_rate_min: 0.90,
  }),
  public_ats: Object.freeze({
    min_jobs_per_source: 5,
    min_companies_per_source: 2,
    max_empty_jd_rate: 0,
    min_jd_chars: 15,
  }),
});

const SHIXISENG_KEYWORDS = ["AI", "产品经理"];
const SHIXISENG_MAX_RESULTS = 6;
const PUBLIC_ATS_MAX_RESULTS = 8;

function errorMessage(cause) {
  return cause instanceof Error ? cause.message : String(cause);
}

function runCtx() {
  const now = new Date();
  return {
    actor: "live-smoke",
    now: now.toISOString(),
    today: now.toISOString().slice(0, 10),
  };
}

function nonEmptyField(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => nonEmptyField(item));
  return false;
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0;
}

function directoryEntries(sourceId, keys) {
  const entries = [];
  for (const key of keys) {
    const entry = INDUSTRY_DIRECTORY.find((item) => item.source_id === sourceId && item.key === key);
    if (!entry) throw new Error(`未在已核验目录找到租户 ${sourceId}:${key}`);
    if (entry.verified !== true || !entry.last_verified_at) {
      throw new Error(`目录租户缺少核验日期 ${sourceId}:${key}`);
    }
    entries.push(entry);
  }
  return entries;
}

function atsTenantsFrom(entries) {
  return entries.map((entry) => {
    const tenant = {
      platform: entry.source_id,
      slug: entry.slug,
      name: entry.name,
    };
    if (entry.host) tenant.host = entry.host;
    if (entry.site) tenant.site = entry.site;
    if (entry.region) tenant.region = entry.region;
    return tenant;
  });
}

async function checkShixiseng() {
  const started = Date.now();
  let items = [];
  let warnings = [];
  let status = "completed";
  let error = "";
  try {
    const fetcher = new ShixisengFetcher({
      totalTimeoutMs: 120_000,
      requestTimeoutMs: 20_000,
    });
    items = await fetcher.fetch({
      keywords: SHIXISENG_KEYWORDS,
      location: "",
      max_results: SHIXISENG_MAX_RESULTS,
    }, {});
    warnings = Array.isArray(fetcher.lastWarnings) ? [...fetcher.lastWarnings] : [];
    status = fetcher.lastStatus || "completed";
  } catch (cause) {
    error = errorMessage(cause);
  }

  const jobs = Array.isArray(items) ? items.length : 0;
  let puaResidual = 0;
  let fullJd = 0;
  for (const item of items) {
    const fields = [
      item?.title,
      item?.company,
      item?.location,
      item?.salary,
      item?.jd,
      item?.employment_type,
      ...(Array.isArray(item?.tags) ? item.tags : []),
    ];
    if (fields.some((value) => typeof value === "string" && hasPuaChar(value))) puaResidual += 1;
    if (typeof item?.jd === "string" && item.jd.trim().length >= THRESHOLDS.public_ats.min_jd_chars) {
      fullJd += 1;
    }
  }
  const puaResidualRate = ratio(puaResidual, jobs);
  const fontDecodeWarnings = warnings.filter((warning) => String(warning).includes("font_decode_failed"));

  const failures = [];
  if (error) failures.push(`shixiseng.error:${error}`);
  if (fullJd < THRESHOLDS.shixiseng.min_full_jd_jobs) {
    failures.push(`shixiseng.full_jd ${fullJd} < ${THRESHOLDS.shixiseng.min_full_jd_jobs}`);
  }
  if (puaResidualRate > THRESHOLDS.shixiseng.max_pua_residual_rate) {
    failures.push(`shixiseng.pua_residual_rate ${puaResidualRate} > ${THRESHOLDS.shixiseng.max_pua_residual_rate}`);
  }
  if (THRESHOLDS.shixiseng.require_no_font_decode_failed && fontDecodeWarnings.length > 0) {
    failures.push(`shixiseng.font_decode_failed ${fontDecodeWarnings.length} > 0`);
  }

  return {
    pass: failures.length === 0,
    keywords: SHIXISENG_KEYWORDS,
    requested_max_results: SHIXISENG_MAX_RESULTS,
    jobs,
    full_jd: fullJd,
    pua_residual: puaResidual,
    pua_residual_rate: puaResidualRate,
    font_decode_failed: fontDecodeWarnings.length,
    status,
    warnings,
    duration_ms: Date.now() - started,
    ...(error ? { error } : {}),
    failures,
  };
}

const BEISEN_KEYS = ["haige", "cnnc"];

async function checkBeisen() {
  const started = Date.now();
  const entries = directoryEntries("beisen", BEISEN_KEYS);
  const tenants = entries.map((entry) => ({ slug: entry.slug, name: entry.name }));
  const rawRows = [];
  const requestBodies = [];
  let items = [];
  let warnings = [];
  let status = "completed";
  let error = "";

  try {
    const recordingFetch = async (url, init) => {
      try {
        const body = JSON.parse(String(init?.body ?? "{}"));
        requestBodies.push(body);
      } catch {
        // Non-JSON request body is ignored for metrics; adapter still sees it.
      }
      const response = await fetch(url, init);
      try {
        const cloned = response.clone();
        const payload = await cloned.json();
        if (Array.isArray(payload?.Data)) rawRows.push(...payload.Data);
      } catch {
        // Error/non-JSON response; adapter handles retry/failure.
      }
      return response;
    };
    const adapter = new BeisenAdapter({
      tenants,
      fetch: recordingFetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 100,
      requestTimeoutMs: 30_000,
    });
    const result = await adapter.fetch({
      keywords: [],
      location: "",
      max_results: 12,
      hire_type: "any",
      cursor: null,
    }, runCtx());
    items = Array.isArray(result.items) ? result.items : [];
    warnings = Array.isArray(result.warnings) ? result.warnings : [];
    status = result.status;
    if (result.error) error = result.error;
  } catch (cause) {
    error = errorMessage(cause);
  }

  const rows = rawRows.length;
  const dutyNonEmpty = rawRows.filter((row) => nonEmptyField(row?.Duty)).length;
  const requireNonEmpty = rawRows.filter((row) => nonEmptyField(row?.Require)).length;
  const bothNonEmpty = rawRows.filter((row) => nonEmptyField(row?.Duty) && nonEmptyField(row?.Require)).length;
  const locNamesNonEmpty = rawRows.filter((row) => nonEmptyField(row?.LocNames)).length;
  const dutyRate = ratio(dutyNonEmpty, rows);
  const requireRate = ratio(requireNonEmpty, rows);
  const bothRate = ratio(bothNonEmpty, rows);
  const locNamesRate = ratio(locNamesNonEmpty, rows);

  const adapterJobs = items.length;
  const adapterFullJd = items.filter((item) => typeof item?.jd === "string" && item.jd.trim().length >= 15).length;
  const adapterEmptyJd = adapterJobs - adapterFullJd;
  const missingDisplayFields = requestBodies.filter((body) => (
    !Array.isArray(body.DisplayFields)
    || BEISEN_DISPLAY_FIELDS.some((field) => !body.DisplayFields.includes(field))
  )).length;
  const displayFieldsOk = requestBodies.length > 0 && missingDisplayFields === 0;

  const failures = [];
  if (error) failures.push(`beisen.error:${error}`);
  if (!displayFieldsOk) failures.push(`beisen.display_fields requests=${requestBodies.length} missing=${missingDisplayFields}`);
  if (rows < THRESHOLDS.beisen.min_raw_rows) {
    failures.push(`beisen.rows ${rows} < ${THRESHOLDS.beisen.min_raw_rows}`);
  }
  if (dutyRate < THRESHOLDS.beisen.duty_nonempty_rate_min) {
    failures.push(`beisen.duty_nonempty_rate ${dutyRate} < ${THRESHOLDS.beisen.duty_nonempty_rate_min}`);
  }
  if (requireRate < THRESHOLDS.beisen.require_nonempty_rate_min) {
    failures.push(`beisen.require_nonempty_rate ${requireRate} < ${THRESHOLDS.beisen.require_nonempty_rate_min}`);
  }
  if (bothRate < THRESHOLDS.beisen.duty_require_nonempty_rate_min) {
    failures.push(`beisen.duty_require_nonempty_rate ${bothRate} < ${THRESHOLDS.beisen.duty_require_nonempty_rate_min}`);
  }
  if (locNamesRate < THRESHOLDS.beisen.locnames_nonempty_rate_min) {
    failures.push(`beisen.locnames_nonempty_rate ${locNamesRate} < ${THRESHOLDS.beisen.locnames_nonempty_rate_min}`);
  }
  if (adapterJobs < THRESHOLDS.beisen.min_adapter_items) {
    failures.push(`beisen.adapter_items ${adapterJobs} < ${THRESHOLDS.beisen.min_adapter_items}`);
  }
  if (adapterEmptyJd > 0) failures.push(`beisen.adapter_empty_jd ${adapterEmptyJd} > 0`);

  return {
    pass: failures.length === 0,
    tenants: entries.map((entry) => entry.slug),
    requests: requestBodies.length,
    display_fields_ok: displayFieldsOk,
    display_fields_requested: Array.isArray(requestBodies[0]?.DisplayFields) ? requestBodies[0].DisplayFields : [],
    rows,
    duty_nonempty: dutyNonEmpty,
    duty_nonempty_rate: dutyRate,
    require_nonempty: requireNonEmpty,
    require_nonempty_rate: requireRate,
    duty_require_nonempty: bothNonEmpty,
    duty_require_nonempty_rate: bothRate,
    locnames_nonempty: locNamesNonEmpty,
    locnames_nonempty_rate: locNamesRate,
    adapter_items: adapterJobs,
    adapter_full_jd: adapterFullJd,
    adapter_empty_jd: adapterEmptyJd,
    status,
    warnings,
    duration_ms: Date.now() - started,
    ...(error ? { error } : {}),
    failures,
  };
}

function makeFeishuAdapter(entries) {
  return new FeishuAdapter({
    tenants: entries.map((entry) => ({ slug: entry.slug, name: entry.name })),
    browserPool: sharedBrowserPool(),
    pageSize: 20,
    maxPagesPerTenant: 1,
    requestIntervalMs: 100,
    requestTimeoutMs: 30_000,
  });
}

function makeMokaAdapter(entries) {
  return new MokaAdapter({
    tenants: entries.map((entry) => ({
      org: entry.org,
      siteId: entry.siteId,
      name: entry.name,
      site: entry.site === "campus" ? "campus" : "social",
    })),
    pageSize: 20,
    maxPagesPerTenant: 1,
    requestIntervalMs: 100,
    requestTimeoutMs: 30_000,
  });
}

function makeAtsAdapter(platform, options = {}) {
  return (entries) => new AtsAdapter(platform, {
    tenants: atsTenantsFrom(entries),
    maxPagesPerTenant: 1,
    requestIntervalMs: 100,
    requestTimeoutMs: 30_000,
    ...options,
  });
}

// Every public multi-tenant source has >= 2 verified companies in the catalog
// and must return >= 5 full-JD jobs across >= 2 companies with zero empty JDs.
const PUBLIC_ATS_SOURCES = [
  { source_id: "feishu", keys: ["xiaopeng", "nio"], create: makeFeishuAdapter },
  { source_id: "moka", keys: ["high-flyer/140576", "moonshot/148506"], create: makeMokaAdapter },
  { source_id: "ats_greenhouse", keys: ["discord", "duolingo"], create: makeAtsAdapter("ats_greenhouse") },
  { source_id: "ats_ashby", keys: ["linear", "notion"], create: makeAtsAdapter("ats_ashby") },
  { source_id: "ats_workable", keys: ["huggingface", "joom"], create: makeAtsAdapter("ats_workable") },
  { source_id: "ats_lever", keys: ["15five", "activecampaign"], create: makeAtsAdapter("ats_lever") },
  {
    source_id: "ats_smartrecruiters",
    keys: ["Ubisoft2", "WesternDigital"],
    create: makeAtsAdapter("ats_smartrecruiters", { pageSize: 20 }),
  },
  {
    source_id: "ats_workday",
    keys: ["salesforce:External_Career_Site", "capitalone:Capital_One"],
    create: makeAtsAdapter("ats_workday", { requestIntervalMs: 150 }),
  },
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function checkPublicSourceOnce(sourceConfig) {
  const started = Date.now();
  const { source_id: sourceId, keys, create } = sourceConfig;
  let items = [];
  let warnings = [];
  let status = "completed";
  let error = "";
  try {
    const entries = directoryEntries(sourceId, keys);
    const adapter = create(entries);
    const result = await adapter.fetch({
      keywords: [],
      location: "",
      max_results: PUBLIC_ATS_MAX_RESULTS,
      hire_type: "any",
      cursor: null,
    }, runCtx());
    items = Array.isArray(result.items) ? result.items : [];
    warnings = Array.isArray(result.warnings) ? result.warnings : [];
    status = result.status;
    if (result.error) error = result.error;
  } catch (cause) {
    error = errorMessage(cause);
  }

  const jobs = items.length;
  const companies = [...new Set(items
    .map((item) => (typeof item?.company === "string" ? item.company.trim() : ""))
    .filter(Boolean))];
  const companyCount = companies.length;
  let emptyJd = 0;
  let minJdLength = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const length = typeof item?.jd === "string" ? item.jd.trim().length : 0;
    if (length < THRESHOLDS.public_ats.min_jd_chars) emptyJd += 1;
    if (length < minJdLength) minJdLength = length;
  }
  const emptyJdRate = jobs > 0 ? emptyJd / jobs : 1;

  const failures = [];
  if (error) failures.push(`public_ats.${sourceId}.error:${error}`);
  if (jobs < THRESHOLDS.public_ats.min_jobs_per_source) {
    failures.push(`public_ats.${sourceId}.jobs ${jobs} < ${THRESHOLDS.public_ats.min_jobs_per_source}`);
  }
  if (companyCount < THRESHOLDS.public_ats.min_companies_per_source) {
    failures.push(`public_ats.${sourceId}.companies ${companyCount} < ${THRESHOLDS.public_ats.min_companies_per_source}`);
  }
  if (emptyJd > 0 || emptyJdRate > THRESHOLDS.public_ats.max_empty_jd_rate) {
    failures.push(`public_ats.${sourceId}.empty_jd_rate ${emptyJdRate} (${emptyJd}/${jobs}) > ${THRESHOLDS.public_ats.max_empty_jd_rate}`);
  }

  return {
    pass: failures.length === 0,
    catalog_keys: keys,
    catalog_verified_at: keys.map((key) => (
      INDUSTRY_DIRECTORY.find((entry) => entry.source_id === sourceId && entry.key === key)?.last_verified_at || ""
    )),
    companies,
    company_count: companyCount,
    jobs,
    full_jd: jobs - emptyJd,
    empty_jd: emptyJd,
    empty_jd_rate: emptyJdRate,
    min_jd_length: jobs > 0 ? minJdLength : 0,
    status,
    warnings,
    duration_ms: Date.now() - started,
    ...(error ? { error } : {}),
    failures,
  };
}

async function checkPublicSource(sourceConfig) {
  // Retry once on transient yield/network failures (same hard thresholds);
  // threshold quality failures (e.g. empty JD) still fail on the final attempt.
  let result = await checkPublicSourceOnce(sourceConfig);
  if (!result.pass && result.empty_jd === 0) {
    await delay(500);
    const retry = await checkPublicSourceOnce(sourceConfig);
    result = {
      ...retry,
      attempts: 2,
      first_attempt_failures: result.failures,
    };
  } else {
    result = { ...result, attempts: 1 };
  }
  return result;
}

async function main() {
  if (process.env.OFFERU_LIVE_SMOKE !== "1") {
    console.log(JSON.stringify({
      ok: false,
      error: "OFFERU_LIVE_SMOKE=1 required",
      hint: "OFFERU_LIVE_SMOKE=1 npx tsx backend-ts/scripts/live-smoke-acquisition.mjs",
    }, null, 2));
    process.exitCode = 2;
    return;
  }

  const pool = sharedBrowserPool();
  let shixiseng;
  let beisen;
  const platforms = {};
  try {
    try {
      shixiseng = await checkShixiseng();
    } catch (cause) {
      shixiseng = { pass: false, failures: [`shixiseng.fatal:${errorMessage(cause)}`] };
    }
    try {
      beisen = await checkBeisen();
    } catch (cause) {
      beisen = { pass: false, failures: [`beisen.fatal:${errorMessage(cause)}`] };
    }
    for (const source of PUBLIC_ATS_SOURCES) {
      platforms[source.source_id] = await checkPublicSource(source);
    }
  } finally {
    await pool.close().catch(() => undefined);
  }

  const publicFailures = Object.values(platforms).flatMap((entry) => entry.failures ?? []);
  const publicAts = {
    pass: publicFailures.length === 0 && Object.values(platforms).every((entry) => entry.pass === true),
    platforms,
    failures: publicFailures,
  };
  const failures = [
    ...(shixiseng.failures ?? []),
    ...(beisen.failures ?? []),
    ...publicFailures,
  ];
  const ok = failures.length === 0
    && shixiseng.pass === true
    && beisen.pass === true
    && publicAts.pass === true;

  const report = {
    ok,
    exit_code: ok ? 0 : 1,
    generated_at: new Date().toISOString(),
    catalog: {
      entries: INDUSTRY_DIRECTORY.length,
      verified_dates: [...new Set(INDUSTRY_DIRECTORY.map((entry) => entry.last_verified_at))],
      provenance: "public careers page live probe (curated industry directory)",
    },
    thresholds: THRESHOLDS,
    checks: {
      shixiseng,
      beisen,
      public_ats: publicAts,
    },
    failures,
  };
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = ok ? 0 : 1;
}

main().catch((cause) => {
  console.log(JSON.stringify({
    ok: false,
    exit_code: 1,
    generated_at: new Date().toISOString(),
    failures: [`fatal:${errorMessage(cause)}`],
  }, null, 2));
  process.exitCode = 1;
});
