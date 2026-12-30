"use client";

import { useEffect, useState } from "react";
import { ChevronRight, Cloud } from "lucide-react";

import { Button, Field, Input, Pill, Switch } from "@/components/ui";
import { refreshAll } from "@/lib/core";
import { safeClientErrorMessage } from "@/lib/safe-error";
import {
  EMPTY_SYNC_FORM,
  syncApi,
  syncRuntimeMode,
  type SyncCorsDiagnosisView,
  type SyncForm,
  type SyncStatusView,
} from "@/lib/syncClient";
import { DisclosurePanel, SettingsGroup } from "./SettingsLayout";

type ConflictSide = { data?: Record<string, unknown>; job?: string | null } | null | undefined;

function conflictValue(side: ConflictSide, field: string): string {
  if (!side) return "（无）";
  const value = field === "job_id" ? side.job : side.data?.[field];
  if (value === undefined || value === null || value === "") return "（空）";
  return typeof value === "string" ? value : JSON.stringify(value);
}

// 设置 › 数据 › 云同步：用户自己的 S3 / R2 存储桶，端到端加密。
// 任务：连上自己的桶并同步。状态：未设置 / 已连接 / 出错。主操作：未设置时「保存并连接」，已连接时「立即同步」。
// 表单默认收起，分三步（存储桶 → 访问密钥 → 加密口令）；区域、前缀、路径风格放在「高级」里。

function when(iso: string | null): string {
  if (!iso) return "还没同步过";
  return new Date(iso).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: React.ReactNode }) {
  return (
    <div className="ou-sync-step" data-done={done ? "" : undefined}>
      <span className="ou-sync-step-num" aria-hidden="true">{n}</span>
      <span className="ou-sync-step-title">{title}</span>
      {children}
    </div>
  );
}

export function SyncSettingsPanel() {
  const [status, setStatus] = useState<SyncStatusView | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [form, setForm] = useState<SyncForm>(EMPTY_SYNC_FORM);
  const [editing, setEditing] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "sync" | "clear">("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [corsBusy, setCorsBusy] = useState(false);
  const [corsError, setCorsError] = useState("");
  const [cors, setCors] = useState<SyncCorsDiagnosisView | null>(null);
  const [copiedCors, setCopiedCors] = useState("");
  const [resolvingUid, setResolvingUid] = useState("");

  const adopt = (next: SyncStatusView) => {
    setStatus(next);
    if (next.config) setForm((current) => ({ ...current, ...next.config, accessKeyId: current.accessKeyId, secretAccessKey: "", passphrase: "" }));
  };

  useEffect(() => {
    syncApi().status().then(adopt).catch((cause) => {
      const message = safeClientErrorMessage(cause, "");
      if (/404|501|not found|没有开启同步/i.test(message)) setUnsupported(true);
      else setError(message || "读取同步状态失败");
    });
  }, []);

  if (unsupported) {
    return (
      <SettingsGroup label="云同步" testId="sync-settings">
        <div className="ou-settings-item">
          <span className="ou-tile" aria-hidden="true"><Cloud size={16} /></span>
          <div className="ou-settings-item-text">
            <span className="ou-settings-item-label">云同步</span>
            <span className="ou-settings-item-desc">当前运行环境还不能同步：用本机 OfferU（TS 后端）启动后可用。</span>
          </div>
          <div className="ou-settings-item-control"><Pill tone="gray">不可用</Pill></div>
        </div>
      </SettingsGroup>
    );
  }

  const set = <K extends keyof SyncForm>(key: K, value: SyncForm[K]) => setForm((current) => ({ ...current, [key]: value }));
  const configured = Boolean(status?.configured);
  const needsSecret = Boolean(status?.needs_secret);
  const showForm = editing || needsSecret;

  const bucketDone = Boolean(form.bucket.trim());
  const keysDone = configured || Boolean(form.accessKeyId.trim() && form.secretAccessKey);
  const passphraseDone = form.passphrase.length >= 8 || (configured && !needsSecret && !form.passphrase);
  const blocker = !bucketDone
    ? "先填存储桶名称"
    : !keysDone
      ? "填写 Access Key ID 和 Secret"
      : !passphraseDone
        ? "同步口令至少 8 位"
        : "";

  const run = async (kind: "save" | "sync" | "clear") => {
    setBusy(kind);
    setError("");
    setNote("");
    try {
      if (kind === "save") {
        adopt(await syncApi().configure(form));
        setEditing(false);
        setNote("已连接。口令请另外记好：换设备时要用，丢了数据就解不开。");
      } else if (kind === "clear") {
        adopt(await syncApi().disconnect());
        setForm(EMPTY_SYNC_FORM);
        setEditing(false);
      } else {
        const { result, status: next } = await syncApi().now();
        adopt(next);
        const parts = [`拉取 ${result.pulled} 条`, `推送 ${result.pushed} 条`, `上传 ${result.uploaded.objects} 个加密对象`];
        if (result.conflicts) parts.push(`${result.conflicts} 处冲突已保留副本（在文档里）`);
        setNote(`同步完成：${parts.join("，")}。`);
        await refreshAll().catch(() => undefined);
      }
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "同步失败"));
      syncApi().status().then(setStatus).catch(() => undefined);
    } finally {
      setBusy("");
    }
  };

  const mode = syncRuntimeMode();
  const modeNote = mode === "showcase"
    ? "展示站 · 配置、同步状态与凭据仅存内存（刷新后需重新填写）"
    : mode === "local-web"
      ? "网页版 · 配置与同步状态保存在此浏览器 IndexedDB（刷新后仍保留）"
      : "本机伴侣 · 配置保存在本机 0600 文件，记录改动后自动防抖同步";
  const conflicts = status?.unresolved_conflicts ?? [];
  const originLabel = typeof window !== "undefined" ? window.location.origin : "当前页面 origin";

  const applyPreset = (kind: "r2" | "aws") => {
    setEditing(true);
    setError("");
    if (kind === "r2") {
      setForm((current) => ({ ...current, endpoint: "https://<ACCOUNT_ID>.r2.cloudflarestorage.com", region: "auto", pathStyle: true }));
      setNote("已填入 Cloudflare R2 预设：把 <ACCOUNT_ID> 换成你的账户 ID，再填写存储桶与密钥。");
    } else {
      setForm((current) => ({ ...current, endpoint: "", region: "us-east-1", pathStyle: false }));
      setNote("已填入 AWS S3 预设：Endpoint 留空走 AWS 默认地址，按存储桶实际区域调整 Region。");
    }
  };

  const runCors = async () => {
    setCorsBusy(true);
    setCorsError("");
    try {
      const result = await syncApi().diagnoseCors({
        endpoint: form.endpoint.trim(),
        bucket: form.bucket.trim(),
        origin: window.location.origin,
        region: form.region,
        pathStyle: form.pathStyle,
      });
      setCors(result);
    } catch (cause) {
      setCorsError(safeClientErrorMessage(cause, "CORS 诊断失败"));
    } finally {
      setCorsBusy(false);
    }
  };

  const copyCorsTemplate = async (kind: "cloudflare_r2" | "aws_s3") => {
    if (!cors) return;
    try {
      await navigator.clipboard?.writeText(JSON.stringify(cors.cors[kind], null, 2));
      setCopiedCors(kind);
      setNote(`已复制 ${kind === "cloudflare_r2" ? "Cloudflare R2" : "AWS S3"} CORS JSON。`);
    } catch (cause) {
      setCorsError(safeClientErrorMessage(cause, "复制失败"));
    }
  };

  const resolveConflict = async (uid: string, choice: "local" | "remote") => {
    setResolvingUid(uid);
    setError("");
    try {
      const res = await syncApi().resolveConflict(uid, choice);
      if (res && typeof res === "object" && "status" in res && res.status) {
        adopt(res.status as SyncStatusView);
      } else {
        adopt(await syncApi().status());
      }
      setNote(choice === "local" ? "已保留本机版本，下一次同步会推送到云端。" : "已采用云端版本，下一次同步会覆盖本机。");
      await refreshAll().catch(() => undefined);
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "解决同步冲突失败"));
    } finally {
      setResolvingUid("");
    }
  };

  const pill = status?.last_error
    ? <Pill tone="red">出错</Pill>
    : configured
      ? <Pill tone="green">已连接</Pill>
      : <Pill tone="gray">未设置</Pill>;

  const summary = configured
    ? `${status?.config?.bucket}/${status?.config?.prefix} · 上次同步 ${when(status?.last_sync_at ?? null)}${typeof status?.pending === "number" && status.pending ? ` · ${status.pending} 条待同步` : ""}`
    : `同步到你自己的 S3 / R2 存储桶，上传前在本机加密${mode === "showcase" ? "（展示站：同步演示数据）" : ""}`;

  return (
    <SettingsGroup label="云同步" testId="sync-settings" note={configured ? undefined : "桶里只有加密后的数据，OfferU 和存储商都看不到内容。"}>
      <div className="ou-settings-item">
        <span className="ou-tile" aria-hidden="true"><Cloud size={16} /></span>
        <div className="ou-settings-item-text">
          <span className="ou-settings-item-label flex flex-wrap items-center gap-2">云同步 {pill}</span>
          <span className="ou-settings-item-desc">{summary}</span>
          <span className="ou-settings-item-desc" data-testid="sync-runtime-mode">{modeNote}</span>
        </div>
        <div className="ou-settings-item-control">
          {!needsSecret && (
            <button
              type="button"
              className="ou-text-button ou-disclosure-trigger"
              data-testid="sync-setup-toggle"
              aria-expanded={showForm}
              aria-controls="sync-form"
              onClick={() => setEditing((value) => !value)}
            >
              {configured ? "存储桶设置" : "设置云同步"}
              <ChevronRight size={14} aria-hidden="true" className="ou-disclosure-chevron" />
            </button>
          )}
          {configured && (
            <Button variant="primary" onClick={() => void run("sync")} disabled={Boolean(busy) || needsSecret}>
              {busy === "sync" ? "同步中…" : "立即同步"}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 px-4 pb-3" data-testid="sync-presets">
        <span className="text-xs text-[var(--ou-text-secondary)]">快速预设：</span>
        <Button type="button" variant="ghost" size="sm" data-testid="sync-preset-r2" onClick={() => applyPreset("r2")}>Cloudflare R2</Button>
        <Button type="button" variant="ghost" size="sm" data-testid="sync-preset-aws" onClick={() => applyPreset("aws")}>AWS S3</Button>
      </div>

      {conflicts.length > 0 && (
        <div className="ou-sheet mx-4 mb-3 space-y-2 p-3" data-testid="sync-conflicts">
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone="yellow">同步冲突 {conflicts.length} 条</Pill>
            <span className="text-xs text-[var(--ou-text-secondary)]">同一字段在多台设备上被改成不同值；左右对比后选择保留哪一边。</span>
          </div>
          {conflicts.map((conflict) => (
            <article key={conflict.uid} className="ou-canvas-well space-y-2 p-3" data-testid={`sync-conflict-${conflict.uid}`}>
              <p className="text-xs font-semibold text-[var(--ou-text-primary)]">{conflict.type} · {conflict.fields.join("、")}</p>
              {conflict.fields.map((field) => (
                <div key={field} className="grid gap-2 md:grid-cols-2">
                  <div className="border border-[var(--ou-line-separator)] p-2">
                    <p className="text-xs text-[var(--ou-text-tertiary)]">本机 · {field}</p>
                    <p className="break-words text-xs text-[var(--ou-text-primary)]" data-testid={`sync-conflict-local-${conflict.uid}-${field}`}>{conflictValue(conflict.local, field)}</p>
                  </div>
                  <div className="border border-[var(--ou-line-separator)] p-2">
                    <p className="text-xs text-[var(--ou-text-tertiary)]">云端 · {field}</p>
                    <p className="break-words text-xs text-[var(--ou-text-primary)]" data-testid={`sync-conflict-remote-${conflict.uid}-${field}`}>{conflictValue(conflict.remote, field)}</p>
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="secondary" size="sm" disabled={Boolean(resolvingUid)} onClick={() => void resolveConflict(conflict.uid, "local")} data-testid={`sync-keep-local-${conflict.uid}`}>
                  {resolvingUid === conflict.uid ? "处理中…" : "保留本机"}
                </Button>
                <Button type="button" variant="secondary" size="sm" disabled={Boolean(resolvingUid)} onClick={() => void resolveConflict(conflict.uid, "remote")} data-testid={`sync-use-remote-${conflict.uid}`}>
                  采用云端
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}

      <div className="ou-sheet mx-4 mb-3 space-y-2 p-3" data-testid="sync-cors-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[var(--ou-text-primary)]">CORS 诊断</p>
            <p className="text-xs text-[var(--ou-text-secondary)]">发送真实 OPTIONS 预检（Origin: {originLabel}），检查存储桶是否允许浏览器端 PUT，并给出可复制的 R2 / AWS 模板。</p>
          </div>
          <Button type="button" variant="secondary" size="sm" disabled={corsBusy || !form.bucket.trim()} onClick={() => void runCors()} data-testid="sync-cors-diagnose">
            {corsBusy ? "检测中…" : "CORS 诊断"}
          </Button>
        </div>
        {corsError && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{corsError}</p>}
        {cors && (
          <div className="space-y-2" data-testid="sync-cors-result">
            <p role="status" className={`text-xs ${cors.ok ? "text-[var(--ou-tone-green-text)]" : "text-[var(--ou-tone-red-text)]"}`}>{cors.message}</p>
            <p className="text-xs text-[var(--ou-text-secondary)]" data-testid="sync-cors-probe">
              {cors.probe === "browser_get"
                ? `浏览器 GET ${cors.request_url} → HTTP ${cors.status ?? "无响应"} · 由浏览器强制校验 CORS（响应头不可由脚本读取）`
                : `OPTIONS ${cors.request_url} → HTTP ${cors.status ?? "无响应"} · Allow-Origin: ${cors.allow_origin ?? "缺失"} · Allow-Methods: ${cors.allow_methods ?? "缺失"}`}
            </p>
            {(["cloudflare_r2", "aws_s3"] as const).map((kind) => (
              <div key={kind} className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ou-text-primary)]">{kind === "cloudflare_r2" ? "Cloudflare R2 CORS JSON" : "AWS S3 CORS JSON"}</span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => void copyCorsTemplate(kind)} data-testid={`sync-copy-cors-${kind}`}>
                    {copiedCors === kind ? "已复制" : "复制"}
                  </Button>
                </div>
                <pre className="overflow-x-auto text-xs text-[var(--ou-text-secondary)]" data-testid={`sync-cors-template-${kind}`}>{JSON.stringify(cors.cors[kind], null, 2)}</pre>
              </div>
            ))}
          </div>
        )}
      </div>

      <DisclosurePanel open={showForm} id="sync-form">
        <form
          className="ou-sync-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!blocker && !busy) void run("save");
          }}
        >
          {needsSecret && <p className="ou-settings-callout" data-tone="yellow">页面刷新过：Secret 和口令只存在内存里，请重新填写后保存。</p>}
          <Step n={1} title="存储桶" done={bucketDone}>
            <div className="ou-sync-step-fields">
              <Field label="Endpoint" hint="R2 填账户的 r2.cloudflarestorage.com 地址；AWS 留空">
                {(id) => <Input id={id} value={form.endpoint} onChange={(e) => set("endpoint", e.target.value)} placeholder="https://…" autoComplete="off" spellCheck={false} />}
              </Field>
              <Field label="存储桶">
                {(id) => <Input id={id} value={form.bucket} onChange={(e) => set("bucket", e.target.value)} placeholder="offeru-sync" autoComplete="off" spellCheck={false} />}
              </Field>
            </div>
          </Step>
          <Step n={2} title="访问密钥" done={keysDone}>
            <div className="ou-sync-step-fields">
              <Field label="Access Key ID" hint={configured ? "留空沿用已保存的" : undefined}>
                {(id) => <Input id={id} value={form.accessKeyId} onChange={(e) => set("accessKeyId", e.target.value)} autoComplete="off" spellCheck={false} />}
              </Field>
              <Field label="Secret Access Key" hint={configured ? "留空沿用已保存的" : "只存在本机"}>
                {(id) => <Input id={id} type="password" value={form.secretAccessKey} onChange={(e) => set("secretAccessKey", e.target.value)} autoComplete="off" />}
              </Field>
            </div>
          </Step>
          <Step n={3} title="加密口令" done={passphraseDone}>
            <div className="ou-sync-step-fields">
              <Field label="同步口令" hint="所有设备用同一个；忘了就解不开，OfferU 也找不回">
                {(id) => <Input id={id} type="password" value={form.passphrase} onChange={(e) => set("passphrase", e.target.value)} placeholder="至少 8 位" autoComplete="new-password" />}
              </Field>
            </div>
          </Step>
          <div className="ou-sync-step">
            <span aria-hidden="true" />
            <button
              type="button"
              className="ou-text-button ou-disclosure-trigger justify-self-start"
              data-testid="sync-advanced-toggle"
              aria-expanded={advanced}
              aria-controls="sync-advanced"
              onClick={() => setAdvanced((value) => !value)}
            >
              高级
              <ChevronRight size={14} aria-hidden="true" className="ou-disclosure-chevron" />
            </button>
            <div className="col-start-2">
              <DisclosurePanel open={advanced} id="sync-advanced">
                <div className="ou-sync-advanced">
                  <div className="ou-sync-step-fields">
                    <Field label="区域" hint="R2 填 auto">
                      {(id) => <Input id={id} value={form.region} onChange={(e) => set("region", e.target.value)} autoComplete="off" spellCheck={false} />}
                    </Field>
                    <Field label="前缀" hint="桶里的目录">
                      {(id) => <Input id={id} value={form.prefix} onChange={(e) => set("prefix", e.target.value)} autoComplete="off" spellCheck={false} />}
                    </Field>
                  </div>
                  <label className="ou-sync-pathstyle">
                    <span>路径风格地址<span className="ou-settings-hint"> · R2 / MinIO 保持打开</span></span>
                    <Switch checked={form.pathStyle} onCheckedChange={(value) => set("pathStyle", value)} aria-label="路径风格地址" />
                  </label>
                  <p className="ou-settings-hint">浏览器里同步需要先给存储桶配置 CORS，见 docs/sync.md。</p>
                </div>
              </DisclosurePanel>
            </div>
          </div>
          <div className="ou-sync-footer">
            <p className="ou-settings-hint" id="sync-save-reason" aria-live="polite">{blocker}</p>
            {configured && (
              <button type="button" className="ou-text-button" data-tone="danger" onClick={() => void run("clear")} disabled={Boolean(busy)}>
                断开
              </button>
            )}
            <Button type="submit" variant={configured ? "secondary" : "primary"} disabled={Boolean(busy) || Boolean(blocker)} aria-describedby={blocker ? "sync-save-reason" : undefined}>
              {busy === "save" ? "连接中…" : "保存并连接"}
            </Button>
          </div>
          {error && <p className="ou-settings-error text-right" role="alert">{error}</p>}
        </form>
      </DisclosurePanel>

      {!showForm && (error || status?.last_error) && (
        <p className="ou-settings-error px-4 pb-3" role="alert">{error || status?.last_error?.message}</p>
      )}
      {showForm && !error && status?.last_error && (
        <p className="ou-settings-error px-4 pb-3" role="alert">{status.last_error.message}</p>
      )}
      {note && !error && <p className="ou-settings-status px-4 pb-3" role="status">{note}</p>}
    </SettingsGroup>
  );
}
