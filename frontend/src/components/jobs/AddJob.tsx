"use client";

import { useState } from "react";

import { DisclosurePanel } from "@/components/settings/SettingsLayout";
import { Select, Switch } from "@/components/ui";
import { type Job, LEAD_VERIFICATION, LEAD_VERIFICATION_HINT, type LeadVerification, write } from "@/lib/core";

// 添加岗位：贴链接或 JD 让后端抓正文、拆字段（抓不到就报错，不存空壳）；也能手动填（折叠在「手动填」里）。
// 贴 JD 文字时可以一起记线索来源：来源链接、发现时间、核验级别（official 要附官方页面证据）、演示种子标记。
// 打开时它的「添加」是这一屏唯一的墨黑按钮，页头的按钮退成文字「收起」。
const VERIFICATION_OPTIONS = (Object.keys(LEAD_VERIFICATION) as LeadVerification[]).map((value) => ({ value, label: LEAD_VERIFICATION[value], description: LEAD_VERIFICATION_HINT[value] }));

/** 本地墙钟的 YYYY-MM-DDTHH:mm（datetime-local 的格式）。 */
function localNow(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 添加框里线索来源字段 → add_job 参数（没填的不传）。 */
export function leadArgs(lead: { sourceUrl: string; discoveredAt: string; verification: string; evidenceUrl: string; excerpt: string; demo: boolean }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (lead.sourceUrl.trim()) out.source_url = lead.sourceUrl.trim();
  if (lead.discoveredAt.trim()) out.discovered_at = lead.discoveredAt.trim();
  if (lead.verification) out.verification = lead.verification;
  if (lead.verification === "official" && lead.evidenceUrl.trim()) {
    out.verification_evidence = { url: lead.evidenceUrl.trim(), ...(lead.excerpt.trim() ? { excerpt: lead.excerpt.trim() } : {}) };
  }
  if (lead.demo) out.demo = true;
  return out;
}

export function AddJob() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [manual, setManual] = useState(false);
  const [company, setCompany] = useState("");
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [discoveredAt, setDiscoveredAt] = useState(localNow);
  const [verification, setVerification] = useState<string>("unverified");
  const [evidenceUrl, setEvidenceUrl] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [demo, setDemo] = useState(false);
  const [leadOpen, setLeadOpen] = useState(false);

  const paste = async () => {
    setBusy(true); setError(""); setNotice("");
    try {
      const { record, existed, warning } = await write<{ record: Job; existed?: boolean; warning?: string }>("add_job", {
        text: text.trim(),
        ...leadArgs({ sourceUrl, discoveredAt, verification, evidenceUrl, excerpt, demo }),
      });
      setText(""); setSourceUrl(""); setEvidenceUrl(""); setExcerpt("");
      if (warning) setNotice(warning);
      // 存完接着评估，报告出在岗位页；评估失败只提示，不影响已存的岗位。
      if (existed) { setError("这个岗位之前存过，已合并到原记录，没有重复新建"); return; }
      void write("evaluate_jobs", { ids: [record.id] }).catch((e) => setError("岗位已存，评估没做完：" + (e instanceof Error && e.message ? e.message : "请稍后重试")));
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  // 没存上（如浏览器存储写盘失败）就报错并保留输入，用户直接再点一次即可重试。
  const add = async () => {
    setError("");
    try {
      const { existed } = await write<{ existed?: boolean }>("save", { type: "job", data: { company: company.trim() || null, title: title.trim() || null, url: url.trim() || null } });
      setCompany(""); setTitle(""); setUrl("");
      // 同公司同岗位（或同一链接）已经存过：合并到原记录，告诉用户没有重复新建。
      if (existed) setError("这个岗位之前存过，已合并到原记录，没有重复新建");
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "保存失败，请重试");
    }
  };

  return (
    <div className="jb-add" data-testid="jobs-add">
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void paste(); }}>
        <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} rows={3} aria-label="岗位链接或 JD"
          placeholder="贴岗位链接、整段 JD，或只写「公司 岗位」（会去官网找）" className="jb-textarea"
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && text.trim() && !busy) { e.preventDefault(); void paste(); } }} />
        <div className="jb-add-lead-toggle">
          <button type="button" className="jb-text" aria-expanded={leadOpen} aria-controls={leadOpen ? "jobs-add-lead-options" : undefined}
            data-testid="jobs-add-lead-toggle" onClick={() => setLeadOpen((open) => !open)}>
            来源与核验选项（可选）<span aria-hidden="true">{leadOpen ? " ▴" : " ▾"}</span>
          </button>
        </div>
        <DisclosurePanel open={leadOpen} id="jobs-add-lead-options">
          <div className="jb-add-lead" data-testid="jobs-add-lead">
            <input value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="来源链接（贴 JD 文字时填）" aria-label="来源链接" className="jb-field" />
            <input type="datetime-local" value={discoveredAt} onChange={(e) => setDiscoveredAt(e.target.value)} aria-label="发现时间" className="jb-field" />
            <Select aria-label="核验级别" value={verification} onValueChange={setVerification} options={VERIFICATION_OPTIONS} />
            <label className="jb-add-lead-demo"><Switch checked={demo} onCheckedChange={setDemo} aria-label="演示种子" />演示种子</label>
          </div>
          {verification === "official" && (
            <div className="jb-add-lead" data-testid="jobs-add-evidence">
              <input value={evidenceUrl} onChange={(e) => setEvidenceUrl(e.target.value)} placeholder="官方岗位页链接（必填，否则记成未核验）" aria-label="官方证据链接" className="jb-field" />
              <input value={excerpt} onChange={(e) => setExcerpt(e.target.value)} placeholder="官方页面摘录（如「产品实习生 · 杭州 · 招聘中」）" aria-label="官方页面摘录" className="jb-field" />
            </div>
          )}
        </DisclosurePanel>
        <div className="jb-add-row">
          <button type="submit" disabled={!text.trim() || busy} className="jb-primary">{busy ? "正在读…" : "添加"}</button>
          <button type="button" className="jb-text" aria-expanded={manual} onClick={() => setManual((v) => !v)}>手动填</button>
          {error && <span role="alert" className="jb-alert">{error}</span>}
        </div>
        {notice && <p role="status" className="jb-hero-hint" data-testid="jobs-add-notice">{notice}</p>}
      </form>
      <DisclosurePanel open={manual}>
        <form className="jb-add-manual" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="公司" aria-label="公司" className="jb-field" />
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="岗位" aria-label="岗位" className="jb-field" />
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="链接（可选）" aria-label="链接" className="jb-field" />
          <button type="submit" disabled={!company.trim() || !title.trim()} className="jb-text">添加</button>
        </form>
      </DisclosurePanel>
    </div>
  );
}
