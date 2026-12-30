// Outlook 网页版（outlook.live.com / outlook.office.com / outlook.office365.com）。
// 写信在弹层里填收件人 / 主题 / contenteditable 正文 / 附件；只填不发，发送永远由用户自己点。
// 选择器先试稳定的 aria-label / data-testid，再退回 class 片段。
import type { ComposeRequest } from "../contract.js";
import {
  composeRoot, findClickableByText, findEditable, findLabeledInput, linksIn, pickFileInput, queryFirst, readableText, reachableDocuments,
} from "../dom.js";
import type { WebmailAdapter } from "./types.js";

const SUBJECT = ['input[aria-label="主题"]', 'input[placeholder*="主题"]', 'input[aria-label*="Subject" i]', 'input[placeholder*="subject" i]', ".subject-input"];
const TO = ['input[aria-label="收件人"]', 'input[placeholder*="收件人"]', 'input[aria-label*="To" i]', '[class*="recipient"] input', '[class*="to-field"] input'];
const CC = ['input[aria-label="抄送"]', 'input[aria-label="Cc" i]', 'input[aria-label^="Cc " i]', '.cc-field input'];
const BCC = ['input[aria-label="密送"]', 'input[aria-label="密件抄送"]', 'input[aria-label="Bcc" i]', 'input[aria-label^="Bcc " i]', '.bcc-field input'];
const BODY = ['div[role="textbox"][contenteditable="true"][aria-label*="正文"]', 'div[role="textbox"][contenteditable="true"][aria-label*="Message" i]', 'div[role="textbox"][contenteditable="true"]'];

const READ_SUBJECT = ['[data-testid="message-subject"]', '[role="heading"][aria-level="2"]', 'div[role="heading"]', "h1"];
const READ_FROM = ['[data-testid="message-sender"]', '[class*="sender"] [title*="@"]', 'span[title*="@"]'];
const READ_DATE = ['[data-testid="message-date"]', "time", '[class*="date"]'];
const READ_BODY = ['[data-testid="message-body"]', 'div[role="document"]', ".allowTextSelection", '[aria-label="邮件正文"]'];

function formatSender(element: Element | null): string {
  if (!element) return "";
  const rawText = (element.textContent ?? "").replace(/\s+/g, " ").trim();
  const title = element.getAttribute("title")?.trim() ?? "";
  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(title || rawText)?.[0] ?? "";
  const name = rawText.replace(/<[^>]*>/g, "").trim();
  if (email && name && !name.includes(email)) return `${name} <${email}>`;
  if (name.includes("@")) return name;
  return email || name || title;
}

export const outlookAdapter: WebmailAdapter = {
  id: "outlook",
  label: "Outlook",
  hosts: ["outlook.live.com", "outlook.office.com", "outlook.office365.com"],
  composeUrl(request: ComposeRequest) {
    const params = new URLSearchParams({ to: request.to, subject: request.subject, body: request.body });
    if (request.cc.length) params.set("cc", request.cc.join(","));
    return `https://outlook.live.com/mail/0/deeplink/compose?${params.toString()}`;
  },
  findCompose(doc) {
    for (const scope of reachableDocuments(doc)) {
      const subject = queryFirst<HTMLInputElement>(scope, SUBJECT) ?? findLabeledInput(scope, ["主题", "Subject"]);
      if (!subject) continue;
      const root = composeRoot(subject, ['[role="dialog"]', "form"]);
      return {
        root,
        subject,
        to: queryFirst<HTMLInputElement>(root, TO) ?? findLabeledInput(root, ["收件人", "To"]),
        cc: queryFirst<HTMLInputElement>(root, CC),
        bcc: queryFirst<HTMLInputElement>(root, BCC),
        body: findEditable(root, BODY),
        file: pickFileInput([root, scope], ['input[type="file"][aria-label*="附加"]', 'input[type="file"][aria-label*="Attach" i]', 'input[type="file"]']),
      };
    }
    return null;
  },
  openCompose(doc) {
    const button = queryFirst<HTMLElement>(doc, [
      '[data-testid="new-mail"]',
      'button[aria-label*="新邮件"]',
      'button[aria-label*="New mail" i]',
    ]) ?? findClickableByText(doc, ["新邮件", "新建邮件", "New mail"]);
    if (!button) return false;
    button.click();
    return true;
  },
  readOpen(doc) {
    const docs = reachableDocuments(doc);
    const subject = queryFirst(docs, READ_SUBJECT);
    const body = queryFirst(docs, READ_BODY);
    if (!subject || !body) return null;
    const sender = queryFirst(docs, READ_FROM);
    const date = queryFirst(docs, READ_DATE);
    const msgHost = body.closest<HTMLElement>("[data-message-id], [data-messageid], [data-conversation-id]");
    const messageId = msgHost?.getAttribute("data-message-id")
      || msgHost?.getAttribute("data-messageid")
      || msgHost?.getAttribute("data-conversation-id")
      || undefined;
    const threadId = msgHost?.getAttribute("data-conversation-id") || undefined;
    return {
      from: formatSender(sender),
      subject: subject.textContent?.trim() ?? "",
      date: date?.getAttribute("datetime") || date?.textContent?.trim() || "",
      text: readableText(body),
      links: linksIn(body),
      ...(messageId ? { messageId } : {}),
      ...(threadId ? { threadId } : {}),
      bodyScope: "full",
    };
  },
  scanInbox(doc, limit = 25) {
    const out = [];
    for (const scope of reachableDocuments(doc)) {
      const rows = Array.from(scope.querySelectorAll<HTMLElement>('[role="option"][data-message-id], [role="option"][data-conversation-id], [role="listbox"] [role="option"]')).slice(0, limit);
      for (const row of rows) {
        const senderEl = row.querySelector<HTMLElement>('[data-testid="sender"], [class*="sender"], [title*="@"]');
        const subjectEl = row.querySelector<HTMLElement>('[data-testid="subject"], [class*="subject"]');
        const subject = subjectEl?.textContent?.trim() || "";
        const snippet = row.querySelector<HTMLElement>('[data-testid="preview"], [class*="preview"], [class*="snippet"]')?.textContent?.trim() || "";
        const date = row.querySelector<HTMLElement>('[data-testid="date"], time, [class*="date"], [class*="time"]')?.textContent?.trim() || "";
        const messageId = row.getAttribute("data-message-id")
          || row.getAttribute("data-conversation-id")
          || undefined;
        if (!subject && !snippet) continue;
        out.push({
          from: formatSender(senderEl),
          subject,
          date,
          text: snippet || subject,
          links: [],
          ...(messageId ? { messageId } : {}),
          bodyScope: "snippet" as const,
          rowElement: subjectEl ?? row,
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  },
  returnToInbox(doc) {
    const backBtn = queryFirst<HTMLElement>(doc, [
      'button[aria-label*="返回"]',
      'button[aria-label*="Back" i]',
      '[data-testid="back-to-inbox"]',
    ]) ?? findClickableByText(doc, ["返回", "Back"]);
    if (!backBtn) return false;
    backBtn.click();
    return true;
  },
};
