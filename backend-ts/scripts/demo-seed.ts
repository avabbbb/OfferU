// 【DEMO / 合成数据】演示数据装载：把合成人设「张测试」和演示种子线索装进一个**临时**数据目录。
//
//   npm run demo:seed -- --data-dir /tmp/offeru-demo-XXXX [--leads stale,old_only,evidence_gap | all | none] [--force]
//
// 安全边界（任何一条不满足就拒绝，什么都不写）：
//   - 数据目录必须在系统临时目录（os.tmpdir() 或 /tmp）下面；
//   - 路径里不能出现 offeru-user（真实求职者数据）、不能是默认的 backend-ts/.data；
//   - 目录要么是空的，要么带本脚本写的 .offeru-demo 标记（重复装载）；--force 只允许清空带标记的目录。
// 只读 test/fixtures/demo/recruit-loop.demo-seed.json；不联网、不发信、不读任何真实档案。
//
// 默认装入 stale / old_only / evidence_gap 三条旁支线索（失效、待复核、证据不足场景），
// 主线索 ali_demo 留给演示者在浏览器里现场「添加岗位」（脚本会打印要贴的文字和字段）；--leads all 全部装入。
// 线索字段用 mock 模型拆（OFFERU_DEMO_LLM=mock 同一个脚本模型），产出都带 demo 标记。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { label, nowIso, saveRecord, todayIso } from "@offeru/core";

import { DemoMockLlm } from "../src/demo/mock-llm";
import { SqliteCoreStore } from "../src/store";
import { callTool } from "../src/tools";

const here = dirname(fileURLToPath(import.meta.url));
const SEED_FILE = resolve(here, "../test/fixtures/demo/recruit-loop.demo-seed.json");
const MARKER = ".offeru-demo";
const SIDE_LEADS = ["stale", "old_only", "evidence_gap"];

type Any = Record<string, any>;

export function checkDemoDir(raw: string | undefined): string {
  if (!raw) throw new Error("要给 --data-dir（或 OFFERU_DATA_DIR），而且必须是临时目录，例如 /tmp/offeru-demo-1");
  const dir = resolve(raw);
  const roots = [...new Set([resolve(tmpdir()), "/tmp"])];
  if (!roots.some((root) => dir.startsWith(root + sep))) throw new Error(`拒绝：${dir} 不在临时目录（${roots.join(" / ")}）下面`);
  if (/offeru-user/i.test(dir)) throw new Error(`拒绝：${dir} 看起来是真实用户数据目录`);
  if (dir === resolve("backend-ts/.data") || dir.endsWith(`${sep}backend-ts${sep}.data`)) throw new Error("拒绝：不能写默认数据目录");
  return dir;
}

export async function seedDemo(dir: string, options: { leads?: string[]; force?: boolean } = {}): Promise<Any> {
  const seed = JSON.parse(readFileSync(SEED_FILE, "utf8")) as Any;
  if (seed.demo !== true || seed.synthetic !== true) throw new Error("种子文件没有 DEMO / 合成标记，拒绝装载");
  const marked = existsSync(join(dir, MARKER));
  if (existsSync(dir) && readdirSync(dir).length && !marked) throw new Error(`拒绝：${dir} 不是空目录，也不是演示目录（没有 ${MARKER} 标记）`);
  if (marked && options.force) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const dbFile = join(dir, "offeru.db");
  const store = new SqliteCoreStore(dbFile);
  const llm = new DemoMockLlm();
  const rt = { store, llm: () => llm };
  const timings: Array<{ step: string; ms: number }> = [];
  const time = async <T>(step: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    try { return await fn(); } finally { timings.push({ step, ms: Math.round(performance.now() - t0) }); }
  };
  try {
    if ((await store.all("memory")).length || (await store.first("profile"))) {
      throw new Error(`${dbFile} 里已经有档案：要重装加 --force（只会清空带 ${MARKER} 标记的目录）`);
    }
    const ctx = { actor: "你", now: nowIso(), today: todayIso() };
    // 档案和经历按「用户本人录入、已确认」装入：这是合成人设自己的档案，不是 Agent 推断。
    await time("profile", () => saveRecord(store, { type: "profile", data: seed.persona.profile }, ctx));
    const memories: Record<string, number> = {};
    await time("memories", async () => {
      for (const { key, ...data } of seed.persona.memories) memories[key] = (await saveRecord(store, { type: "memory", data }, ctx)).record.id;
    });
    // 题库 / 面经样本：Demo Seed 后面试页不是空的（3 道题库题 + 1 篇已完成复盘）。
    const bankQuestions = [
      { question_text: "讲一次你做需求调研并写成 PRD 的经历", round_type: "department", category: "behavioral", difficulty: 3, frequency: 2, suggested_answer: null, created_at: ctx.now },
      { question_text: "你怎么设计测试问题来检查大模型回答是否有出处", round_type: "department", category: "case", difficulty: 4, frequency: 1, suggested_answer: null, created_at: ctx.now },
      { question_text: "你用 SQL / Excel 分析过什么数据，得出了什么结论", round_type: "department", category: "technical", difficulty: 2, frequency: 1, suggested_answer: null, created_at: ctx.now },
    ];
    const experience = await time("interview_experience", () => saveRecord(store, {
      type: "doc",
      data: {
        kind: "note",
        topic: "interview_experience",
        title: "面经 · 阿里巴巴（演示种子） · AI Agent 产品实习生",
        company: "阿里巴巴（演示种子）",
        role: "AI Agent 产品实习生",
        body: "一面先问需求调研和 PRD，再追问怎么评测大模型回答是否有出处，最后问 SQL / Excel 数据分析。",
        raw_text: "一面先问需求调研和 PRD，再追问怎么评测大模型回答是否有出处，最后问 SQL / Excel 数据分析。",
        source_platform: "manual",
        source_url: null,
        job_id: null,
        collected_at: ctx.now,
        interview_rounds: JSON.stringify(["一面"]),
        bank_questions: bankQuestions,
      },
    }, ctx));
    const review = await time("interview_review", () => saveRecord(store, {
      type: "doc",
      data: {
        kind: "review",
        title: "演示复盘 · 阿里巴巴（演示种子） · AI Agent 产品实习生 · 一面",
        company: "阿里巴巴（演示种子）",
        role: "AI Agent 产品实习生",
        round_label: "一面",
        at: "2026-11-20",
        outcome: "passed",
        body: "一面重点问了需求调研方法和 PRD 落地，提醒用 STAR 结构讲清自己的贡献。",
        transcript: "",
        questions: [
          { question: "讲一次你做需求调研并写成 PRD 的经历", answer: "访谈了 20 名同学，输出需求文档和 PRD 原型。", reflection: "结果量化还可以更具体。", reaction: "面试官追问了访谈样本怎么选。" },
          { question: "你怎么设计测试问题来检查大模型回答是否有出处", answer: "写了 30 条测试问题逐条核对回答引用。", reflection: "应该补充通过率统计。", reaction: "面试官表示认可。" },
        ],
      },
    }, ctx));
    const wanted = options.leads ?? SIDE_LEADS;
    const jobs: Any[] = [];
    for (const key of wanted) {
      const lead = seed.leads[key];
      if (!lead) throw new Error(`种子里没有线索 ${key}；可选：${Object.keys(seed.leads).join("、")}`);
      const out = await time(`add_job:${key}`, () => callTool("add_job", {
        text: lead.text, source_url: lead.source_url, discovered_at: lead.discovered_at, verification: lead.verification, demo: lead.demo === true,
      }, rt, "demo-seed")) as Any;
      jobs.push({ key, id: out.record.id, label: label(out.record), demo: out.record.demo === true, verification: out.record.verification, lead_status: out.record.lead_status ?? null, warning: out.warning ?? null });
    }
    writeFileSync(join(dir, MARKER), JSON.stringify({ demo: true, synthetic: true, seeded_at: new Date().toISOString(), seed_file: "backend-ts/test/fixtures/demo/recruit-loop.demo-seed.json", persona: seed.persona.profile.name, leads: wanted }, null, 2));
    const main = seed.leads.ali_demo;
    return {
      demo: true,
      synthetic: true,
      data_dir: dir,
      db: dbFile,
      persona: seed.persona.profile.name,
      memory_ids: memories,
      docs: { interview_experience_id: experience.record.id, review_id: review.record.id, bank_questions: bankQuestions.length },
      jobs,
      model: { provider: llm.provider, model: llm.model, mock: true },
      timings_ms: timings,
      next: wanted.includes("ali_demo") ? null : {
        how: "在浏览器「岗位 › 添加」里贴下面的文字，点开「来源与核验选项（可选）」，来源链接 / 发现时间 / 核验级别按下面填，并打开「演示种子」",
        text: main.text,
        source_url: main.source_url,
        discovered_at: main.discovered_at,
        verification: main.verification,
        demo: true,
      },
    };
  } finally {
    store.close();
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dir = checkDemoDir(flag(args, "--data-dir") ?? process.env.OFFERU_DATA_DIR);
  const raw = flag(args, "--leads");
  const seed = JSON.parse(readFileSync(SEED_FILE, "utf8")) as Any;
  const leads = raw === undefined ? SIDE_LEADS : raw === "none" ? [] : raw === "all" ? Object.keys(seed.leads) : raw.split(",").map((s) => s.trim()).filter(Boolean);
  const out = await seedDemo(dir, { leads, force: args.includes("--force") });
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((cause) => {
    process.stderr.write(`demo:seed 失败：${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  });
}
