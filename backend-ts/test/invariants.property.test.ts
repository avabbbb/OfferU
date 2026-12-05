// Property tests for invariants that used to live only as prose (AGENTS.md, the retired
// .agents/skills/statemachine-* notes) or as one-off regression cases.
//
// Each property names the bug class it replays. fast-check prints the seed and the
// shrunk counterexample on failure; rerun with FC_SEED / FC_PATH to replay it.

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { JOB_FROZEN, JOB_ORDER, jobUrlKey, mergeSavedJob, statusMoveError, todayIso, type JobStatus } from "@offeru/core";

import { callTool } from "../src/tools";
import { SqliteCoreStore } from "../src/store";

const RUNS = { numRuns: Number(process.env.FC_RUNS ?? 200), seed: process.env.FC_SEED ? Number(process.env.FC_SEED) : undefined };

// ---------------------------------------------------------------------------
// jobUrlKey — bug class: 00cfc96d / b7a29218 (米哈游 #/position/<id> 被判成同一个岗位),
// BOSS lid/securityId 每次不同导致重复存岗。
// ---------------------------------------------------------------------------

const seg = fc.stringMatching(/^[a-z0-9]{1,8}$/);
const host = fc.tuple(seg, fc.constantFrom("com", "cn", "net")).map(([a, b]) => `${a}.${b}`);
const path = fc.array(seg, { minLength: 0, maxLength: 3 }).map((p) => (p.length ? `/${p.join("/")}` : ""));
const realParams = fc.uniqueArray(fc.tuple(fc.constantFrom("id", "pid", "job", "page", "lang"), seg), {
  maxLength: 3,
  selector: ([k]) => k,
});
const trackingParams = fc.array(
  fc.tuple(fc.constantFrom("utm_source", "utm_campaign", "lid", "securityId", "ka", "spm", "from", "share", "sessionid", "xsec_token"), seg),
  { maxLength: 3 },
);

function build(h: string, p: string, params: [string, string][], hash = ""): string {
  const q = params.map(([k, v]) => `${k}=${v}`).join("&");
  return `https://${h}${p}${q ? `?${q}` : ""}${hash}`;
}

describe("jobUrlKey invariants", () => {
  it("tracking params, query order, www., host case, trailing slash and plain anchors never change the key", () => {
    fc.assert(
      fc.property(host, path, realParams, trackingParams, seg, (h, p, real, tracking, anchor) => {
        const base = jobUrlKey(build(h, p, real));
        const noisy = jobUrlKey(build(`WWW.${h.toUpperCase()}`, `${p}/`, [...tracking, ...[...real].reverse()], `#${anchor}`));
        expect(base).not.toBe("");
        expect(noisy).toBe(base);
      }),
      RUNS,
    );
  });

  it("different hash-route job ids never collide (#/ and #!/)", () => {
    fc.assert(
      fc.property(host, fc.constantFrom("#/position/", "#!/job/"), fc.nat(), fc.nat(), (h, prefix, a, b) => {
        fc.pre(a !== b);
        expect(jobUrlKey(`https://${h}/${prefix}${a}`)).not.toBe(jobUrlKey(`https://${h}/${prefix}${b}`));
      }),
      RUNS,
    );
  });

  it("different real query values never collide", () => {
    fc.assert(
      fc.property(host, path, seg, seg, (h, p, a, b) => {
        fc.pre(a !== b);
        expect(jobUrlKey(build(h, p, [["id", a]]))).not.toBe(jobUrlKey(build(h, p, [["id", b]])));
      }),
      RUNS,
    );
  });

  it("is total: any string gives a string and never throws", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.webUrl()), (s) => typeof jobUrlKey(s) === "string"), RUNS);
  });
});

// ---------------------------------------------------------------------------
// statusMoveError — AGENTS.md「回退和改出 offer / rejected / closed 只有用户能做」。
// ---------------------------------------------------------------------------

const ALL_STATUSES: JobStatus[] = [...new Set<JobStatus>([...JOB_ORDER, ...JOB_FROZEN])];
const status = fc.constantFrom(...ALL_STATUSES);

describe("job status invariants (agent moves)", () => {
  it("staying put is always allowed", () => {
    fc.assert(fc.property(status, (s) => statusMoveError(s, s) === null), RUNS);
  });

  it("a frozen status (offer / rejected / closed) can only be left by the user", () => {
    fc.assert(
      fc.property(fc.constantFrom(...JOB_FROZEN), status, (from, to) => {
        fc.pre(from !== to);
        expect(statusMoveError(from, to)).not.toBeNull();
      }),
      RUNS,
    );
  });

  it("the agent never moves a job backwards along the pipeline", () => {
    fc.assert(
      fc.property(fc.constantFrom(...JOB_ORDER), fc.constantFrom(...JOB_ORDER), (from, to) => {
        const backwards = JOB_ORDER.indexOf(to) < JOB_ORDER.indexOf(from);
        const err = statusMoveError(from, to);
        if (backwards) expect(err).not.toBeNull();
        else if (!JOB_FROZEN.includes(from)) expect(err).toBeNull();
      }),
      RUNS,
    );
  });

  it("rejected / closed are always reachable from any non-frozen status (不投了直接生效)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...ALL_STATUSES.filter((s) => !JOB_FROZEN.includes(s))), fc.constantFrom<JobStatus>("rejected", "closed"), (from, to) => {
        expect(statusMoveError(from, to)).toBeNull();
      }),
      RUNS,
    );
  });
});

// ---------------------------------------------------------------------------
// mergeSavedJob — bug class: 重复存同一岗位把已投递的岗位打回 saved、覆盖用户写过的字段。
// ---------------------------------------------------------------------------

const fieldValue = fc.oneof(fc.constant(null), fc.constant(""), fc.string({ maxLength: 12 }), fc.array(seg, { maxLength: 2 }));
const jobJson = fc.dictionary(fc.constantFrom("company", "title", "city", "jd", "tags", "salary", "status", "applied_at"), fieldValue);

const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

describe("mergeSavedJob invariants", () => {
  it("never touches status / applied_at", () => {
    fc.assert(
      fc.property(jobJson, jobJson, (existing, incoming) => {
        const patch = mergeSavedJob(existing, incoming);
        expect(patch).not.toHaveProperty("status");
        expect(patch).not.toHaveProperty("applied_at");
      }),
      RUNS,
    );
  });

  it("never blanks a field and only overwrites a filled one with a longer JD or new tags", () => {
    fc.assert(
      fc.property(jobJson, jobJson, (existing, incoming) => {
        const patch = mergeSavedJob(existing, incoming);
        for (const [k, v] of Object.entries(patch)) {
          expect(empty(v)).toBe(false);
          if (!empty(existing[k])) {
            const allowed = (k === "jd" && String(v).length > String(existing[k]).length) || k === "tags" || k === "auto_tags";
            expect(allowed, `overwrote ${k}`).toBe(true);
          }
        }
      }),
      RUNS,
    );
  });

  it("is idempotent: merging the same save twice changes nothing the second time", () => {
    fc.assert(
      fc.property(jobJson, jobJson, (existing, incoming) => {
        const once = { ...existing, ...mergeSavedJob(existing, incoming) };
        expect(mergeSavedJob(once, incoming)).toEqual({});
      }),
      RUNS,
    );
  });
});

// ---------------------------------------------------------------------------
// todayIso — bug class: 617bf153 / 6d801a90（「今天」跟着进程 UTC 走）。
// ---------------------------------------------------------------------------

const zones = fc.constantFrom("Asia/Shanghai", "UTC", "America/Los_Angeles", "Pacific/Kiritimati", "Pacific/Pago_Pago", "Asia/Kolkata", "Europe/London");

describe("todayIso invariants", () => {
  it("equals the calendar date a wall clock in that zone shows, for any instant", () => {
    fc.assert(
      fc.property(fc.date({ min: new Date("2000-01-01T00:00:00Z"), max: new Date("2100-01-01T00:00:00Z"), noInvalidDate: true }), zones, (d, tz) => {
        const expected = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
        expect(todayIso(d, tz)).toBe(expected);
      }),
      RUNS,
    );
  });

  it("never depends on the process time zone", () => {
    fc.assert(
      fc.property(fc.date({ min: new Date("2020-01-01T00:00:00Z"), max: new Date("2030-01-01T00:00:00Z"), noInvalidDate: true }), (d) => {
        expect(todayIso(d, "Asia/Shanghai")).toBe(todayIso(new Date(d.getTime()), "Asia/Shanghai"));
        // Shanghai has no DST: the date is always the UTC date of (instant + 8h).
        expect(todayIso(d, "Asia/Shanghai")).toBe(new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10));
      }),
      RUNS,
    );
  });
});

// ---------------------------------------------------------------------------
// change / undo — invariants from the retired statemachine-change-undo note:
//   * a change is undone at most once (undone is terminal, no redo);
//   * undo goes newest → oldest; undoing every change newest-first restores the initial state;
//   * delete then undo puts the record back under its original id.
// Model-based: random save / update / delete sequences against the real core on SQLite.
// ---------------------------------------------------------------------------

type Op = { kind: "create"; city: string } | { kind: "update"; slot: number; city: string } | { kind: "delete"; slot: number };
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("create" as const), city: seg }),
  fc.record({ kind: fc.constant("update" as const), slot: fc.nat(3), city: seg }),
  fc.record({ kind: fc.constant("delete" as const), slot: fc.nat(3) }),
);

let store: SqliteCoreStore | null = null;
afterEach(() => {
  store?.close();
  store = null;
});

async function snapshot(s: SqliteCoreStore): Promise<string> {
  const res = (await callTool("list", { type: "job" }, s, "你")) as { items?: Array<Record<string, unknown>>; records?: Array<Record<string, unknown>> };
  const rows = (res.items ?? res.records ?? []).map((r) => ({ id: r.id, company: r.company, title: r.title, city: r.city ?? null }));
  return JSON.stringify(rows.sort((a, b) => Number(a.id) - Number(b.id)));
}

describe("change / undo model", () => {
  it("undoing every change newest-first restores the initial state; each change undoes at most once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 12 }), async (ops) => {
        store?.close();
        store = new SqliteCoreStore(":memory:");
        const s = store;
        await callTool("save", { type: "job", data: { company: "基线", title: "不动" } }, s, "你");
        const initial = await snapshot(s);
        expect(initial).toContain("基线"); // guard against a vacuously passing snapshot

        const live: number[] = [];
        const changeIds = new Set<number>();
        let n = 0;
        for (const o of ops) {
          if (o.kind === "create") {
            n += 1;
            const r = (await callTool("save", { type: "job", data: { company: `公司${n}`, title: `岗位${n}`, city: o.city } }, s, "你")) as {
              record: { id: number };
              change_id: number | null;
            };
            live.push(r.record.id);
            if (r.change_id) changeIds.add(r.change_id);
          } else if (live.length) {
            const id = live[o.slot % live.length];
            if (o.kind === "update") {
              const r = (await callTool("save", { type: "job", id, data: { city: o.city } }, s, "你")) as { change_id: number | null };
              if (r.change_id) changeIds.add(r.change_id);
            } else {
              const r = (await callTool("delete", { type: "job", id }, s, "你")) as { change_id: number };
              changeIds.add(r.change_id);
              live.splice(live.indexOf(id), 1);
            }
          }
        }

        const newestFirst = [...changeIds].sort((a, b) => b - a);
        for (const id of newestFirst) await callTool("undo", { change_id: id }, s, "你");
        expect(await snapshot(s)).toBe(initial);

        for (const id of newestFirst) {
          await expect(callTool("undo", { change_id: id }, s, "你")).rejects.toThrow();
        }
      }),
      { ...RUNS, numRuns: Math.min(RUNS.numRuns, 60) },
    );
  });

  it("undoing an older change while a newer one on the same record is live is refused", async () => {
    store = new SqliteCoreStore(":memory:");
    const s = store;
    const created = (await callTool("save", { type: "job", data: { company: "甲", title: "乙" } }, s, "你")) as { record: { id: number }; change_id: number };
    const removed = (await callTool("delete", { type: "job", id: created.record.id }, s, "你")) as { change_id: number };
    await expect(callTool("undo", { change_id: created.change_id }, s, "你")).rejects.toThrow();
    await callTool("undo", { change_id: removed.change_id }, s, "你");
    const back = (await callTool("get", { type: "job", id: created.record.id }, s, "你")) as { record: { id: number } };
    expect(back.record.id).toBe(created.record.id);
  });
});
