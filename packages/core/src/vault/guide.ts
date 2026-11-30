// OFFERU.md / AGENTS.md written at the root of the data folder (「导出全部数据」): the conventions
// in one page, for the person opening it in an editor and for an Agent (Claude Code / Codex) working in it.

export function vaultGuide(): string {
  return `# OfferU 数据文件夹

这个文件夹就是 OfferU 的全部求职数据：记录是 Markdown + YAML frontmatter，附件和设置也在里面。
用任何编辑器打开都行（也可以用 Obsidian 打开这个文件夹）。格式说明（完整规格）：OfferU 仓库 \`docs/vault.md\`。

## 目录

- \`档案.md\`：基本信息（profile），只有一份
- \`记忆/\`：职业记忆，一条一件事（memory）
- \`岗位/<公司>-<岗位>/岗位.md\`：一个岗位一个文件夹（job）；同文件夹里是挂在这个岗位下的文档（doc）：评估、定制简历、网申问答、投递邮件、调研、面试复盘、笔记
- \`事项/<日期> <公司> <标题>.md\`：待办、截止、笔试、面试（event），一件一个文件
- \`简历/\`：不挂岗位的简历；\`笔记/\`：不挂岗位的其他文档
- \`附件/\`：上传的证件照、校徽、旧简历（记录里的 \`attachments\` 链到这里）；\`附件/导出的简历/\`：导出过的简历 PDF
- \`.offeru/\`：OfferU 自己用的，不要手改：\`config/\`（模型、邮箱、同步等设置，不含密钥）、\`agent/\`（Agent 对话）、\`backups/\`、\`history/\`（改动记录）、\`secrets.enc\`（导出时设了口令才有：加密的密钥和授权）

## 约定（人和 Agent 都一样）

1. **\`uid\` 是身份**，不要改、不要删、不要复制到别的文件。文件名、文件夹名随便改，靠 uid 认人。
2. frontmatter 的键是英文（uid、type、status、url、job_uid、created_at、updated_at…），值可以是中文。
3. 正文：档案的 about、记忆的 body、事项的 notes、文档的 body；岗位正文用固定的 \`## JD\` 和 \`## 备注\` 两个标题。
4. 挂岗位靠 \`job_uid\`；\`job: "[[岗位/…/岗位]]"\` 是给编辑器看的双链。
5. 新建文件可以不写 uid：导入时 OfferU 会补上并写回文件。
6. 取值范围：job.status = saved / applied / test / interview / offer / rejected / closed；event.kind = todo / deadline / test / interview；event.at = YYYY-MM-DD 或 YYYY-MM-DDTHH:MM；doc.kind = resume / apply_chat / email / review / research / evaluation / note；memory.kind = experience / project / education / skill / award / preference / note。
7. Agent 存的记忆是待确认的：不要把 \`confirmed\` 改成 true，那是用户本人的事。

## 改完之后

- 读：随便读（rg / cat / 编辑器搜索）。
- 写：优先用 \`offeru tool save\`（有校验、有改动记录、能撤销）；直接改文件也可以，改完运行 \`offeru data import <这个文件夹>\` 写回 OfferU（按 uid 更新，坏文件只跳过并报错）。先加 \`--dry-run\` 看会改什么。
- 机密（模型 Key、邮箱授权码、同步口令）明文永远不在这里；只有导出时设了口令，才以加密形式放在 \`.offeru/secrets.enc\`。不要把明文密钥写进任何文件。档案里有手机号和邮箱，把这个文件夹放进公开 git 仓库前先检查。
`;
}
