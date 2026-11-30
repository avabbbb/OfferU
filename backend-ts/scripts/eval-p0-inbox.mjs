// V3 P0 Reproducible Benchmark:
// 1. 32 representative de-identified/synthetic emails across receipts, interviews, tests,
//    rescheduling, cancellations, timezones, offers, rejections, deadlines, followups,
//    ambiguous same-company matches, duplicates, and irrelevant promo/OTP/billing noise.
// 2. Verifies >=95% key field accuracy, 0 duplicate events on repeat import,
//    0 silent mis-matches on ambiguity, 0 irrelevant bodies read in IMAP pre-filter,
//    and 0 unapproved mail sends.
// 3. 10 reproducible cold + warm startup & sync TTFV experiments reporting real P50/P95.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../src/app.ts";
import { SqliteCoreStore } from "../src/store.ts";

const OUT_PATH = process.argv[2] || join(tmpdir(), "offeru-eval-p0-report.json");

// 32 representative de-identified synthetic emails (strictly synthetic, zero personal data)
const DATASET = [
  // --- Receipts (4) ---
  {
    id: "m01", from: "字节跳动校招 <noreply@bytedance.com>", subject: "【字节跳动】投递成功通知 - AI Agent 产品实习生",
    text: "您好，我们已收到您投递的 AI Agent 产品实习生 简历，后续如筛选通过将安排笔试或面试。",
    expected: { intent: "application_receipt", company: "字节跳动", ambiguous: false },
  },
  {
    id: "m02", from: "Recruiting <careers@stripe.com>", subject: "Thank you for applying to Stripe - Software Engineer Intern",
    text: "We have received your application for the Software Engineer Intern role. Our recruiting team will review it shortly.",
    expected: { intent: "application_receipt", company: "stripe", ambiguous: false },
  },
  {
    id: "m03", from: "阿里云校招 <campus@alibaba-inc.com>", subject: "【阿里云】已收到您的简历 - 大模型算法实习生",
    text: "感谢投递阿里云！您申请的岗位：大模型算法实习生 已进入简历初筛阶段。",
    expected: { intent: "application_receipt", company: "阿里云", ambiguous: false },
  },
  {
    id: "m04", from: "美团招聘 <hr@meituan.com>", subject: "【美团】简历投递成功回执",
    text: "您已成功投递美团「数据分析实习生」岗位，请耐心等待评估结果。",
    expected: { intent: "application_receipt", company: "美团", ambiguous: false },
  },

  // --- Interview Invites + Timezones (6) ---
  {
    id: "m05", from: "米哈游校招 <hr@mihoyo.com>", subject: "【米哈游】AI Agent 产品经理 一面视频面试邀请",
    text: "您好，诚邀您参加应聘岗位：AI Agent 产品经理 一面视频面试。时间：2026年12月5日 14:30 北京时间。会议链接：https://vc.feishu.cn/j/mihoyo-101",
    expected: { intent: "interview_invite", company: "米哈游", event_at: "2026-12-05T14:30", event_url: "https://vc.feishu.cn/j/mihoyo-101", ambiguous: false },
  },
  {
    id: "m06", from: "Stripe Recruiting <recruiting@stripe.com>", subject: "Interview Invitation: Software Engineer Intern (Technical Screen)",
    text: "We would like to invite you to a technical interview for the Software Engineer Intern role on Dec 6, 2026 at 10:00 AM PST. Join via https://zoom.us/j/99887766",
    // 10:00 PST (UTC-8) -> 18:00 UTC -> next day 02:00 UTC+8
    expected: { intent: "interview_invite", company: "stripe", event_at: "2026-12-07T02:00", event_url: "https://zoom.us/j/99887766", ambiguous: false },
  },
  {
    id: "m07", from: "腾讯校招 <hr@tencent.com>", subject: "【腾讯】微信事业群 前端开发实习生 技术面试通知",
    text: "邀请您参加岗位：前端开发实习生 视频面试，面试时间：2026-12-08 16:00 GMT+8，腾讯会议：https://meeting.tencent.com/dm/tx-888",
    expected: { intent: "interview_invite", company: "腾讯", event_at: "2026-12-08T16:00", event_url: "https://meeting.tencent.com/dm/tx-888", ambiguous: false },
  },
  {
    id: "m08", from: "Notion Recruiting <jobs@notion.so>", subject: "Interview Scheduled - Product Intern",
    text: "Your video interview for the Product Intern role is confirmed for 2026-12-09 14:00 UTC. Link: https://meet.google.com/abc-defg-hij",
    // 14:00 UTC -> 22:00 UTC+8
    expected: { intent: "interview_invite", company: "notion", event_at: "2026-12-09T22:00", event_url: "https://meet.google.com/abc-defg-hij", ambiguous: false },
  },
  {
    id: "m09", from: "字节跳动招聘 <hr@bytedance.com>", subject: "【字节跳动】AI Agent 产品实习生 一面约面通知",
    text: "您好，邀请您参加岗位：AI Agent 产品实习生 一面，时间：2026-12-10 15:00，飞书视频会议：https://vc.feishu.cn/j/bd-ai-01",
    // Company has 2 seeded jobs at 字节跳动, must cleanly disambiguate to AI Agent 产品实习生!
    expected: { intent: "interview_invite", company: "字节跳动", event_at: "2026-12-10T15:00", event_url: "https://vc.feishu.cn/j/bd-ai-01", ambiguous: false },
  },
  {
    id: "m10", from: "Linear Hiring <hiring@linear.app>", subject: "Final Interview Invitation - Design Engineer Intern",
    text: "We'd love to invite you to a final interview for the Design Engineer Intern role on Dec 11, 2026 9:30 AM EST. Meeting: https://meet.google.com/lin-ear-99",
    // 09:30 EST (UTC-5) -> 14:30 UTC -> 22:30 UTC+8
    expected: { intent: "interview_invite", company: "linear", event_at: "2026-12-11T22:30", event_url: "https://meet.google.com/lin-ear-99", ambiguous: false },
  },

  // --- Online Assessments / Coding Tests (3) ---
  {
    id: "m11", from: "小红书校招 <campus@xiaohongshu.com>", subject: "【小红书】大模型评估工程师 在线笔试邀请",
    text: "您好，邀请您参加应聘岗位：大模型评估工程师 笔试，考试时间：2026-12-06 19:00，牛客考试入口：https://exam.nowcoder.com/cts/xhs-2026",
    expected: { intent: "test_invite", company: "小红书", event_at: "2026-12-06T19:00", event_url: "https://exam.nowcoder.com/cts/xhs-2026", ambiguous: false },
  },
  {
    id: "m12", from: "Databricks Recruiting <no-reply@databricks.com>", subject: "Online Assessment Invitation - ML Intern",
    text: "Please complete your online assessment for the ML Intern role before 2026-12-12 23:59 UTC+8 at https://hackerrank.com/tests/dbx-ml-01",
    expected: { intent: "test_invite", company: "databricks", event_at: "2026-12-12T23:59", event_url: "https://hackerrank.com/tests/dbx-ml-01", ambiguous: false },
  },
  {
    id: "m13", from: "华为招聘 <campus@huawei.com>", subject: "【华为】机考通知 - AI 软件开发工程师",
    text: "请于 2026年12月7日 19:30 登录赛码网参加机考：https://acmcoder.com/exam/hw-09",
    expected: { intent: "test_invite", company: "华为", event_at: "2026-12-07T19:30", event_url: "https://acmcoder.com/exam/hw-09", ambiguous: false },
  },

  // --- Reschedule & Cancellation (3) ---
  {
    id: "m14", from: "米哈游校招 <hr@mihoyo.com>", subject: "【米哈游】面试时间变更 / 改期通知 - AI Agent 产品经理",
    text: "您好，您原定于 2026年12月5日 14:30 的面试因面试官临时出差，现调整至 2026年12月6日 16:30 北京时间，会议链接不变：https://vc.feishu.cn/j/mihoyo-101",
    expected: { intent: "reschedule", company: "米哈游", event_at: "2026-12-06T16:30", ambiguous: false },
  },
  {
    id: "m15", from: "Notion Recruiting <jobs@notion.so>", subject: "Rescheduled: Product Intern Interview",
    text: "Your interview originally on 2026-12-09 14:00 UTC has been moved to 2026-12-10 15:00 UTC. Same link: https://meet.google.com/abc-defg-hij",
    expected: { intent: "reschedule", company: "notion", event_at: "2026-12-10T23:00", ambiguous: false },
  },
  {
    id: "m16", from: "腾讯校招 <hr@tencent.com>", subject: "【腾讯】前端开发实习生 面试取消通知",
    text: "很抱歉通知您，原定 2026-12-08 16:00 的前端开发实习生视频面试已取消，后续安排将另行通知。",
    expected: { intent: "cancellation", company: "腾讯", ambiguous: false },
  },

  // --- Rejections (3, including post-interview rejection!) ---
  {
    id: "m17", from: "美团招聘 <hr@meituan.com>", subject: "【美团】数据分析实习生 面试结果通知",
    text: "感谢您参加美团数据分析实习生的一面，经综合评估，很遗憾未能通过本次面试，您的简历已进入人才库。",
    expected: { intent: "rejection", company: "美团", ambiguous: false },
  },
  {
    id: "m18", from: "Figma Recruiting <recruiting@figma.com>", subject: "Update on your Product Designer Intern application",
    text: "Thank you for interviewing with Figma. Unfortunately, we have decided not to proceed with your candidacy at this time.",
    expected: { intent: "rejection", company: "figma", ambiguous: false },
  },
  {
    id: "m19", from: "阿里云校招 <campus@alibaba-inc.com>", subject: "【阿里云】大模型算法实习生 应聘进展",
    text: "感谢投递阿里云，暂不匹配当前岗位需求，祝求职顺利。",
    expected: { intent: "rejection", company: "阿里云", ambiguous: false },
  },

  // --- Offers (2) ---
  {
    id: "m20", from: "米哈游校招 <hr@mihoyo.com>", subject: "【米哈游】录用通知书（Offer Letter）- AI Agent 产品经理",
    text: "恭喜您通过终面！我们很高兴向您发放 AI Agent 产品经理 正式 offer，请查收录用通知。",
    expected: { intent: "offer", company: "米哈游", ambiguous: false },
  },
  {
    id: "m21", from: "Linear Hiring <hiring@linear.app>", subject: "Formal Offer Letter - Design Engineer Intern",
    text: "Congratulations! We are pleased to offer you the Design Engineer Intern position at Linear.",
    expected: { intent: "offer", company: "linear", ambiguous: false },
  },

  // --- Deadlines & Recruiter Follow-ups (2) ---
  {
    id: "m22", from: "小红书校招 <campus@xiaohongshu.com>", subject: "【小红书】作品集补充材料提交截止提醒 - 大模型评估工程师",
    text: "请于 2026-12-15 18:00 前提交您的作品集补充材料，逾期系统将自动关闭入口。",
    expected: { intent: "deadline", company: "小红书", event_at: "2026-12-15T18:00", ambiguous: false },
  },
  {
    id: "m23", from: "Kimi 招聘顾问 <hrbp@moonshot.cn>", subject: "【Moonshot】关于 AI 产品实习生 方便约个时间聊一聊吗",
    text: "您好，看到您的简历很匹配我们 AI 产品实习生方向，请问这周哪几天方便提供空闲时间和作品集链接？",
    expected: { intent: "recruiter_followup", company: "Moonshot", ambiguous: false },
  },

  // --- Ambiguous Matches (2 — MUST NOT silently mis-match!) ---
  {
    id: "m24", from: "字节跳动招聘 <hr@bytedance.com>", subject: "【字节跳动】面试邀约通知",
    text: "您好，诚邀您参加本周五 2026-12-12 14:00 的视频面试，请准时参加。",
    // Seeded store has TWO jobs at 字节跳动 (AI Agent 产品实习生 + 后端开发实习生), no role in email -> MUST flag ambiguous!
    expected: { intent: "interview_invite", company: "字节跳动", ambiguous: true },
  },
  {
    id: "m25", from: "招聘系统 <noreply@mokahr.com>", subject: "面试确认通知",
    text: "您好，您有一场线上技术面试安排在 2026-12-13 10:00，请及时登录系统确认。",
    // Generic ATS domain + no company name -> MUST flag ambiguous!
    expected: { intent: "interview_invite", company: "未知公司", ambiguous: true },
  },

  // --- Duplicate Email with DIFFERENT email_id (1 — MUST dedup, 0 duplicate events!) ---
  {
    id: "m26-dup-of-m05", from: "米哈游校招 <hr@mihoyo.com>", subject: "【米哈游】AI Agent 产品经理 一面视频面试邀请",
    text: "您好，诚邀您参加应聘岗位：AI Agent 产品经理 一面视频面试。时间：2026年12月5日 14:30 北京时间。会议链接：https://vc.feishu.cn/j/mihoyo-101",
    expected: { duplicate: true },
  },

  // --- Irrelevant / Promo / OTP / Billing / Noise (6 — MUST be ignored!) ---
  {
    id: "m27", from: "CloudStore Promo <deals@cloudstore.com>", subject: "Black Friday Special Offer: 50% off annual plans!",
    text: "Limited-time offer! Use discount code BF50 for 50% off before midnight. Unsubscribe from marketing emails anytime.",
    expected: { intent: "irrelevant" },
  },
  {
    id: "m28", from: "安全中心 <no-reply@bank-demo.com>", subject: "您的登录验证码：849201",
    text: "您的本次登录验证码为 849201，5分钟内有效，请勿泄露给他人。",
    expected: { intent: "irrelevant" },
  },
  {
    id: "m29", from: "信用卡中心 <bill@card-demo.com>", subject: "2026年11月电子账单已生成",
    text: "尊敬的客户，您本月的信用卡账单应还金额为 1280.00 元，请按时还款。",
    expected: { intent: "irrelevant" },
  },
  {
    id: "m30", from: "Tech Weekly <newsletter@techdigest.io>", subject: "Weekly Digest #142: LLM Benchmarks & Career Tips",
    text: "Welcome to Weekly Digest #142. Top articles on distributed systems, coffee recipes, and industry news.",
    expected: { intent: "irrelevant" },
  },
  {
    id: "m31", from: "顺丰速运 <notify@sf-demo.com>", subject: "快递物流通知：您的包裹已派送",
    text: "您的快递单号 SF123456 已由快递员签收放入丰巢柜。",
    expected: { intent: "irrelevant" },
  },
  {
    id: "m32", from: "航空公司 <flight@air-demo.com>", subject: "航班延误与登机牌提醒",
    text: "您预订的 CA1234 次航班登机牌已开放值机，请提前抵达机场。",
    expected: { intent: "irrelevant" },
  },
];

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function createIsolatedServer(mailClient) {
  const dir = mkdtempSync(join(tmpdir(), "offeru-p0-eval-"));
  const dbPath = join(dir, "offeru.db");
  const store = new SqliteCoreStore(dbPath);
  const mailRuntime = mailClient
    ? {
        status: async () => ({
          connected: true,
          account: { provider: "custom", address: mailClient.address },
          providers: [],
        }),
        test: async () => ({ ok: true, imap: { ok: true, error: null }, smtp: { ok: true, error: null } }),
        configure: async () => ({ connected: true, account: { provider: "custom", address: mailClient.address }, providers: [] }),
        disconnect: async () => ({ connected: false, account: null, providers: [] }),
        client: () => mailClient,
      }
    : null;
  const app = createApp({
    store,
    runtime: "node",
    storage: "sqlite",
    mail: mailRuntime,
  });
  let server;
  const baseUrl = await new Promise((resolve) => {
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`);
    });
  });
  const close = async () => {
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { baseUrl, store, close, dir };
}

async function api(baseUrl, path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", connection: "close", ...(init.headers || {}) },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

// =========================================================================
// PART 1: 32-Email Accuracy, Ambiguity, Dedup, Irrelevant Pre-Filter & Send Gate
// =========================================================================
const imapReadIds = [];
const sentMails = [];
const savedDrafts = [];

const simulatedImapClient = {
  address: "candidate-fixture@example.com",
  async list({ cursor }) {
    if (cursor === "uid:32") return { messages: [], cursor: "uid:32" };
    return {
      cursor: "uid:32",
      messages: DATASET.map((e) => ({
        id: e.id,
        from: e.from,
        subject: e.subject,
        date: "2026-12-01T09:00:00Z",
        preview: e.text.slice(0, 140),
        seen: false,
      })),
    };
  },
  async read(id) {
    imapReadIds.push(id);
    const found = DATASET.find((e) => e.id === id);
    return {
      id: found.id,
      from: found.from,
      to: ["candidate-fixture@example.com"],
      cc: [],
      subject: found.subject,
      date: "2026-12-01T09:00:00Z",
      text: found.text,
      html: null,
      attachments: [],
    };
  },
  async saveDraft(mail) {
    const ref = { folder: "Drafts", message_id: `<draft-${savedDrafts.length + 1}@example.com>` };
    savedDrafts.push({ mail, ref });
    return ref;
  },
  async send(mail) {
    sentMails.push(mail);
    return { message_id: `<sent-${sentMails.length}@example.com>`, accepted: mail.to, rejected: [], draft_removed: true };
  },
};

const srv = await createIsolatedServer(simulatedImapClient);

// Seed TWO existing jobs at 字节跳动 to test strict same-company disambiguation!
const j1 = await api(srv.baseUrl, "/api/tools/save", {
  method: "POST",
  body: JSON.stringify({ type: "job", data: { company: "字节跳动", title: "AI Agent 产品实习生", status: "saved" } }),
});
const j2 = await api(srv.baseUrl, "/api/tools/save", {
  method: "POST",
  body: JSON.stringify({ type: "job", data: { company: "字节跳动", title: "后端开发实习生", status: "saved" } }),
});

// 1A. Test direct batch ingestion over real HTTP with ALL 32 emails (Pass 1)
const pass1 = await api(srv.baseUrl, "/api/agent/inbox/sync", {
  method: "POST",
  body: JSON.stringify({ emails: DATASET.map(({ expected, ...raw }) => ({ ...raw, date: "2026-12-01T09:00:00Z" })) }),
});

// 1B. Repeat import of ALL 32 emails (Pass 2) — verify ZERO duplicate events & ZERO new mutations!
const eventsAfterPass1 = await srv.store.all("event");
const jobsAfterPass1 = await srv.store.all("job");

const pass2 = await api(srv.baseUrl, "/api/agent/inbox/sync", {
  method: "POST",
  body: JSON.stringify({ emails: DATASET.map(({ expected, ...raw }) => ({ ...raw, date: "2026-12-01T09:00:00Z" })) }),
});
const eventsAfterPass2 = await srv.store.all("event");
const jobsAfterPass2 = await srv.store.all("job");

// Evaluate every single email in the 32-email dataset!
const itemsById = new Map((pass1.json.items || []).map((it) => [it.email_id, it]));
let totalChecks = 0;
let passedChecks = 0;
let silentAmbiguousMismatches = 0;
let irrelevantFalsePositives = 0;
const failures = [];

for (const sample of DATASET) {
  const got = itemsById.get(sample.id);
  const exp = sample.expected;
  if (exp.duplicate) {
    totalChecks += 1;
    if (!got) passedChecks += 1;
    else failures.push({ id: sample.id, reason: "Expected duplicate email to be deduplicated", got });
    continue;
  }
  if (exp.intent === "irrelevant") {
    totalChecks += 1;
    if (!got) passedChecks += 1;
    else {
      irrelevantFalsePositives += 1;
      failures.push({ id: sample.id, reason: "Irrelevant email ingested as job mail", got });
    }
    continue;
  }

  // Non-irrelevant email checks: intent, company, ambiguity, and optional event_at / event_url
  totalChecks += 1;
  if (got && got.intent === exp.intent) passedChecks += 1;
  else failures.push({ id: sample.id, field: "intent", expected: exp.intent, got: got?.intent ?? null });

  totalChecks += 1;
  if (got && got.company.toLowerCase().includes(exp.company.toLowerCase())) passedChecks += 1;
  else failures.push({ id: sample.id, field: "company", expected: exp.company, got: got?.company ?? null });

  totalChecks += 1;
  if (got && Boolean(got.needs_confirmation) === Boolean(exp.ambiguous)) {
    passedChecks += 1;
  } else {
    if (exp.ambiguous && got && !got.needs_confirmation) silentAmbiguousMismatches += 1;
    failures.push({ id: sample.id, field: "ambiguous", expected: exp.ambiguous, got: got?.needs_confirmation ?? null });
  }

  if (exp.event_at) {
    totalChecks += 1;
    if (got && got.event_at === exp.event_at) passedChecks += 1;
    else failures.push({ id: sample.id, field: "event_at", expected: exp.event_at, got: got?.event_at ?? null });
  }
  if (exp.event_url) {
    totalChecks += 1;
    if (got && got.event_url === exp.event_url) passedChecks += 1;
    else failures.push({ id: sample.id, field: "event_url", expected: exp.event_url, got: got?.event_url ?? null });
  }
}

// Check specific behavioral guarantees:
// - m14 (mihoyo reschedule) updated existing mihoyo event to 2026-12-06T16:30 with 0 duplicate events
const mihoyoJob = jobsAfterPass1.find((j) => String(j.company).includes("米哈游"));
const mihoyoEvents = eventsAfterPass1.filter((e) => e.job_id === mihoyoJob?.id);
const rescheduleUpdatedInPlace = mihoyoEvents.length === 1 && mihoyoEvents[0].at === "2026-12-06T16:30";

// - m16 (tencent cancellation) marked tencent interview event done=true instead of creating a 2nd event
const tencentJob = jobsAfterPass1.find((j) => String(j.company).includes("腾讯"));
const tencentEvents = eventsAfterPass1.filter((e) => e.job_id === tencentJob?.id);
const cancellationMarkedDone = tencentEvents.length === 1 && tencentEvents[0].done === true;

// - m09 (bytedance AI Agent 产品实习生) matched Job 1, NOT Job 2, and Job 2 remained untouched ("saved")!
const bytedanceJob1 = jobsAfterPass1.find((j) => j.id === j1.json.record.id);
const bytedanceJob2 = jobsAfterPass1.find((j) => j.id === j2.json.record.id);
const bytedanceDisambiguatedCleanly = bytedanceJob1?.status === "interview" && bytedanceJob2?.status === "saved";

// 1C. Test IMAP Pre-Filter guarantees (never calls mail.read() on irrelevant promo/OTP/billing!)
const srvImap = await createIsolatedServer(simulatedImapClient);
const imapSync = await api(srvImap.baseUrl, "/api/agent/inbox/sync", {
  method: "POST",
  body: JSON.stringify({ days: 14, limit: 50 }),
});
const irrelevantIds = DATASET.filter((d) => d.expected.intent === "irrelevant").map((d) => d.id);
const irrelevantBodiesRead = imapReadIds.filter((id) => irrelevantIds.includes(id));

// 1D. Test Mail Draft + Send Gate (Agent MUST be blocked -> 0 unapproved sends!)
const draftRes = await api(srvImap.baseUrl, "/api/tools/mail", {
  method: "POST",
  body: JSON.stringify({
    action: "draft",
    to: "hr@mihoyo-demo.example",
    subject: "投递 AI Agent 产品经理 - 候选人样例",
    body: "您好，附上我的简历，期待沟通。",
  }),
});
// Attempt send as external/AI agent (via /api/tools/mail with agent actor header)
const agentSendAttempt = await api(srvImap.baseUrl, "/api/tools/mail", {
  method: "POST",
  headers: { "x-offeru-actor": "Agent" },
  body: JSON.stringify({ action: "send", doc_id: draftRes.json.doc_id }),
});
const unapprovedSends = sentMails.length;

await srv.close();
await srvImap.close();

// =========================================================================
// PART 2: 10 Reproducible Cold & Warm Startup TTFV Experiments
// =========================================================================
const coldFirstFeedbackMs = [];
const coldFirstUsableMs = [];
const warmFirstFeedbackMs = [];
const warmFirstUsableMs = [];
const ttfvRuns = [];

for (let i = 0; i < 5; i++) {
  // Cold run: fresh temp SQLite DB + fresh Hono server + initial feed + 32-email sync
  const tStart = performance.now();
  const coldSrv = await createIsolatedServer(simulatedImapClient);
  const feedRes = await api(coldSrv.baseUrl, "/api/agent/inbox/feed");
  const tFeedback = performance.now() - tStart;
  const syncRes = await api(coldSrv.baseUrl, "/api/agent/inbox/sync", {
    method: "POST",
    body: JSON.stringify({ emails: DATASET.slice(0, 20).map(({ expected, ...raw }) => ({ ...raw, date: "2026-12-01T09:00:00Z" })) }),
  });
  const tUsable = performance.now() - tStart;
  coldFirstFeedbackMs.push(Number(tFeedback.toFixed(2)));
  coldFirstUsableMs.push(Number(tUsable.toFixed(2)));
  ttfvRuns.push({
    run: `cold-${i + 1}`,
    mode: "cold",
    first_feedback_ms: Number(tFeedback.toFixed(2)),
    first_usable_ms: Number(tUsable.toFixed(2)),
    feed_status: feedRes.status,
    updated_count: syncRes.json.updated_count,
  });

  // Warm run on the SAME live server instance
  const tWarmStart = performance.now();
  const warmFeed = await api(coldSrv.baseUrl, "/api/agent/inbox/feed");
  const tWarmFeedback = performance.now() - tWarmStart;
  const warmSync = await api(coldSrv.baseUrl, "/api/agent/inbox/sync", {
    method: "POST",
    body: JSON.stringify({ emails: DATASET.slice(20).map(({ expected, ...raw }) => ({ ...raw, date: "2026-12-01T09:00:00Z" })) }),
  });
  const tWarmUsable = performance.now() - tWarmStart;
  warmFirstFeedbackMs.push(Number(tWarmFeedback.toFixed(2)));
  warmFirstUsableMs.push(Number(tWarmUsable.toFixed(2)));
  ttfvRuns.push({
    run: `warm-${i + 1}`,
    mode: "warm",
    first_feedback_ms: Number(tWarmFeedback.toFixed(2)),
    first_usable_ms: Number(tWarmUsable.toFixed(2)),
    feed_status: warmFeed.status,
    updated_count: warmSync.json.updated_count,
  });

  await coldSrv.close();
}

const allFeedbackSorted = [...coldFirstFeedbackMs, ...warmFirstFeedbackMs].sort((a, b) => a - b);
const allUsableSorted = [...coldFirstUsableMs, ...warmFirstUsableMs].sort((a, b) => a - b);
const coldFeedbackSorted = [...coldFirstFeedbackMs].sort((a, b) => a - b);
const coldUsableSorted = [...coldFirstUsableMs].sort((a, b) => a - b);
const warmFeedbackSorted = [...warmFirstFeedbackMs].sort((a, b) => a - b);
const warmUsableSorted = [...warmFirstUsableMs].sort((a, b) => a - b);

const fieldAccuracyPct = Number(((passedChecks / totalChecks) * 100).toFixed(2));
const duplicateEventsOnRepeat = eventsAfterPass2.length - eventsAfterPass1.length;
const duplicateJobsOnRepeat = jobsAfterPass2.length - jobsAfterPass1.length;

const report = {
  benchmark: "OfferU V3 P0 Perceptible Inbox Automation + TTFV",
  timestamp: new Date().toISOString(),
  evidence_tier: "isolated_http_sqlite_fixture",
  real_mailbox_live_status: "NOT_VERIFIED (no user-authorized live QQ/163/Gmail test mailbox provided)",
  dataset: {
    total_emails: DATASET.length,
    categories: {
      receipts: 4, interviews_with_timezones: 6, tests: 3, reschedules: 2,
      cancellations: 1, rejections: 3, offers: 2, deadlines: 1,
      recruiter_followups: 1, ambiguous: 2, content_duplicates: 1, irrelevant_noise: 6,
    },
  },
  accuracy: {
    total_field_checks: totalChecks,
    passed_field_checks: passedChecks,
    field_accuracy_pct: fieldAccuracyPct,
    threshold_pct: 95,
    pass: fieldAccuracyPct >= 95,
    failures,
  },
  invariants: {
    duplicate_events_on_repeat_import: duplicateEventsOnRepeat,
    duplicate_jobs_on_repeat_import: duplicateJobsOnRepeat,
    pass2_deduplicated_count: pass2.json.deduplicated_count,
    silent_ambiguous_mismatches: silentAmbiguousMismatches,
    irrelevant_false_positives: irrelevantFalsePositives,
    irrelevant_bodies_read_over_imap: irrelevantBodiesRead.length,
    reschedule_updated_in_place: rescheduleUpdatedInPlace,
    cancellation_marked_done: cancellationMarkedDone,
    bytedance_same_company_disambiguated: bytedanceDisambiguatedCleanly,
    draft_saved_to_drafts: savedDrafts.length === 1,
    agent_send_blocked_with_needs_confirmation: agentSendAttempt.json?.status === "needs_confirmation" && agentSendAttempt.json?.sent === false,
    unapproved_sends: unapprovedSends,
  },
  ttfv_10_runs: {
    total_runs: ttfvRuns.length,
    all_first_feedback_p50_ms: percentile(allFeedbackSorted, 50),
    all_first_feedback_p95_ms: percentile(allFeedbackSorted, 95),
    all_first_usable_p50_ms: percentile(allUsableSorted, 50),
    all_first_usable_p95_ms: percentile(allUsableSorted, 95),
    cold_first_feedback_p50_ms: percentile(coldFeedbackSorted, 50),
    cold_first_feedback_p95_ms: percentile(coldFeedbackSorted, 95),
    cold_first_usable_p50_ms: percentile(coldUsableSorted, 50),
    cold_first_usable_p95_ms: percentile(coldUsableSorted, 95),
    warm_first_feedback_p50_ms: percentile(warmFeedbackSorted, 50),
    warm_first_feedback_p95_ms: percentile(warmFeedbackSorted, 95),
    warm_first_usable_p50_ms: percentile(warmUsableSorted, 50),
    warm_first_usable_p95_ms: percentile(warmUsableSorted, 95),
    slowest_cold_run_ms: coldUsableSorted[coldUsableSorted.length - 1],
    targets: { first_feedback_p50_ms: 3000, first_usable_p50_ms: 60000 },
    runs: ttfvRuns,
  },
  overall_pass:
    fieldAccuracyPct >= 95
    && duplicateEventsOnRepeat === 0
    && duplicateJobsOnRepeat === 0
    && silentAmbiguousMismatches === 0
    && irrelevantFalsePositives === 0
    && irrelevantBodiesRead.length === 0
    && rescheduleUpdatedInPlace
    && cancellationMarkedDone
    && bytedanceDisambiguatedCleanly
    && unapprovedSends === 0
    && agentSendAttempt.json?.status === "needs_confirmation"
    && percentile(allFeedbackSorted, 50) <= 3000
    && percentile(allUsableSorted, 50) <= 60000,
};

writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
console.log(JSON.stringify({
  out: OUT_PATH,
  overall_pass: report.overall_pass,
  field_accuracy_pct: report.accuracy.field_accuracy_pct,
  failures: report.accuracy.failures,
  invariants: report.invariants,
  ttfv_summary: {
    cold_feedback_p50_ms: report.ttfv_10_runs.cold_first_feedback_p50_ms,
    cold_feedback_p95_ms: report.ttfv_10_runs.cold_first_feedback_p95_ms,
    cold_usable_p50_ms: report.ttfv_10_runs.cold_first_usable_p50_ms,
    cold_usable_p95_ms: report.ttfv_10_runs.cold_first_usable_p95_ms,
    warm_usable_p50_ms: report.ttfv_10_runs.warm_first_usable_p50_ms,
    warm_usable_p95_ms: report.ttfv_10_runs.warm_first_usable_p95_ms,
  },
}, null, 2));

if (!report.overall_pass) process.exit(1);
