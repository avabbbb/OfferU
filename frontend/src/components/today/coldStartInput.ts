export type ColdStartInputKind = "url" | "intent" | "jd";

const BARE_URL_RE = /^https?:\/\/\S+$/i;

// 实质性 JD 信号：不包含单独的「实习」，避免把「我想找实习」误判成 JD。
const SUBSTANTIVE_JD_RE =
  /职责|要求|薪资|熟悉|负责|每周|工作地点|任职|岗位描述|职位描述|加分|学历|本科|硕士|经验|待遇|福利|\d+\s*(?:元\s*\/\s*天|\/\s*天|k\s*[-~–至到]\s*\d+\s*k?)/gi;

const CONVERSATIONAL_INTENT_RE =
  /^(?:我(?:想|要|打算|希望|准备|该怎么|应该)|帮我|请问|怎么|如何|能(?:不能|否)|可以|推荐|求推荐|咨询|聊聊|教我|告诉我|有没有|哪里|你好|您好|嗨|hi\b|hello\b)|[？?]$/i;

/**
 * 在未配置模型时对首页输入做纯前端分流：
 * - 裸 URL -> 引导至岗位页手动录入 / 浏览器插件（避免 CORS 失败或把链接当 JD 打分）
 * - 单行短意图（< 40 字且无实质性多信号 JD 内容）-> 引导配置 AI 模型或改贴 JD
 * - 其余（多行、>= 40 字、或含实质性 JD 信号）-> 走 0-Token instantTriage
 */
export function classifyColdStartInput(raw: string): ColdStartInputKind {
  const text = raw.trim();
  if (BARE_URL_RE.test(text)) return "url";
  if (/[\r\n]/.test(text) || text.length >= 40) return "jd";

  const matches = text.match(SUBSTANTIVE_JD_RE);
  const jdSignalCount = matches ? new Set(matches.map((item) => item.toLowerCase())).size : 0;

  if (CONVERSATIONAL_INTENT_RE.test(text) && jdSignalCount < 2) {
    return "intent";
  }
  if (jdSignalCount >= 1) {
    return "jd";
  }
  return "intent";
}
