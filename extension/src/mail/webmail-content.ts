// 邮箱网页（Gmail / QQ / 163 / Outlook）上的内容脚本主体。
// 1. 写信：本标签页是 OfferU 打开的，就向后台取待填草稿，等写信表单出现后填好，浮层告诉用户检查后自己点发送。
// 2. 读信：用户打开了一封邮件时，右下角出「交给 OfferU」；点了才读这一封交给 OfferU。不扫描收件箱。
import { base64ToBytes, isJobRelevantEmail, stableMessageId, type ComposeRequest } from "./contract.js";
import { attachmentFile, fallbackText, fillCompose, waitForAttachmentName, waitForCompose, type FillReport } from "./compose.js";
import { copyText, MailOverlay } from "./overlay.js";
import { adapterForHost, type InboxScanRow, type OpenMessage, type WebmailAdapter } from "./providers/index.js";

export interface WebmailRuntime {
  send(message: unknown): Promise<Record<string, unknown> | undefined>;
  onMessage?(listener: (message: unknown) => unknown): void;
}

function download(request: ComposeRequest, doc: Document): void {
  if (!request.attachment) return;
  const blob = new Blob([base64ToBytes(request.attachment.base64) as BlobPart], { type: request.attachment.type });
  const url = URL.createObjectURL(blob);
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.download = request.attachment.name;
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export async function runPendingCompose(doc: Document, adapter: WebmailAdapter, runtime: WebmailRuntime, overlay: MailOverlay): Promise<FillReport | null> {
  const response = await runtime.send({ type: "OFFERU_MAIL_COMPOSE_TAKE" });
  const request = response?.compose as ComposeRequest | null | undefined;
  if (!request) return null;
  const onCopy = () => copyText(fallbackText(request, null), doc);
  const onDownload = request.attachment ? () => download(request, doc) : undefined;
  const fields = await waitForCompose(doc, adapter);
  if (!fields) {
    // 多半是还没登录：草稿留着，登录后页面重载会再填。
    overlay.showCompose({
      provider: adapter.label,
      report: null,
      message: `没找到${adapter.label}的写信页。先在这个标签页登录，登录后 OfferU 会接着填；也可以先复制邮件内容。`,
      onCopy,
      onDownload,
    });
    return null;
  }
  const file = attachmentFile(request);
  const report = fillCompose(fields, request, file);
  await runtime.send({ type: "OFFERU_MAIL_COMPOSE_DONE" });
  const show = () => overlay.showCompose({
    provider: adapter.label,
    report,
    onCopy: () => copyText(fallbackText(request, report), doc),
    onDownload,
  });
  show();
  const attach = report.steps.find((step) => step.field === "attachment");
  if (file && attach?.ok && (await waitForAttachmentName(doc, file.name))) {
    attach.note = `已附上 ${file.name}`;
    show();
  }
  return report;
}

/** 读信页出现时挂「交给 OfferU」，离开时收起。 */
export function watchOpenMessages(doc: Document, adapter: WebmailAdapter, runtime: WebmailRuntime, overlay: MailOverlay): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let shown = false;
  const check = () => {
    timer = null;
    const open = adapter.readOpen(doc);
    if (open && !shown) {
      shown = true;
      overlay.showHandoff(async () => {
        const message = adapter.readOpen(doc);
        if (!message) return "没读到这封邮件";
        const result = await runtime.send({ type: "OFFERU_MAIL_HANDOFF", message });
        if (!result?.ok) return String(result?.error || "没交出去，再点一次");
        return result.delivered === "tab" ? "已交给 OfferU" : "已打开 OfferU";
      });
    } else if (!open && shown && overlay.hasHandoff()) {
      shown = false;
      overlay.close();
    }
  };
  const observer = new MutationObserver(() => {
    if (!timer) timer = setTimeout(check, 800);
  });
  observer.observe(doc.body ?? doc.documentElement, { childList: true, subtree: true });
  check();
  return () => observer.disconnect();
}

function stripRowElement(row: InboxScanRow): OpenMessage {
  const { rowElement: _rowEl, ...rest } = row;
  return rest;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 两阶段只读扫描：
 * - 第一阶段：读当前收件箱可见列表 + 稳定 messageId（绝不依赖列表下标）+ 零 Token 求职相关性预筛。
 * - 第二阶段（仅 fetchFullBody=true 且非写信页时）：只对新发现的求职相关邮件（最多 5 封且摘要缺少链接/完整正文）
 *   短暂打开读信区提取完整正文与所有会议/笔试链接，随后返回收件箱；绝不触碰无关邮件或发送/删除按钮。
 */
export async function scanWebmailTwoStage(
  win: Pick<Window, "document" | "location" | "history">,
  adapter: WebmailAdapter,
  options: {
    limit?: number;
    fetchFullBody?: boolean;
    jobOnly?: boolean;
    skipMessageIds?: readonly string[];
    maxDeepFetch?: number;
    settleMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<{
  ok: true;
  provider: WebmailAdapter["id"];
  url: string;
  messages: OpenMessage[];
  stage2_fetched: number;
  skipped_known: number;
}> {
  const limit = Math.max(1, Math.min(40, Number(options.limit) || 25));
  const skipSet = new Set(options.skipMessageIds ?? []);
  const pause = options.sleep ?? wait;
  const settleMs = options.settleMs ?? 250;
  const maxDeepFetch = Math.max(0, Math.min(5, options.maxDeepFetch ?? 5));
  const results: OpenMessage[] = [];
  const seen = new Set<string>();
  let skippedKnown = 0;
  let stage2Fetched = 0;

  const open = adapter.readOpen(win.document);
  if (open && (open.subject || open.text)) {
    const id = stableMessageId({ ...open, provider: adapter.id });
    if (skipSet.has(id)) {
      skippedKnown += 1;
    } else if (!options.jobOnly || isJobRelevantEmail(open)) {
      seen.add(id);
      results.push({ ...open, messageId: id, bodyScope: "full" });
    }
  }

  const rawRows = adapter.scanInbox?.(win.document, limit) ?? [];
  const candidates: Array<{ id: string; row: InboxScanRow; jobRelevant: boolean }> = [];
  for (const row of rawRows) {
    const id = stableMessageId({ ...row, provider: adapter.id });
    if (seen.has(id)) continue;
    if (skipSet.has(id)) {
      skippedKnown += 1;
      continue;
    }
    const jobRelevant = isJobRelevantEmail(row);
    if (options.jobOnly && !jobRelevant) continue;
    seen.add(id);
    candidates.push({ id, row, jobRelevant });
    if (results.length + candidates.length >= limit) break;
  }

  // Passive scans (fetchFullBody !== true) read only the inbox list: zero row clicks, zero history.back().
  const canDeepFetch = options.fetchFullBody === true && !adapter.findCompose(win.document) && !open;

  for (const candidate of candidates) {
    let finalMsg: OpenMessage = { ...stripRowElement(candidate.row), messageId: candidate.id, bodyScope: "snippet" };
    const needsFullBody = canDeepFetch
      && candidate.jobRelevant
      && stage2Fetched < maxDeepFetch
      && candidate.row.rowElement
      && !/https?:\/\//i.test(finalMsg.text);

    if (needsFullBody && candidate.row.rowElement) {
      try {
        candidate.row.rowElement.click();
        let opened: OpenMessage | null = null;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await pause(settleMs);
          const probe = adapter.readOpen(win.document);
          if (probe && probe.text && (!candidate.row.subject || probe.subject.includes(candidate.row.subject.slice(0, 12)))) {
            opened = probe;
            break;
          }
        }
        if (opened) {
          finalMsg = {
            ...finalMsg,
            from: opened.from || finalMsg.from,
            subject: opened.subject || finalMsg.subject,
            date: opened.date || finalMsg.date,
            text: opened.text || finalMsg.text,
            links: opened.links.length ? opened.links : finalMsg.links,
            messageId: candidate.id,
            threadId: opened.threadId ?? finalMsg.threadId,
            bodyScope: "full",
          };
          stage2Fetched += 1;
        }
        if (!adapter.returnToInbox?.(win.document)) {
          try { win.history?.back(); } catch { /* ignore */ }
        }
        await pause(settleMs);
      } catch {
        // 第二阶段任一步骤异常均安全退回第一阶段摘要，不影响整体同步
      }
    }
    results.push(finalMsg);
  }

  return {
    ok: true,
    provider: adapter.id,
    url: win.location.href,
    messages: results.slice(0, limit),
    stage2_fetched: stage2Fetched,
    skipped_known: skippedKnown,
  };
}

export function startWebmail(win: Window, runtime: WebmailRuntime): boolean {
  if (win.top !== win) return false;
  const adapter = adapterForHost(win.location.hostname);
  if (!adapter) return false;
  const overlay = new MailOverlay(win.document);
  runtime.onMessage?.((message) => {
    const req = message as {
      type?: string;
      limit?: number;
      fetchFullBody?: boolean;
      jobOnly?: boolean;
      skipMessageIds?: string[];
    } | null;
    if (req?.type !== "OFFERU_MAIL_SCAN_PAGE") return undefined;
    return scanWebmailTwoStage(win, adapter, {
      limit: req.limit,
      fetchFullBody: req.fetchFullBody === true,
      jobOnly: Boolean(req.jobOnly),
      skipMessageIds: Array.isArray(req.skipMessageIds) ? req.skipMessageIds : undefined,
    });
  });
  void runPendingCompose(win.document, adapter, runtime, overlay)
    .catch(() => undefined)
    .finally(() => watchOpenMessages(win.document, adapter, runtime, overlay));
  return true;
}
