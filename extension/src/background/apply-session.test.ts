import { describe, expect, it } from "vitest";

import {
  advanceApplySessionStep,
  APPLY_SESSION_STORAGE_KEY,
  APPLY_SESSION_TTL_MS,
  clearApplySession,
  createApplySession,
  getApplySessionForTab,
  listApplySessions,
  resolveResumePdfUrl,
  rootHostOf,
  type ApplySessionStore,
} from "./apply-session.js";

function memoryStore(): ApplySessionStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key) { return data.get(key); },
    async set(key, value) { data.set(key, value); },
    async remove(key) { data.delete(key); },
  };
}

const INPUT = {
  job_id: 7,
  company: "示例科技",
  title: "AI 产品实习生",
  url: "https://jobs.example.com/apply/7",
  resume_id: 31,
  resume_title: "简历 · 示例科技",
  resume_pdf_url: "/api/resume/31/pdf",
};

describe("apply sessions", () => {
  it("stores the apply context keyed by tab with a 30 minute TTL and resolved PDF url", async () => {
    const store = memoryStore();
    const now = 1_000_000;
    const created = await createApplySession(INPUT, {
      store,
      tabId: 12,
      now,
      serverUrl: "http://127.0.0.1:18818",
      sessionId: "apply-test",
    });
    expect(created.tabId).toBe(12);
    expect(created.rootHost).toBe("example.com");
    expect(created.session).toEqual({
      sessionId: "apply-test",
      job_id: 7,
      company: "示例科技",
      title: "AI 产品实习生",
      url: "https://jobs.example.com/apply/7",
      resume_id: 31,
      resume_title: "简历 · 示例科技",
      resume_pdf_url: "http://127.0.0.1:18818/api/resume/31/pdf",
      stepCount: 1,
      createdAt: now,
      expiresAt: now + APPLY_SESSION_TTL_MS,
    });
    expect(APPLY_SESSION_TTL_MS).toBe(30 * 60 * 1000);
    expect(store.data.has(APPLY_SESSION_STORAGE_KEY)).toBe(true);

    const got = await getApplySessionForTab({ store, tabId: 12, url: "https://sso.example.com/login", now: now + 5_000 });
    expect(got?.job_id).toBe(7);
    expect(got?.resume_pdf_url).toBe("http://127.0.0.1:18818/api/resume/31/pdf");
  });

  it("survives SSO redirects on the same tab and expires after 30 minutes", async () => {
    const store = memoryStore();
    const now = 2_000_000;
    await createApplySession(INPUT, { store, tabId: 20, now, sessionId: "s1" });
    const afterSso = await getApplySessionForTab({
      store,
      tabId: 20,
      url: "https://company.wd5.myworkdayjobs.com/en-US/apply",
      now: now + 60_000,
    });
    expect(afterSso?.sessionId).toBe("s1");
    const expired = await getApplySessionForTab({
      store,
      tabId: 20,
      url: "https://company.wd5.myworkdayjobs.com/en-US/apply",
      now: now + APPLY_SESSION_TTL_MS + 1,
    });
    expect(expired).toBeNull();
    expect(store.data.has(APPLY_SESSION_STORAGE_KEY)).toBe(false);
  });

  it("falls back to rootHost for newly spawned child tabs and binds them", async () => {
    const store = memoryStore();
    const now = 3_000_000;
    await createApplySession(INPUT, { store, tabId: 30, now, sessionId: "parent" });
    const child = await getApplySessionForTab({
      store,
      tabId: 31,
      url: "https://careers.example.com/apply/step-2",
      now: now + 1_000,
    });
    expect(child?.sessionId).toBe("parent");
    // The child now has its own binding even if the parent tab navigates elsewhere.
    const rebound = await getApplySessionForTab({ store, tabId: 31, url: "https://unrelated.test/", now: now + 2_000 });
    expect(rebound?.sessionId).toBe("parent");
    expect(await getApplySessionForTab({ store, tabId: 99, url: "https://other.test/", now: now + 3_000 })).toBeNull();
  });

  it("does not leak sessions across unrelated hosts and survives non-HTTPS urls gracefully", async () => {
    const store = memoryStore();
    await createApplySession({ ...INPUT, url: "not a url" }, { store, tabId: 40, now: 4_000_000 });
    expect(await getApplySessionForTab({ store, tabId: 41, url: "https://evil.test/", now: 4_000_100 })).toBeNull();
    expect(rootHostOf("https://jobs.example.co.uk/apply")).toBe("example.co.uk");
    expect(resolveResumePdfUrl("/api/resume/1/pdf", "http://127.0.0.1:8766/")).toBe("http://127.0.0.1:8766/api/resume/1/pdf");
    expect(resolveResumePdfUrl("https://cdn.test/a.pdf", "http://127.0.0.1:8766")).toBe("https://cdn.test/a.pdf");
    expect(resolveResumePdfUrl(null, "http://127.0.0.1:8766")).toBeNull();
  });

  it("advances the multi-step counter and clears the session on receipt", async () => {
    const store = memoryStore();
    const now = 5_000_000;
    await createApplySession(INPUT, { store, tabId: 50, now, sessionId: "steps" });
    const second = await advanceApplySessionStep({ store, tabId: 50, url: "https://jobs.example.com/apply/step2", now: now + 1_000 });
    expect(second?.stepCount).toBe(2);
    const third = await advanceApplySessionStep({ store, tabId: 50, url: "https://jobs.example.com/apply/step3", now: now + 2_000 });
    expect(third?.stepCount).toBe(3);
    expect(await clearApplySession(store, 50, now + 3_000)).toBe(true);
    expect(await getApplySessionForTab({ store, tabId: 50, url: "https://jobs.example.com/", now: now + 4_000 })).toBeNull();
    expect(await clearApplySession(store, 50, now + 5_000)).toBe(false);
  });

  it("never reuses a multi-tenant ATS root across different tenants (P1 regression)", async () => {
    const store = memoryStore();
    const now = 7_000_000;
    await createApplySession(
      { ...INPUT, job_id: 70, url: "https://acme.wd5.myworkdayjobs.com/en-US/External/job/1" },
      { store, tabId: 60, now, sessionId: "acme" },
    );
    // Another company on the same ATS root must not inherit acme's context, numbered or openerless.
    expect(await getApplySessionForTab({
      store,
      tabId: 61,
      url: "https://globex.wd1.myworkdayjobs.com/en-US/External/job/2",
      now: now + 1_000,
    })).toBeNull();
    expect(await getApplySessionForTab({
      store,
      tabId: 62,
      openerTabId: 60,
      url: "https://globex.wd1.myworkdayjobs.com/en-US/External/job/2",
      now: now + 2_000,
    })).toBeNull();
    // Same tenant hostname (new tab or opener child) still resolves.
    const sameTenant = await getApplySessionForTab({
      store,
      tabId: 63,
      url: "https://acme.wd5.myworkdayjobs.com/en-US/External/job/1/apply",
      now: now + 3_000,
    });
    expect(sameTenant?.sessionId).toBe("acme");
    expect(sameTenant?.job_id).toBe(70);

    const greenhouseStore = memoryStore();
    await createApplySession(
      { ...INPUT, job_id: 71, url: "https://boards.greenhouse.io/acme/jobs/1" },
      { store: greenhouseStore, tabId: 70, now, sessionId: "gh-acme" },
    );
    expect(await getApplySessionForTab({
      store: greenhouseStore,
      tabId: 71,
      url: "https://boards.greenhouse.io/globex/jobs/2",
      now: now + 1_000,
    })).toBeNull();
  });

  it("keeps the opener binding when an opener-linked child tab resolves the session", async () => {
    const store = memoryStore();
    const now = 8_000_000;
    await createApplySession(INPUT, { store, tabId: 80, now, sessionId: "opener-parent" });
    // Child tab is on another path but same root: openerTabId match binds a copy.
    const child = await getApplySessionForTab({
      store,
      tabId: 81,
      openerTabId: 80,
      url: "https://careers.example.com/apply/step-2",
      now: now + 1_000,
    });
    expect(child?.sessionId).toBe("opener-parent");
    // Original tab keeps its binding even if it navigated to an unrelated host.
    const parent = await getApplySessionForTab({
      store,
      tabId: 80,
      url: "https://unrelated.test/path",
      now: now + 2_000,
    });
    expect(parent?.sessionId).toBe("opener-parent");
    expect((await listApplySessions(store, now + 2_000)).filter((s) => s.sessionId === "opener-parent")).toHaveLength(1);

    // Clearing from either bound tab clears the whole apply session.
    expect(await clearApplySession(store, 81, now + 3_000)).toBe(true);
    expect(await getApplySessionForTab({ store, tabId: 80, url: "https://jobs.example.com/", now: now + 4_000 })).toBeNull();
  });

  it("does not bind ambiguous same-root records to an openerless tab", async () => {
    const store = memoryStore();
    const now = 8_500_000;
    await createApplySession({ ...INPUT, job_id: 81, url: "https://jobs.example.com/apply/1" }, { store, tabId: 82, now, sessionId: "job-a" });
    await createApplySession({ ...INPUT, job_id: 82, url: "https://jobs.example.com/apply/2" }, { store, tabId: 83, now: now + 1, sessionId: "job-b" });
    expect(await getApplySessionForTab({
      store,
      tabId: 84,
      url: "https://careers.example.com/apply/step-2",
      now: now + 2_000,
    })).toBeNull();
  });

  it("keeps at most 20 sessions", async () => {
    const store = memoryStore();
    for (let i = 1; i <= 25; i += 1) {
      await createApplySession({ ...INPUT, job_id: i }, { store, tabId: i, now: 6_000_000 + i * 1000, sessionId: `s${i}` });
    }
    const list = await listApplySessions(store, 6_100_000);
    expect(list).toHaveLength(20);
    expect(list[0].sessionId).toBe("s25");
  });
});
