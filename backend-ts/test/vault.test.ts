// Vault format (docs/vault.md): records ⇄ Markdown files, round trip through the real core.
import { describe, expect, it } from "vitest";
import {
  emitYaml,
  exportCareerVault,
  exportVaultFromStore,
  importCareerVault,
  importVault,
  parseYaml,
  recordRow,
  recordUid,
  safeName,
  saveRecord,
  serializeRecordToMarkdown,
  sha256HexSync,
  splitFrontmatter,
  undoChange,
  vaultRecords,
  zipEntries,
  zipRead,
  zipStore,
  type StoredRecord,
  type VaultFile,
} from "@offeru/core";
import { MemoryCoreStore } from "@offeru/sync";

let clock = Date.parse("2026-11-20T02:00:00Z");
const me = () => ({ actor: "你", now: new Date((clock += 60_000)).toISOString(), today: "2026-11-26" });
const agent = () => ({ ...me(), actor: "agent" });
const NOW = "2026-11-26T12:00:00.000Z";

async function seed() {
  const store = new MemoryCoreStore();
  await saveRecord(store, { type: "profile", data: { name: "林同学", school: "华东师范大学", grad_year: 2027, phone: "13800000000", about: "喜欢做产品。\n\n- 两段实习" } }, me());
  await saveRecord(store, { type: "memory", data: { kind: "project", title: "OfferU 求职工作台", body: "负责全栈：Hono + core。", tags: ["TypeScript", "React"], start: "2026-09", quote: "后端: 我一个人迁的 #1", said_at: "2026-11-24" } }, me());
  await saveRecord(store, { type: "memory", data: { kind: "preference", title: "只投北京/上海?", body: "true" } }, agent());
  const job = (await saveRecord(store, { type: "job", data: { company: "字节/跳动", title: "前端开发实习生: 抖音*", status: "interview", url: "https://jobs.example.com/7300", city: "北京", tags: ["实习", "前端"], score: 82, jd: "- 负责抖音 Web\n- 熟悉 React", notes: "内推人：学长\n\n## 小标题\n正文" } }, me())).record;
  const bare = (await saveRecord(store, { type: "job", data: { company: "CON", title: "" } }, me())).record;
  await saveRecord(store, { type: "event", data: { kind: "interview", title: "一面", at: "2026-12-03T14:00", done: false, url: "https://meeting.example.com/j/1", job_id: job.id, notes: "飞书会议，提前 10 分钟进。", mail_stage: "interview-1" } }, me());
  await saveRecord(store, { type: "event", data: { kind: "todo", title: "整理作品集", done: true } }, me());
  await saveRecord(store, { type: "doc", data: { kind: "evaluation", title: "评估", job_id: job.id, body: "# 结论\n可以投" } }, me());
  const tailored = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "定制简历", job_id: job.id, body: "# 林同学\n## 项目经历\n### OfferU | 负责人 | 2026\n- 做了一个求职工作台" } }, me())).record;
  await saveRecord(store, { type: "doc", data: { kind: "email", title: "投递邮件", job_id: job.id, body: "您好", resume_id: tailored.id } }, me());
  await saveRecord(store, { type: "doc", data: { kind: "review", title: "一面复盘", job_id: job.id, body: "整体顺利", questions: [{ question: "讲讲项目", answer: "……", reflection: "要更短" }] } }, me());
  await saveRecord(store, { type: "doc", data: { kind: "note", title: "面经汇总", job_id: bare.id, body: "x" } }, me());
  await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", body: "# 林同学\n## 教育经历\n### 华东师范大学 | 本科 | 2023 - 2027" } }, me());
  await saveRecord(store, { type: "doc", data: { kind: "note", title: "...", body: "隐藏文件名" } }, me());
  return { store, job, bare };
}

const files = async (store: MemoryCoreStore) => (await exportVaultFromStore(store, { now: NOW, vaultId: "vault_test" })).files;
const byPath = (list: VaultFile[]) => new Map(list.map((file) => [file.path, file.content]));
const noStamp = (text: string) => text.replace(/^updated_at: .*$/m, "");

/** Record fields + created_at + job link (by uid), keyed by uid: what must survive the trip. */
function comparable(records: StoredRecord[]) {
  const uidOf = new Map(records.map((record) => [record.id, recordUid(record)]));
  const out: Record<string, unknown> = {};
  for (const record of records) {
    const { id: _id, job_id, updated_at: _u, uid: _uid, resume_id, ...rest } = record;
    out[recordUid(record)] = {
      ...rest,
      job: job_id === null ? null : uidOf.get(job_id),
      ...(resume_id !== undefined ? { resume: uidOf.get(resume_id as number) } : {}),
    };
  }
  return out;
}

describe("vault export ⇄ import", () => {
  it("round-trips every record through an empty store", async () => {
    const { store } = await seed();
    const exported = await files(store);
    const paths = exported.map((file) => file.path);
    expect(paths).toEqual(expect.arrayContaining([
      "档案.md", "OFFERU.md", "AGENTS.md", ".offeru/vault.json",
      "岗位/字节-跳动-前端开发实习生- 抖音-/岗位.md",
      "岗位/字节-跳动-前端开发实习生- 抖音-/评估.md",
      "岗位/字节-跳动-前端开发实习生- 抖音-/定制简历.md",
      "岗位/字节-跳动-前端开发实习生- 抖音-/投递邮件.md",
      "岗位/CON_/岗位.md",
      "事项/2026-12-03 字节-跳动 一面.md",
      "事项/未定日期 整理作品集.md",
      "记忆/项目-OfferU 求职工作台.md",
      "简历/主简历.md",
    ]));
    expect(paths.some((path) => path.startsWith("岗位/字节-跳动-前端开发实习生- 抖音-/面试-") && path.includes("一面复盘"))).toBe(true);
    for (const path of paths) expect(path.split("/").every((segment) => !/[\\:*?"<>|#^[\]]/.test(segment) && !/[. ]$/.test(segment))).toBe(true);
    expect(paths.filter((path) => path.startsWith("笔记/"))).toEqual(["笔记/未命名.md"]);

    const fresh = new MemoryCoreStore();
    const report = await importVault(fresh, exported, me());
    expect(report.errors).toEqual([]);
    expect(report.conflicts).toEqual([]);
    expect(report.stale).toEqual([]);
    expect(report.created).toHaveLength((await vaultRecords(store)).length);
    expect(comparable(await vaultRecords(fresh))).toEqual(comparable(await vaultRecords(store)));

    // And back out again: the same files, byte for byte, apart from the write time.
    const again = byPath(await files(fresh));
    for (const [path, content] of byPath(exported)) expect(noStamp(again.get(path) ?? "<missing>"), path).toBe(noStamp(content));

    // Importing the same files again changes nothing.
    const twice = await importVault(fresh, exported, me());
    expect(twice).toMatchObject({ created: [], updated: [], unchanged: report.created.length, errors: [] });
  });

  it("an edited body or frontmatter updates just that record, undoably", async () => {
    const { store, job } = await seed();
    const exported = await files(store);
    const before = await store.changes(1000);
    const eventPath = "事项/2026-12-03 字节-跳动 一面.md";
    const jobPath = "岗位/字节-跳动-前端开发实习生- 抖音-/岗位.md";
    const edited = exported.map((file) => {
      if (file.path === eventPath) return { ...file, content: file.content.replace("飞书会议，提前 10 分钟进。", "改到腾讯会议。") };
      if (file.path === jobPath) return { ...file, content: file.content.replace("status: interview", "status: offer").replace(/^score: 82\n/m, "") };
      return file;
    });
    const report = await importVault(store, edited, me());
    expect(report.errors).toEqual([]);
    expect(report.updated.map((item) => item.path).sort()).toEqual([jobPath, eventPath].sort());
    expect(report.created).toEqual([]);
    const after = await store.get("job", job.id);
    expect(after).toMatchObject({ status: "offer", jd: "- 负责抖音 Web\n- 熟悉 React" });
    expect(after?.score).toBeUndefined();
    const events = await store.all("event", job.id);
    expect(events[0].notes).toBe("改到腾讯会议。");
    const log = await store.changes(1000);
    expect(log.length - before.length).toBe(2);
    const eventChange = log.find((row) => row.type === "event")!;
    await undoChange(store, { change_id: eventChange.id }, me());
    expect((await store.all("event", job.id))[0].notes).toBe("飞书会议，提前 10 分钟进。");
  });

  it("a renamed file or job folder keeps its uid link", async () => {
    const { store, job } = await seed();
    const exported = await files(store);
    const moved = exported.map((file) => ({ ...file, path: file.path.replace("岗位/字节-跳动-前端开发实习生- 抖音-/", "岗位/字节前端/").replace("评估.md", "我的评估.md") }));
    const report = await importVault(store, moved, me());
    expect(report).toMatchObject({ created: [], updated: [], errors: [], conflicts: [] });
    // A doc without job_uid in the renamed folder still hangs on that folder's job.
    const noLink = moved.map((file) => file.path === "岗位/字节前端/我的评估.md"
      ? { ...file, content: file.content.replace(/^job: .*\n/m, "").replace(/^job_uid: .*\n/m, "").replace("可以投", "可以投，优先") }
      : file);
    const second = await importVault(store, noLink, me());
    expect(second.updated.map((item) => item.path)).toEqual(["岗位/字节前端/我的评估.md"]);
    const evaluation = (await store.all("doc", job.id)).find((doc) => doc.kind === "evaluation");
    expect(evaluation?.body).toContain("优先");
    // Re-export keeps the paths the files already have.
    const existing = Object.fromEntries(moved.filter((file) => file.path.endsWith(".md")).map((file) => [splitFrontmatter(file.content).data?.uid as string, file.path]).filter(([uid]) => uid));
    const again = (await exportVaultFromStore(store, { now: NOW, existing })).files.map((file) => file.path);
    expect(again).toContain("岗位/字节前端/我的评估.md");
    expect(again).not.toContain("岗位/字节-跳动-前端开发实习生- 抖音-/评估.md");
  });

  it("reports bad files per file and imports the rest", async () => {
    const store = new MemoryCoreStore();
    const report = await importVault(store, [
      { path: "记忆/坏的.md", content: "---\nuid: mem_abcdef12\ntype: memory\ntitle: [没闭合\n---\n正文" },
      { path: "记忆/缩进.md", content: "---\ntitle: a\n\tkind: note\n---\n" },
      { path: "记忆/类型.md", content: "---\ntype: resume\n---\n" },
      { path: "事项/坏日期.md", content: "---\nuid: evt_abcdef12\ntype: event\ntitle: 笔试\nat: 下周三\n---\n" },
      { path: "记忆/甲.md", content: "---\nuid: mem_dup00001\ntype: memory\ntitle: 甲\n---\n" },
      { path: "记忆/乙.md", content: "---\nuid: mem_dup00001\ntype: memory\ntitle: 乙\n---\n" },
      { path: "记忆/好的.md", content: "---\nuid: mem_good0001\ntype: memory\nkind: skill\ntitle: SQL\ntags: [SQL, 数据分析]\n---\n会写窗口函数" },
      { path: ".obsidian/workspace.md", content: "---\nnot: ours\n---" },
      { path: "OFFERU.md", content: "# guide" },
    ], me());
    expect(report.errors.map((error) => [error.path, error.code])).toEqual([
      ["记忆/坏的.md", "invalid_yaml"],
      ["记忆/缩进.md", "invalid_yaml"],
      ["记忆/类型.md", "invalid"],
      ["事项/坏日期.md", "invalid"],
    ]);
    expect(report.errors[0].error).toMatch(/第 4 行/);
    expect(report.conflicts).toEqual([{ uid: "mem_dup00001", paths: ["记忆/乙.md", "记忆/甲.md"] }]);
    expect(report.created.map((item) => item.path)).toEqual(["记忆/好的.md"]);
    expect((await store.all("memory"))[0]).toMatchObject({ title: "SQL", tags: ["SQL", "数据分析"], body: "会写窗口函数", uid: "mem_good0001" });
  });

  it("gives new files a uid to write back, then updates instead of duplicating", async () => {
    const store = new MemoryCoreStore();
    const handmade = [{ path: "笔记/手写的笔记.md", content: "# 面经\n\n问了 Redis。" }];
    const first = await importVault(store, handmade, me());
    expect(first.created).toHaveLength(1);
    expect(first.writes).toHaveLength(1);
    expect(first.writes[0].content).toMatch(/^---\nuid: doc_[0-9a-f]{16}\ntype: doc\nkind: note\ntitle: 手写的笔记\n---\n\n# 面经/);
    expect((await store.all("doc"))[0]).toMatchObject({ kind: "note", title: "手写的笔记", body: "# 面经\n\n问了 Redis。" });
    const second = await importVault(store, first.writes, me());
    expect(second).toMatchObject({ created: [], updated: [], unchanged: 1, writes: [] });
  });

  it("dry run reports without writing; the agent cannot confirm memories through files", async () => {
    const { store } = await seed();
    const exported = await files(store);
    const fresh = new MemoryCoreStore();
    const dry = await importVault(fresh, exported, me(), { dryRun: true });
    expect(dry.dry_run).toBe(true);
    expect(dry.created.length).toBeGreaterThan(5);
    expect(await vaultRecords(fresh)).toEqual([]);
    expect(await fresh.changes(10)).toEqual([]);

    const asAgent = await importVault(fresh, exported, agent());
    expect(asAgent.errors.map((error) => [error.path, error.code])).toEqual([["记忆/项目-OfferU 求职工作台.md", "forbidden"]]);
    expect((await fresh.all("job")).length).toBe(2);
  });
});

describe("unified vault protocol (G07)", () => {
  it("ships a pure synchronous SHA-256 with standard test vectors", () => {
    expect(sha256HexSync("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256HexSync("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256HexSync("你好 OfferU")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("preserves job_id on a job-scoped memory through a fresh-store round-trip (job_uid link + base_hash)", async () => {
    const store = new MemoryCoreStore();
    const job = (await saveRecord(store, { type: "job", data: { company: "挂岗公司", title: "产品实习生" } }, me())).record;
    const memory = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "挂岗记忆", body: "负责挂岗项目正文", job_id: job.id, confirmed: true },
    }, me())).record;
    const exported = await files(store);
    const memFile = exported.find((file) => file.path.startsWith("记忆/") && file.content.includes("挂岗记忆"))!;
    expect(memFile).toBeTruthy();
    expect(memFile.content).toMatch(/^job_uid: job_/m);
    expect(memFile.content).toMatch(/^base_hash: [0-9a-f]{64}$/m);

    const fresh = new MemoryCoreStore();
    const report = await importVault(fresh, exported, me());
    expect(report.errors).toEqual([]);
    const freshJobs = await fresh.all("job");
    const freshMemories = await fresh.all("memory");
    expect(freshJobs).toHaveLength(1);
    expect(freshMemories).toHaveLength(1);
    expect(freshMemories[0].job_id).toBe(freshJobs[0].id);
    expect(freshMemories[0].body).toBe("负责挂岗项目正文");
    expect(freshMemories[0].id).toBeTypeOf("number");
    expect(memory.id).toBeTypeOf("number");

    const reexported = await files(fresh);
    const reMemFile = reexported.find((file) => file.path.startsWith("记忆/") && file.content.includes("挂岗记忆"))!;
    const hashOf = (content: string) => /^base_hash: ([0-9a-f]+)$/m.exec(content)?.[1];
    expect(hashOf(reMemFile.content)).toBe(hashOf(memFile.content));
  });

  it("detects stale base_hash conflicts unless force is true", async () => {
    const store = new MemoryCoreStore();
    const memory = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "哈希冲突", body: "原正文", confirmed: true },
    }, me())).record;
    const exported = await files(store);
    const memFile = exported.find((file) => file.path.startsWith("记忆/") && file.content.includes("哈希冲突"))!;
    const edited = { ...memFile, content: memFile.content.replace("原正文", "文件里改的正文") };
    const ok = await importVault(store, [edited], me());
    expect(ok.updated).toHaveLength(1);
    expect(ok.stale).toEqual([]);
    expect((await store.get("memory", memory.id))?.body).toBe("文件里改的正文");

    const anotherEdit = { ...memFile, content: memFile.content.replace("原正文", "再次改的正文") };
    const stale = await importVault(store, [anotherEdit], me());
    expect(stale.updated).toEqual([]);
    expect(stale.stale).toHaveLength(1);
    expect(stale.stale[0]).toMatchObject({ path: memFile.path, record_id: memory.id });
    expect((await store.get("memory", memory.id))?.body).toBe("文件里改的正文");

    const forced = await importVault(store, [anotherEdit], me(), { force: true });
    expect(forced.updated).toHaveLength(1);
    expect((await store.get("memory", memory.id))?.body).toBe("再次改的正文");
  });

  it("imports edited legacy offeru-vault-md files when store is unchanged, and flags real stale legacy edits", async () => {
    const store = new MemoryCoreStore();
    const memory = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "旧格式记忆", body: "旧格式正文", confirmed: true },
    }, me())).record;
    const legacy = [{
      path: "Memory/project-1.md",
      content: serializeRecordToMarkdown(recordRow(memory)),
    }];
    const edited = [{ ...legacy[0], content: legacy[0].content.replace("旧格式正文", "旧格式改后正文") }];
    const first = await importCareerVault(store, edited, me());
    expect(first.updated_records).toBe(1);
    expect(first.conflicts).toEqual([]);
    expect((await store.get("memory", memory.id))?.body).toBe("旧格式改后正文");
    const repeat = await importCareerVault(store, edited, me());
    expect(repeat.updated_records).toBe(0);
    expect(repeat.conflicts).toEqual([]);
    expect(repeat.unchanged_records).toBe(1);

    const staleEdit = [{ ...legacy[0], content: legacy[0].content.replace("旧格式正文", "旧格式再次改正文") }];
    const stale = await importCareerVault(store, staleEdit, me());
    expect(stale.updated_records).toBe(0);
    expect(stale.conflicts).toHaveLength(1);
    expect((await store.get("memory", memory.id))?.body).toBe("旧格式改后正文");
    const forced = await importCareerVault(store, staleEdit, me(), { force: true });
    expect(forced.updated_records).toBe(1);
    expect((await store.get("memory", memory.id))?.body).toBe("旧格式再次改正文");
  });

  it("base_hash is stable for empty and trailing-whitespace bodies across a fresh-store round-trip", async () => {
    const store = new MemoryCoreStore();
    const empty = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "空正文记忆", body: "", confirmed: true },
    }, me())).record;
    const spaced = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "尾随空白", body: "正文带尾随空白  \n\n", confirmed: true },
    }, me())).record;
    const job = (await saveRecord(store, {
      type: "job",
      data: { company: "空白公司", title: "产品实习", jd: "职责\n\n", notes: "备注  " },
    }, me())).record;
    const exported = await files(store);
    const fresh = new MemoryCoreStore();
    const imported = await importVault(fresh, exported, me());
    expect(imported.errors).toEqual([]);
    expect(imported.stale).toEqual([]);
    const reexported = await files(fresh);
    const hashOf = (content: string) => /^base_hash: ([0-9a-f]+)$/m.exec(content)?.[1];
    const hashFor = (list: VaultFile[], needle: string) => hashOf(list.find((file) => file.path.startsWith("记忆/") && file.content.includes(needle))!.content);
    expect(hashFor(reexported, "空正文记忆")).toBe(hashFor(exported, "空正文记忆"));
    expect(hashFor(reexported, "尾随空白")).toBe(hashFor(exported, "尾随空白"));
    const jobFile = exported.find((file) => file.path.endsWith("/岗位.md") && file.content.includes("空白公司"))!;
    const editedJob = { ...jobFile, content: jobFile.content.replace("title: 产品实习", "title: 产品实习改") };
    const update = await importVault(fresh, [editedJob], me());
    expect(update.stale).toEqual([]);
    expect(update.updated).toHaveLength(1);
    expect(empty.id).toBeTypeOf("number");
    expect(spaced.id).toBeTypeOf("number");
    expect(job.id).toBeTypeOf("number");
  });

  it("clears an existing body to empty string (not undefined) and stays unchanged on re-import", async () => {
    const store = new MemoryCoreStore();
    const memory = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "清空正文", body: "旧正文内容", confirmed: true },
    }, me())).record;
    const exported = await files(store);
    const memFile = exported.find((file) => file.path.startsWith("记忆/") && file.content.includes("清空正文"))!;
    const cleared = { ...memFile, content: memFile.content.replace("旧正文内容", "") };
    const first = await importVault(store, [cleared], me());
    expect(first.updated).toHaveLength(1);
    expect(first.errors).toEqual([]);
    expect((await store.get("memory", memory.id))?.body).toBe("");
    const second = await importVault(store, [cleared], me());
    expect(second.updated).toEqual([]);
    expect(second.unchanged).toBe(1);
  });

  it("interoperates both ways with Career Vault and still reads legacy offeru-vault-md exports", async () => {
    const store = new MemoryCoreStore();
    const job = (await saveRecord(store, { type: "job", data: { company: "互操作公司", title: "AI 实习生" } }, me())).record;
    await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "互操作记忆", body: "正文", job_id: job.id, confirmed: true },
    }, me());

    const career = await exportCareerVault(store, NOW);
    expect(career.format).toBe("offeru-vault");
    expect(career.files.some((file) => file.path.startsWith("记忆/"))).toBe(true);
    const freshA = new MemoryCoreStore();
    const reportA = await importVault(freshA, career.files, me());
    expect(reportA.errors).toEqual([]);
    expect(await freshA.all("memory")).toHaveLength(1);
    expect((await freshA.all("memory"))[0].job_id).toBe((await freshA.all("job"))[0].id);

    const unified = await files(store);
    const freshB = new MemoryCoreStore();
    const reportB = await importCareerVault(freshB, unified, me());
    expect(reportB.created_records).toBeGreaterThanOrEqual(2);
    expect(reportB.conflicts).toEqual([]);
    expect(await freshB.all("memory")).toHaveLength(1);

    const records = await vaultRecords(store);
    const legacyFiles = records.map((record) => ({
      path: `Legacy/${record.type}-${record.id}.md`,
      content: serializeRecordToMarkdown(recordRow(record)),
    }));
    const freshC = new MemoryCoreStore();
    const reportC = await importCareerVault(freshC, legacyFiles, me());
    expect(reportC.created_records).toBeGreaterThanOrEqual(2);
    expect(reportC.conflicts).toEqual([]);
    const imported = (await freshC.all("memory"))[0];
    expect(imported).toMatchObject({ title: "互操作记忆", body: "正文" });
    expect(imported.job_id).toBe((await freshC.all("job"))[0].id);
    const reportC2 = await importCareerVault(freshC, legacyFiles, me());
    expect(reportC2.created_records).toBe(0);
    expect(reportC2.conflicts).toEqual([]);
    expect(reportC2.unchanged_records).toBeGreaterThan(0);
    expect(await freshC.all("memory")).toHaveLength(1);

    // Career Vault writeback keeps the unified base_hash guard and USER_ACTOR gate.
    await expect(importCareerVault(store, unified, agent())).rejects.toMatchObject({ code: "forbidden" });
    const memUnified = unified.find((file) => file.path.startsWith("记忆/") && file.content.includes("互操作记忆"))!;
    const cvEdit = { ...memUnified, content: memUnified.content.replace("正文", "改过正文") };
    const cvOk = await importCareerVault(store, [cvEdit], me());
    expect(cvOk.updated_records).toBe(1);
    expect(cvOk.conflicts).toEqual([]);
    const cvStale = await importCareerVault(store, [{ ...memUnified, content: memUnified.content.replace("正文", "再次改正文") }], me());
    expect(cvStale.updated_records).toBe(0);
    expect(cvStale.conflicts).toHaveLength(1);
    expect(cvStale.conflicts[0].record_id).toBeGreaterThan(0);
  });
});

describe("vault YAML and names", () => {
  it("writes strings that read back as the same strings", () => {
    const tricky = {
      a: "123", b: "true", c: "a: b", d: "#tag", e: "- x", f: "第一行\n第二行", g: "12:30", h: "", i: "🎯 目标", j: "https://x.com/a?b=1#c",
      k: " 前后空格 ", l: "null", m: "2026-11-26", n: "它说\"好\"", o: "[[岗位/甲/岗位]]", p: 0, q: -1.5, r: false, s: ["实习", "12", "a, b"], t: [{ question: "q", answer: "a" }], u: {}, v: [],
    };
    expect(parseYaml(emitYaml(tricky))).toEqual(tricky);
  });

  it("reads what Obsidian and people write", () => {
    const text = [
      "title: 前端 # 注释",
      "tags:",
      "- 实习",
      "- '北京'",
      "aliases: [甲, \"乙, 丙\"]",
      "notes: |",
      "  第一行",
      "",
      "  # 不是注释",
      "folded: >-",
      "  一",
      "  二",
      "nested:",
      "  - question: 讲讲项目",
      "    answer: 好",
      "empty:",
      "done: yes",
    ].join("\n");
    expect(parseYaml(text)).toEqual({
      title: "前端", tags: ["实习", "北京"], aliases: ["甲", "乙, 丙"], notes: "第一行\n\n# 不是注释\n", folded: "一 二",
      nested: [{ question: "讲讲项目", answer: "好" }], empty: null, done: true,
    });
    expect(() => parseYaml("a: 1\na: 2")).toThrow(/第 2 行.*重复/);
  });

  it("sanitizes file names", () => {
    expect(safeName("a/b\\c:d*e?f\"g<h>i|j#k^l[m]n")).toBe("a-b-c-d-e-f-g-h-i-j-k-l-m-n");
    expect(safeName("  .hidden. ")).toBe("hidden");
    expect(safeName("nul")).toBe("nul_");
    expect(safeName("e\u0301")).toBe("é");
    expect(Array.from(safeName("长".repeat(200)))).toHaveLength(80);
    expect(safeName("   ")).toBe("未命名");
  });

  it("zips the vault so any unzip tool reads the Chinese paths", async () => {
    const zip = zipStore([{ path: "岗位/字节/岗位.md", content: "---\nuid: job_1\n---\n" }, { path: "OFFERU.md", content: "# 库" }]);
    const entries = zipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual(["岗位/字节/岗位.md", "OFFERU.md"]);
    expect(new TextDecoder().decode(await zipRead(zip, entries[1]))).toBe("# 库");
  });
});
