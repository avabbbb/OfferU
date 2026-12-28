"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FolderArchive, KeyRound } from "lucide-react";
import { todayIso } from "@offeru/core";

import { Button, Dialog, Field, Input, StatusLine, Switch, type IslandState } from "@/components/ui";
import { dataExportApi, type DataExportSummary, type DataImportReport } from "@/lib/api";
import { applyUiPrefs, collectUiPrefs, saveBlob } from "@/lib/dataExport";
import { isLocalWebRuntime } from "@/lib/local/mode";
import { safeClientErrorMessage } from "@/lib/safe-error";
import { DisclosurePanel, SettingsGroup, SettingsItem } from "./SettingsLayout";

const MIN_PASSPHRASE = 8;

function countText(counts: Record<string, number>, attachments: number): string {
  return `岗位 ${counts.job ?? 0}、事项 ${counts.event ?? 0}、文档 ${counts.doc ?? 0}、记忆 ${counts.memory ?? 0}、附件 ${attachments}`;
}

function secretsText(summary: DataExportSummary): string {
  if (summary.secrets) return `密钥和授权已加密（${summary.secret_items.join("、")}）`;
  return summary.secret_items.length ? "没有带密钥和授权" : "";
}

function importText(report: DataImportReport): string {
  const records = `新建 ${report.created.length}、更新 ${report.updated.length}、没变 ${report.unchanged}`;
  const extra = report.errors.length ? `，${report.errors.length} 个文件有问题没导入` : "";
  const secrets = report.secrets === "restored"
    ? "密钥和授权已恢复"
    : report.not_restored.length ? `${report.not_restored.join("、")}没有恢复${report.secrets === "skipped" ? "（要填导出口令）" : "（导出时没带）"}` : "";
  return [`${records}${extra}`, secrets].filter(Boolean).join("；");
}

/** A passphrase input; the value never leaves this component except into the request. */
function PassphraseField({ value, onChange, label, hint, testId }: { value: string; onChange: (value: string) => void; label: string; hint: string; testId: string }) {
  return (
    <Field label={label} hint={hint}>
      {(id) => (
        <Input id={id} data-testid={testId} type="password" value={value} onChange={(event) => onChange(event.target.value)} autoComplete="new-password" spellCheck={false} />
      )}
    </Field>
  );
}

/**
 * 设置 › 数据 ›「导出全部数据」(docs/vault.md). Everything OfferU keeps, as a folder of plain files:
 * records as Markdown, settings, attachments, Agent history; keys only when the user sets a passphrase.
 * Desktop writes a folder (+ a zip next to it) through the companion; the web build downloads a zip.
 * 「从导出恢复」 brings an export back (desktop: a folder path; web: the zip).
 */
export function DataExportCard() {
  const localWeb = isLocalWebRuntime();
  const switchId = useId();
  const [dir, setDir] = useState("");
  const [withSecrets, setWithSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [status, setStatus] = useState<{ state: IslandState; text: string } | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const busy = status?.state === "busy";
  const passphraseError = withSecrets && passphrase.length > 0 && passphrase.length < MIN_PASSPHRASE ? `至少 ${MIN_PASSPHRASE} 个字符` : null;
  const blocked = busy || (withSecrets && passphrase.length < MIN_PASSPHRASE);

  useEffect(() => {
    if (localWeb) return;
    dataExportApi.target().then((target) => setDir((current) => current || target.dir)).catch(() => undefined);
  }, [localWeb]);

  const run = async () => {
    const body = { passphrase: withSecrets ? passphrase : undefined, ui: collectUiPrefs() };
    setStatus({ state: "busy", text: localWeb ? "正在打包…" : "正在写入文件夹…" });
    try {
      if (localWeb) {
        const { blob, summary } = await dataExportApi.zip(body);
        saveBlob(blob, `OfferU-数据-${todayIso().replace(/-/g, "")}.zip`);
        setStatus({ state: "done", text: [`已下载 zip：${countText(summary.counts, summary.attachments)}`, secretsText(summary)].filter(Boolean).join("；") });
      } else {
        const result = await dataExportApi.exportToFolder({ ...body, dir: dir.trim() || undefined });
        setDir(result.dir);
        setStatus({ state: "done", text: [`已导出到 ${result.dir}（另存 .zip）：${countText(result.summary.counts, result.summary.attachments)}`, secretsText(result.summary)].filter(Boolean).join("；") });
      }
      // The passphrase is not kept around after use; the switch goes back off with it.
      setPassphrase("");
      setWithSecrets(false);
    } catch (cause) {
      setStatus({ state: "error", text: safeClientErrorMessage(cause, localWeb ? "打包失败，请稍后重试" : "导出失败，请换一个空文件夹再试") });
    }
  };

  return (
    <SettingsGroup
      label="导出全部数据"
      testId="data-export"
      note="文件就是数据本身：可以用 Obsidian 或任何编辑器打开，Claude Code / Codex 也能直接读。改过的文件可以从这里恢复回 OfferU。"
      action={
        <button type="button" className="ou-text-button" data-testid="data-import-open" onClick={() => setRestoreOpen(true)}>
          从导出恢复…
        </button>
      }
    >
      <SettingsItem
        icon={<FolderArchive size={16} />}
        label="全部数据，一个文件夹"
        description="岗位、事项、文档、记忆和档案各是一篇 Markdown；附件、设置、Agent 对话一起带上。只导出，不改 OfferU 里的数据。"
      />
      <SettingsItem
        icon={<KeyRound size={16} />}
        label="包含密钥和授权（需设口令）"
        description="模型 Key、邮箱授权码、同步密钥和口令加密成一个文件，恢复时输入同一个口令。"
        htmlFor={switchId}
        testId="data-export-secrets"
      >
        <Switch id={switchId} checked={withSecrets} onCheckedChange={setWithSecrets} aria-label="包含密钥和授权" data-testid="data-export-secrets-switch" />
      </SettingsItem>
      <DisclosurePanel open={withSecrets}>
        <div className="px-4 pb-2">
          <PassphraseField
            label="导出口令"
            hint={passphraseError ?? `至少 ${MIN_PASSPHRASE} 个字符。OfferU 不保存它，忘了就解不开这份导出里的密钥。`}
            value={passphrase}
            onChange={setPassphrase}
            testId="data-export-passphrase"
          />
        </div>
      </DisclosurePanel>
      {!localWeb && (
        <div className="px-4 pb-2">
          <Field label="导出到" hint="空文件夹，或之前导出过的文件夹；旁边会另存一份同名 .zip">
            {(id) => (
              <Input
                id={id}
                data-testid="data-export-dir"
                value={dir}
                onChange={(event) => setDir(event.target.value)}
                placeholder="~/Documents/OfferU 数据"
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
        </div>
      )}
      <div className="flex flex-col gap-2 px-4 pb-3">
        <div className="ou-settings-actions">
          <Button data-testid="data-export-run" onClick={() => void run()} disabled={blocked}>
            {localWeb ? "下载 zip" : "导出到文件夹"}
          </Button>
        </div>
        {status && <StatusLine key={status.text} state={status.state} testId="data-export-status">{status.text}</StatusLine>}
      </div>
      <RestoreDialog open={restoreOpen} onOpenChange={setRestoreOpen} defaultDir={dir} />
    </SettingsGroup>
  );
}

function RestoreDialog({ open, onOpenChange, defaultDir }: { open: boolean; onOpenChange: (open: boolean) => void; defaultDir: string }) {
  const localWeb = isLocalWebRuntime();
  const fileRef = useRef<HTMLInputElement>(null);
  const [dir, setDir] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [status, setStatus] = useState<{ state: IslandState; text: string } | null>(null);
  const busy = status?.state === "busy";

  useEffect(() => {
    if (open) {
      setDir((current) => current || defaultDir);
      setStatus(null);
    }
  }, [open, defaultDir]);

  const restore = async () => {
    setStatus({ state: "busy", text: "正在恢复…" });
    try {
      const report = localWeb
        ? await dataExportApi.importZip(file!, passphrase || undefined)
        : await dataExportApi.importFolder({ dir: dir.trim(), passphrase: passphrase || undefined });
      applyUiPrefs(report.ui);
      setPassphrase("");
      setStatus({ state: "done", text: importText(report) });
      void import("@/lib/core").then(({ refreshAll }) => refreshAll()).catch(() => undefined);
    } catch (cause) {
      setStatus({ state: "error", text: safeClientErrorMessage(cause, "恢复失败") });
    }
  };

  const ready = localWeb ? Boolean(file) : Boolean(dir.trim());
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="从导出恢复"
      description="按 uid 新建或更新记录（每条都能在「最近改动」撤销），设置和附件一起放回。不会删除 OfferU 里已有、导出里没有的记录。"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{status?.state === "done" ? "完成" : "取消"}</Button>
          <Button variant="primary" data-testid="data-import-run" onClick={() => void restore()} disabled={busy || !ready}>恢复</Button>
        </>
      }
    >
      <div className="mt-3 flex flex-col gap-3">
        {localWeb ? (
          <Field label="导出的 zip" hint={file ? file.name : "选「导出全部数据」下载的那个 .zip"}>
            {(id) => (
              <div className="ou-settings-actions">
                <input id={id} ref={fileRef} type="file" accept=".zip,application/zip" className="sr-only" data-testid="data-import-file"
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
                <Button size="sm" onClick={() => fileRef.current?.click()}>{file ? "换一个文件" : "选择文件"}</Button>
              </div>
            )}
          </Field>
        ) : (
          <Field label="导出的文件夹" hint="之前「导出全部数据」写出的文件夹">
            {(id) => (
              <Input id={id} data-testid="data-import-dir" value={dir} onChange={(event) => setDir(event.target.value)} autoComplete="off" spellCheck={false} />
            )}
          </Field>
        )}
        <PassphraseField
          label="导出口令（可不填）"
          hint="导出时设了口令才需要；不填只恢复数据和不含密钥的设置。口令不对时什么都不会写入。"
          value={passphrase}
          onChange={setPassphrase}
          testId="data-import-passphrase"
        />
        {status && <StatusLine key={status.text} state={status.state} testId="data-import-status">{status.text}</StatusLine>}
      </div>
    </Dialog>
  );
}
