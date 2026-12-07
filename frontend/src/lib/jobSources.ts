// Human labels for every acquisition source id. Kept in one place so the job card and the
// detail header never show raw ids such as ats_smartrecruiters.
export const JOB_SOURCE_LABELS: Record<string, string> = {
  manual: "手动",
  web: "网页",
  shixiseng: "实习僧",
  beisen: "北森",
  feishu: "飞书招聘",
  moka: "Moka",
  ats_greenhouse: "Greenhouse",
  ats_lever: "Lever",
  ats_ashby: "Ashby",
  ats_workable: "Workable",
  ats_smartrecruiters: "SmartRecruiters",
  ats_workday: "Workday",
  boss: "BOSS 直聘",
  zhilian: "智联招聘",
  job51: "前程无忧 51job",
  liepin: "猎聘",
  xhs: "小红书",
};

export function jobSourceLabel(source: string | null | undefined): string {
  if (!source) return "";
  const known = JOB_SOURCE_LABELS[source];
  if (known) return known;
  // The extension stores an unrecognized page's hostname; show the site name, not "www" or a URL.
  const parts = source.split(".").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : (parts[0] ?? source);
}
