// 「导出全部数据」(docs/vault.md §5): every persisted thing out to plain files and back, with the keys
// sealed in .offeru/secrets.enc. Round trip through the real core, the HTTP routes and the folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MemoryAgentRunStore,
  type AgentRun,
  memoryFileStore,
  saveRecord,
  undoChange,
  vaultRecords,
  zipEntries,
  zipRead,
  type BackupFiles,
  type ConfigStore,
  type MailAccount,
  type StoredConfig,
} from "@offeru/core";
import { MemoryCoreStore } from "@offeru/sync";
import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { exportBundle, importBundle, unzipBundle, type BundleFile, type DataBundleDeps } from "../src/data-bundle";
import { exportDataToDir, importDataFromDir, readDataFolder } from "../src/data-folder";
import { registerCompanionRoutes } from "../src/routes/companion";
import { ConfigRuntime } from "../src/routes/config";
import type { MailRuntime } from "../src/routes/mail";
import type { SyncController, SyncSettings } from "../src/routes/sync";

const PASS = "correct horse battery staple";
const SECRETS = {
  apiKey: "sk-live-MODELKEY-000111222",
  header: "Bearer HEADER-TOKEN-333444",
  mail: "MAIL-AUTH-CODE-555666",
  s3Id: "AKIA-SYNC-ID-777888",
  s3Secret: "SYNC-SECRET-KEY-999000",
  syncPass: "SYNC-PASSPHRASE-abcdef",
};
const PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 255]);

let clock = Date.parse("2026-11-20T02:00:00.000Z");
const me = () => ({ actor: "你", now: new Date((clock += 60_000)).toISOString(), today: "2026-11-27" });
const NOW = "2026-11-27T00:00:00.000Z";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "offeru-data-"));
  dirs.push(dir);
  return dir;
};

function memoryConfig(initial: Partial<StoredConfig> | null = null): ConfigStore {
  let saved: Partial<StoredConfig> | null = initial;
  return { load: async () => saved, save: async (config) => { saved = JSON.parse(JSON.stringify(config)); } };
}

function memoryBackups(): BackupFiles & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return { files, list: async () => [...files.keys()], read: async (name) => files.get(name) ?? null, write: async (name, bytes) => { files.set(name, bytes); } };
}

function fakeMail(): MailRuntime & { account: MailAccount | null } {
  const box = { account: null as MailAccount | null };
  return {
    get account() { return box.account; },
    status: async () => ({ connected: Boolean(box.account), account: null, providers: [] }),
    test: async () => ({ ok: true, imap: { ok: true, error: null }, smtp: { ok: true, error: null } }),
    configure: async () => ({ connected: true, account: null, providers: [] }),
    disconnect: async () => ({ connected: false, account: null, providers: [] }),
    client: () => null,
    exportAccount: () => box.account,
    importAccount: (account) => { box.account = account; },
  };
}

function fakeSync(): SyncController & { settings: SyncSettings | null } {
  const box = { settings: null as SyncSettings | null };
  const status = async () => ({ configured: Boolean(box.settings), config: null, syncing: false, device: null, last_sync_at: null, pending: null, last_result: null, last_error: null });
  return {
    get settings() { return box.settings; },
    status,
    configure: status,
    syncNow: async () => ({ result: null, status: await status() }),
    exportSettings: async () => box.settings,
    importSettings: async (settings) => { box.settings = settings as SyncSettings; },
  };
}

type Deps = DataBundleDeps & { store: MemoryCoreStore; mail: ReturnType<typeof fakeMail>; sync: ReturnType<typeof fakeSync>; config: ConfigRuntime };

function emptyDeps(): Deps {
  let consent: Record<string, unknown> | null = null;
  return {
    store: new MemoryCoreStore(),
    config: new ConfigRuntime(memoryConfig(), async () => new Response("{}")),
    consent: { load: async () => consent, save: async (record) => { consent = record; } },
    files: memoryFileStore(),
    attachmentFiles: memoryFileStore(),
    exportFiles: memoryFileStore(),
    backups: memoryBackups(),
    agentRuns: new MemoryAgentRunStore(),
    sync: fakeSync(),
    mail: fakeMail(),
  };
}

/** A device with something in every place OfferU keeps data. */
async function seeded(): Promise<Deps> {
  const deps = emptyDeps();
  await saveRecord(deps.store, { type: "profile", data: { name: "林同学", photo: "a1b2c3.png", about: "喜欢做产品" } }, me());
  const job = (await saveRecord(deps.store, { type: "job", data: { company: "字节跳动", title: "前端实习", status: "applied", jd: "React" } }, me())).record;
  await saveRecord(deps.store, { type: "event", data: { kind: "interview", title: "一面", at: "2026-12-03T14:00", job_id: job.id } }, me());
  await saveRecord(deps.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "# 林同学", style: { logo: "logo-ecnu.png" } } }, me());
  await deps.config.update({
    llm_api_configs: [{ id: "svc1", provider_id: "deepseek", service_name: "DeepSeek", model: "deepseek-chat", base_url: "https://api.deepseek.com/v1", api_key: SECRETS.apiKey, default_headers: { Authorization: SECRETS.header }, is_active: true }],
    active_llm_config_id: "svc1",
  });
  await deps.consent!.save({ version: "2026-11-03", agreed_at: "2026-11-20T00:00:00.000Z" });
  await deps.files!.write("a1b2c3.png", PHOTO);
  await deps.files!.write("logo-ecnu.png", PHOTO);
  await deps.attachmentFiles!.write("0123456789abcdef0123456789abcdef.png", PHOTO);
  await deps.exportFiles!.write("林同学-主简历.pdf", new TextEncoder().encode("%PDF-1.7 fake"));
  await deps.backups!.write("0123456789abcdef0123456789abcdef.json", new TextEncoder().encode("{}"));
  await deps.agentRuns!.putConversation({ id: "conv1", title: "改简历", created_at: NOW, updated_at: NOW, messages: [{ role: "user", content: "帮我改简历" }] });
  deps.mail.importAccount!({ provider: "qq", address: "lin@qq.com", password: SECRETS.mail, imap: { host: "imap.qq.com", port: 993, secure: true }, smtp: { host: "smtp.qq.com", port: 465, secure: true } });
  await deps.sync.importSettings!({ endpoint: "https://r2.example.com", bucket: "offeru", region: "auto", prefix: "offeru", pathStyle: true, accessKeyId: SECRETS.s3Id, secretAccessKey: SECRETS.s3Secret, passphrase: SECRETS.syncPass });
  return deps;
}

const asText = (file: BundleFile) => (typeof file.content === "string" ? file.content : new TextDecoder().decode(file.content));

/** No plaintext secret anywhere except inside the sealed blob. */
function leaks(files: BundleFile[]): string[] {
  const hits: string[] = [];
  for (const file of files) for (const secret of Object.values(SECRETS)) if (asText(file).includes(secret)) hits.push(`${file.path}: ${secret.slice(0, 6)}…`);
  return hits;
}

const byPath = (files: BundleFile[]) => new Map(files.map((file) => [file.path, file]));

describe("export everything", () => {
  it("writes records, settings, attachments, history and a sealed secrets file — no plaintext secret anywhere", async () => {
    const deps = await seeded();
    const { files, summary } = await exportBundle(deps, { now: NOW, passphrase: PASS, ui: { "offeru.jobs.mode": "board" }, kdfIterations: 1000 });
    const paths = files.map((file) => file.path);
    expect(paths).toEqual(expect.arrayContaining([
      "档案.md", "岗位/字节跳动-前端实习/岗位.md", ".offeru/vault.json",
      "附件/a1b2c3.png", "附件/logo-ecnu.png", "附件/导出的简历/林同学-主简历.pdf",
      ".offeru/agent/attachments/0123456789abcdef0123456789abcdef.png", ".offeru/agent/history.json",
      ".offeru/backups/0123456789abcdef0123456789abcdef.json", ".offeru/history/changes.json",
      ".offeru/config/model.json", ".offeru/config/mail.json", ".offeru/config/sync.json", ".offeru/config/consent.json", ".offeru/config/ui.json",
      ".offeru/secrets.enc",
    ]));
    expect(summary).toMatchObject({ counts: { profile: 1, job: 1, event: 1, doc: 1 }, attachments: 2, secrets: true, secret_items: ["模型 Key", "邮箱授权码", "同步存储桶密钥和同步口令"] });
    expect(leaks(files)).toEqual([]);
    const at = byPath(files);
    // Records link the uploads they name.
    expect(asText(at.get("档案.md")!)).toContain('attachments:\n  - "[[附件/a1b2c3.png]]"');
    expect(asText(at.get("简历/主简历.md")!)).toContain("[[附件/logo-ecnu.png]]");
    expect(at.get("附件/a1b2c3.png")!.content).toEqual(PHOTO);
    const model = JSON.parse(asText(at.get(".offeru/config/model.json")!));
    expect(model.llm_api_configs[0]).toMatchObject({ id: "svc1", model: "deepseek-chat", api_key: "", default_headers: {} });
    expect(JSON.parse(asText(at.get(".offeru/config/mail.json")!))).toEqual({ provider: "qq", address: "lin@qq.com", imap: expect.any(Object), smtp: expect.any(Object) });
    expect(JSON.parse(asText(at.get(".offeru/vault.json")!))).toMatchObject({ scope: "all", secrets: { file: ".offeru/secrets.enc", items: summary.secret_items }, secrets_left_out: [] });
  });

  it("without a passphrase there is no secrets file, and the folder says what was left out", async () => {
    const deps = await seeded();
    const { files, summary } = await exportBundle(deps, { now: NOW });
    expect(files.some((file) => file.path === ".offeru/secrets.enc")).toBe(false);
    expect(summary).toMatchObject({ secrets: false, secret_items: ["模型 Key", "邮箱授权码", "同步存储桶密钥和同步口令"] });
    expect(leaks(files)).toEqual([]);
    expect(JSON.parse(asText(byPath(files).get(".offeru/vault.json")!))).toMatchObject({ secrets: null, secrets_left_out: summary.secret_items });
    await expect(exportBundle(deps, { now: NOW, passphrase: "short" })).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("login-board profiles stay local", () => {
  it("never writes Chromium profiles or acquisition state into an export", async () => {
    const deps = await seeded();
    const data = tempDir();
    const profile = join(data, "profiles", "boss", "Default");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "Cookies"), "wt2=secret; zp_stoken=secret");
    writeFileSync(join(data, "offeru.db"), "not exported either");

    const out = join(data, "export");
    await exportDataToDir(deps, out, { now: NOW });
    const paths = readDataFolder(out).map((file) => file.path);
    expect(paths.some((path) => path.startsWith("profiles/") || path.includes("acquisition_source_state"))).toBe(false);
    expect(paths.some((path) => path === "offeru.db")).toBe(false);
  });
});

describe("import everything", () => {
  it("restoring an older export over modified records forces full restore (ignores stale base_hash)", async () => {
    const source = await seeded();
    const [job] = await source.store.all("job");
    const originalStatus = job.status;
    const { files } = await exportBundle(source, { now: NOW });
    await saveRecord(source.store, { type: "job", id: job.id, data: { status: "offer" } }, me());
    expect((await source.store.get("job", job.id))?.status).toBe("offer");
    const report = await importBundle(source, files, me());
    expect(report.errors).toEqual([]);
    expect((await source.store.get("job", job.id))?.status).toBe(originalStatus);
  });

  it("right passphrase: records (undoable), settings, keys, attachments and Agent history all come back", async () => {
    const source = await seeded();
    const { files } = await exportBundle(source, { now: NOW, passphrase: PASS, ui: { "offeru.jobs.mode": "board" }, kdfIterations: 1000 });
    const target = emptyDeps();
    const report = await importBundle(target, files, me(), { passphrase: PASS });
    expect(report).toMatchObject({
      errors: [], conflicts: [], secrets: "restored", not_restored: [], ui: { "offeru.jobs.mode": "board" },
      restored: { attachments: 2, exported_pdfs: 1, agent_attachments: 1, backups: 1, conversations: 1 },
    });
    expect(report.restored.config).toEqual(expect.arrayContaining(["登录态采集同意", "模型设置（含 Key）", "邮箱", "同步", "界面偏好"]));
    expect(report.created).toHaveLength(4);
    expect((await vaultRecords(target.store)).map((record) => record.type).sort()).toEqual(["doc", "event", "job", "profile"]);
    const config = await target.config.get();
    expect(config.llm_api_configs[0]).toMatchObject({ id: "svc1", api_key: SECRETS.apiKey, default_headers: { Authorization: SECRETS.header } });
    expect(config.active_llm_config_id).toBe("svc1");
    expect(target.mail.account).toMatchObject({ address: "lin@qq.com", password: SECRETS.mail });
    expect(target.sync.settings).toMatchObject({ bucket: "offeru", accessKeyId: SECRETS.s3Id, secretAccessKey: SECRETS.s3Secret, passphrase: SECRETS.syncPass });
    expect(await target.consent!.load()).toMatchObject({ version: "2026-11-03" });
    expect((await target.files!.read("a1b2c3.png"))?.bytes).toEqual(PHOTO);
    expect(await target.exportFiles!.list!()).toEqual(["林同学-主简历.pdf"]);
    expect((await target.agentRuns!.listConversations()).map((item) => item.title)).toEqual(["改简历"]);
    // Every record is one change in 最近改动, undoable.
    const change = (await target.store.changes(10)).find((row) => row.type === "job")!;
    await undoChange(target.store, { change_id: change.id }, me());
    expect(await target.store.all("job")).toEqual([]);
  });

  it("a job's project thread follows its job when the job gets another id here; with no job it becomes a plain thread", async () => {
    const source = await seeded();
    const [job] = await source.store.all("job");
    const thread = `conv_job_${job.id}_abc123def456`;
    await source.agentRuns!.putConversation({ id: thread, title: "字节项目", created_at: NOW, updated_at: NOW, messages: [{ role: "user", content: "准备一面" }] });
    await source.agentRuns!.putRun({ id: "run_0123456789abcdef", conversation_id: thread, status: "completed", created_at: NOW, updated_at: NOW } as unknown as AgentRun);
    const { files } = await exportBundle(source, { now: NOW });
    expect(JSON.parse(asText(files.find((file) => file.path === ".offeru/agent/history.json")!)).conversations).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: thread, job_uid: expect.stringMatching(/^job_/) })]),
    );

    // Same store: nothing moves.
    await importBundle(source, files, me());
    expect((await source.agentRuns!.listConversations()).map((item) => item.id)).toContain(thread);

    // A store that already has jobs: the imported job gets a new id, the thread and its run follow it.
    const target = emptyDeps();
    for (const title of ["占位 1", "占位 2"]) await saveRecord(target.store, { type: "job", data: { company: "别家", title } }, me());
    await importBundle(target, files, me());
    const moved = (await target.store.all("job")).find((item) => item.company === "字节跳动")!;
    expect(moved.id).not.toBe(job.id);
    const ids = (await target.agentRuns!.listConversations()).map((item) => item.id);
    expect(ids).toContain(`conv_job_${moved.id}_abc123def456`);
    expect(ids).not.toContain(thread);
    expect((await target.agentRuns!.listRuns({ limit: 10 })).map((run) => run.conversation_id)).toEqual([`conv_job_${moved.id}_abc123def456`]);

    // Job file left out: the thread is kept as a plain one instead of landing on another job.
    const alone = emptyDeps();
    await saveRecord(alone.store, { type: "job", data: { company: "别家", title: "占位" } }, me());
    await importBundle(alone, files.filter((file) => !file.path.startsWith("岗位/")), me());
    expect((await alone.agentRuns!.listConversations()).map((item) => item.id)).toContain("conv_abc123def456");
  });

  it("wrong passphrase: a clear error and nothing at all is written", async () => {
    const { files } = await exportBundle(await seeded(), { now: NOW, passphrase: PASS, kdfIterations: 1000 });
    const target = emptyDeps();
    await expect(importBundle(target, files, me(), { passphrase: "not the passphrase" })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("口令不对") });
    expect(await vaultRecords(target.store)).toEqual([]);
    expect((await target.config.get()).llm_api_configs).toEqual([]);
    expect(target.mail.account).toBeNull();
    expect(target.sync.settings).toBeNull();
    expect(await target.files!.list!()).toEqual([]);
  });

  it("no passphrase: data and plain settings come back, keys stay as they are here, mail / sync wait for the passphrase", async () => {
    const { files } = await exportBundle(await seeded(), { now: NOW, passphrase: PASS, kdfIterations: 1000 });
    const target = emptyDeps();
    await target.config.update({ llm_api_configs: [{ id: "svc1", provider_id: "deepseek", service_name: "DeepSeek", model: "old", base_url: "https://api.deepseek.com/v1", api_key: "sk-already-on-this-device" }] });
    const report = await importBundle(target, files, me());
    expect(report).toMatchObject({ secrets: "skipped", not_restored: ["模型 Key", "邮箱授权码", "同步存储桶密钥和同步口令"], errors: [] });
    expect(report.created).toHaveLength(4);
    expect((await target.config.get()).llm_api_configs[0]).toMatchObject({ model: "deepseek-chat", api_key: "sk-already-on-this-device" });
    expect(target.mail.account).toBeNull();
    expect(target.sync.settings).toBeNull();
    expect(report.warnings.map((item) => item.path)).toEqual(expect.arrayContaining([".offeru/config/mail.json", ".offeru/config/sync.json"]));
  });

  it("dry run reports the same and writes nothing", async () => {
    const { files } = await exportBundle(await seeded(), { now: NOW, passphrase: PASS, kdfIterations: 1000 });
    const target = emptyDeps();
    const report = await importBundle(target, files, me(), { passphrase: PASS, dryRun: true });
    expect(report).toMatchObject({ dry_run: true, restored: { attachments: 2 } });
    expect(report.created).toHaveLength(4);
    expect(await vaultRecords(target.store)).toEqual([]);
    expect(await target.files!.list!()).toEqual([]);
    expect(target.mail.account).toBeNull();
  });
});

describe("data folder on disk", () => {
  it("writes the folder + zip, keeps the secrets file owner-only, drops it on a re-export without passphrase, and reads it back", async () => {
    const deps = await seeded();
    const dir = join(tempDir(), "OfferU 数据");
    const first = await exportDataToDir(deps, dir, { now: NOW, passphrase: PASS, zip: true, kdfIterations: 1000 });
    expect(first).toMatchObject({ dir, zip: `${dir}.zip`, orphans: [], summary: { secrets: true } });
    const secretsFile = join(dir, ".offeru", "secrets.enc");
    if (process.platform !== "win32") expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
    const folder = readDataFolder(dir);
    expect(leaks(folder)).toEqual([]);
    expect(folder.find((file) => file.path === "附件/a1b2c3.png")?.content).toEqual(PHOTO);
    // The zip has the same files under one top folder, and unzips back to them.
    const zip = new Uint8Array(readFileSync(`${dir}.zip`));
    expect(zipEntries(zip).every((entry) => entry.name.startsWith("OfferU 数据/"))).toBe(true);
    expect((await unzipBundle(zip)).map((file) => file.path).sort()).toEqual(folder.map((file) => file.path).sort());

    const target = emptyDeps();
    const report = await importDataFromDir(target, dir, me(), { passphrase: PASS });
    expect(report).toMatchObject({ secrets: "restored", errors: [] });
    expect(target.mail.account?.password).toBe(SECRETS.mail);

    await exportDataToDir(deps, dir, { now: NOW });
    expect(existsSync(secretsFile)).toBe(false);
  });
});

describe("routes", () => {
  it("POST /api/data/export-all → a zip whose contents are the export; import-all restores it (user only)", async () => {
    const source = await seeded();
    const app = createApp({ ...source, runtime: "browser", storage: "indexeddb" });
    const exported = await app.request("/api/data/export-all", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase: PASS, ui: { "offeru.hints": "false", bad: 1 } }) });
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toBe("application/zip");
    expect(JSON.parse(decodeURIComponent(exported.headers.get("x-offeru-export")!))).toMatchObject({ secrets: true, counts: { job: 1 } });
    const zip = new Uint8Array(await exported.arrayBuffer());
    const names = zipEntries(zip).map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining(["OfferU 数据/档案.md", "OfferU 数据/附件/a1b2c3.png", "OfferU 数据/.offeru/secrets.enc", "OfferU 数据/.offeru/config/ui.json"]));
    for (const entry of zipEntries(zip)) {
      if (entry.name.endsWith("secrets.enc")) continue;
      const content = new TextDecoder().decode(await zipRead(zip, entry));
      for (const secret of Object.values(SECRETS)) expect(content.includes(secret), entry.name).toBe(false);
    }

    // A page on another origin (a paired web page, the dev server) can read the summary header.
    const cross = await app.request("/api/data/export-all", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:7410" }, body: "{}" });
    expect(cross.headers.get("access-control-expose-headers")).toContain("X-OfferU-Export");

    const agent = await app.request("/api/data/export-all", { method: "POST", headers: { "content-type": "application/json", "x-offeru-actor": "agent" }, body: "{}" });
    expect(agent.status).toBe(403);

    const target = emptyDeps();
    const web = createApp({ ...target, runtime: "browser", storage: "indexeddb" });
    const upload = (passphrase: string) => {
      const form = new FormData();
      form.set("file", new File([zip], "OfferU-数据.zip", { type: "application/zip" }));
      form.set("passphrase", passphrase);
      return web.request("/api/data/import-all", { method: "POST", body: form });
    };
    const wrong = await upload("wrong passphrase!");
    expect(wrong.status).toBe(400);
    expect(await vaultRecords(target.store)).toEqual([]);
    const right = await upload(PASS);
    expect(right.status).toBe(200);
    expect(await right.json()).toMatchObject({ secrets: "restored", ui: { "offeru.hints": "false" }, restored: { attachments: 2 } });
    expect(target.mail.account?.password).toBe(SECRETS.mail);
  }, 30_000);

  it("desktop folder routes: export to the default folder + zip, refuse a foreign folder, import back", async () => {
    const source = await seeded();
    const root = tempDir();
    const previous = process.env.OFFERU_DATA_FOLDER;
    process.env.OFFERU_DATA_FOLDER = join(root, "默认");
    try {
      const app = createApp({ ...source, runtime: "node", storage: "sqlite" });
      registerCompanionRoutes(app);
      expect(await (await app.request("/api/data/export-all/target")).json()).toEqual({ dir: join(root, "默认") });
      const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const first = await post("/api/data/export-all/folder", {});
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ dir: join(root, "默认"), zip: `${join(root, "默认")}.zip`, summary: { secrets: false } });
      expect(readFileSync(join(root, "默认", "档案.md"), "utf8")).toContain("name: 林同学");
      writeFileSync(join(root, "别的.txt"), "x");
      const refused = await post("/api/data/export-all/folder", { dir: root });
      expect(refused.status).toBe(409);

      const target = emptyDeps();
      const desk = createApp({ ...target, runtime: "node", storage: "sqlite" });
      registerCompanionRoutes(desk);
      const imported = await desk.request("/api/data/import-all/folder", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir: join(root, "默认") }) });
      expect(imported.status).toBe(200);
      expect(await imported.json()).toMatchObject({ secrets: "none", not_restored: ["模型 Key", "邮箱授权码", "同步存储桶密钥和同步口令"] });
      expect((await vaultRecords(target.store)).length).toBe(4);
    } finally {
      if (previous === undefined) delete process.env.OFFERU_DATA_FOLDER;
      else process.env.OFFERU_DATA_FOLDER = previous;
    }
  });
});
