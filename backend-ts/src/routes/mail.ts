import type { Context, Hono } from "hono";

import { CoreError, MAIL_UNSUPPORTED, rewriteMailDraft } from "@offeru/core";

import {
  jsonBody,
  type AppEnv,
  type MailCheck,
  type MailRuntime,
  type MailStatusView,
  type MailTestResult,
} from "../app-context";

export type { MailCheck, MailRuntime, MailStatusView, MailTestResult };

/**
 * 设置 › 邮箱. The account (address + 授权码 + servers) lives with the runtime that can reach
 * IMAP / SMTP — the desktop companion's local file — injected as AppDeps.mail. This module only
 * parses and maps; it stays Worker-safe. Without AppDeps.mail (web, Worker) every route answers 501.
 *
 *   GET  /api/mail/status     -> MailStatusView (never the password)
 *   POST /api/mail/test       {provider, address, password, imap?, smtp?} | {} (the saved account) -> MailTestResult
 *   POST /api/mail/configure  {provider, address, password, imap?, smtp?} (tested, saved only when both work) | {clear: true}
 */

function runtime(c: Context<AppEnv>): MailRuntime {
  const mail = c.get("deps").mail;
  if (!mail) throw new CoreError(MAIL_UNSUPPORTED, "unsupported");
  return mail;
}

async function form(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const body = await jsonBody(c);
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

export function registerMail(app: Hono<AppEnv>): void {
  app.get("/api/mail/status", async (c) => c.json(await runtime(c).status()));
  app.post("/api/mail/test", async (c) => {
    const mail = runtime(c);
    const body = await form(c);
    return c.json(await mail.test(Object.keys(body).length ? body : null));
  });
  app.post("/api/mail/configure", async (c) => {
    const mail = runtime(c);
    const body = await form(c);
    return c.json(body.clear === true ? await mail.disconnect() : await mail.configure(body));
  });
  // 「帮我写」不依赖 deps.mail：local-web 与桌面伴侣都能用，只要有本地存储和模型。
  app.post("/api/mail/rewrite", async (c) => {
    const deps = c.get("deps");
    if (deps.storage === "none") throw new CoreError("这个运行环境没有本地存储，不能改写草稿", "unsupported");
    const llm = deps.llm?.();
    if (!llm) throw new CoreError("还没配模型，没法让 Agent 改写邮件。去「设置 › 模型服务」填好模型再用。", "unsupported");
    const body = await form(c);
    const preset = body.preset;
    const result = await rewriteMailDraft(deps.store, llm, {
      doc_id: typeof body.doc_id === "number" ? body.doc_id : null,
      job_id: typeof body.job_id === "number" ? body.job_id : null,
      subject: String(body.subject ?? ""),
      body: String(body.body ?? ""),
      instruction: String(body.instruction ?? ""),
      preset: preset === "concise" || preset === "formal" || preset === "highlight_fit" || preset === "followup" ? preset : null,
    });
    return c.json(result);
  });
}
