// Phase 2 BYOA Multimodal, Shared Conversation & Canvas Control Tools (pure TS, zero node:*).
// Connects external Super Agents (Claude Code, Codex, Antigravity, Cursor, Gemini CLI) to:
//   1. import_media_asset   — ingest multimodal GenAI images / photos / school logos into local FileStore
//   2. set_resume_media     — bind photo / logo / layout styles onto a resume (auto-clones locked original masters!)
//   3. search_school_logos  — query bundled university emblems + custom uploaded logos
//   4. measure_resume_page  — deterministic + Playwright A4 page-count & density check
//   5. share_byoa_turn      — sync external BYOA turns (prompt, reply, tool trace, media) into OfferU /chat
//   6. run_canvas_batch     — drive OfferU's 100-node concurrent Canvas directly from pure BYOA
// Every mutation flows through saveRecord / AgentConversations so it remains 100% human-editable & 1-click undoable.

import {
  projectConversationId,
  randomHex,
  type SharedByoaMediaAsset,
  type SharedByoaToolStep,
} from "../agent/run-state";
import { getRecord, saveRecord } from "../operations";
import { isSchoolLogoFile, searchSchoolLogos } from "../resume/logos";
import { isOriginalMasterResume } from "../resume/master";
import { resumeOf } from "../resume/model";
import { guessMime, resumeDocHtml, safeStem, type FileSource, type FileStore } from "../resume/render";
import { baseName, checkStyle, resolveStyle } from "../resume/style";
import { CoreError, type Json } from "../types";
import type { ToolDeps } from "./deps";

const MAX_MEDIA_BYTES = 6 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

function isWritableFileStore(files: FileStore | FileSource | null | undefined): files is FileStore {
  return Boolean(files && typeof (files as FileStore).write === "function");
}

function decodeBase64(raw: string): Uint8Array {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) throw new CoreError("图片 base64 内容为空", "invalid");
  let binary: string;
  try {
    binary = atob(cleaned);
  } catch {
    throw new CoreError("图片 base64 编码不合法", "invalid");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, 512))).trimStart();
  if (/^(?:<\?xml[\s\S]*?>\s*)?<svg[\s>]/i.test(head)) return "image/svg+xml";
  return null;
}

function sanitizeSvgBytes(bytes: Uint8Array): Uint8Array {
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const safe = raw
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(?:href|xlink:href)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, "");
  return new TextEncoder().encode(safe);
}

function normalizeAssetFileName(requested: string | null | undefined, kind: string, mime: string): string {
  const ext = EXT_BY_MIME[mime] ?? "png";
  const bare = baseName((requested || "").trim());
  if (bare) {
    const dot = bare.lastIndexOf(".");
    const rawStem = dot > 0 ? bare.slice(0, dot) : bare;
    const stem = safeStem(rawStem).replace(/\s+/g, "-").slice(0, 64) || `${kind}-${randomHex(8)}`;
    return `${stem}.${ext}`;
  }
  return `byoa-${kind}-${randomHex(8)}.${ext}`;
}

function parseDataUrlOrBase64(input: string): { bytes: Uint8Array; declaredMime: string | null } {
  const trimmed = input.trim();
  const dataUri = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (dataUri) {
    return { declaredMime: dataUri[1].toLowerCase().trim(), bytes: decodeBase64(dataUri[2]) };
  }
  return { declaredMime: null, bytes: decodeBase64(trimmed) };
}

async function resolveBundledSchoolLogo(
  deps: ToolDeps,
  query?: string | null,
  explicitFile?: string | null,
): Promise<{ schoolName: string; bundledFile: string; bytes: Uint8Array } | null> {
  let bundledFile = (explicitFile || "").trim();
  let schoolName = (query || "").trim();
  if (!bundledFile && schoolName) {
    const hits = searchSchoolLogos(schoolName, 1);
    if (!hits.length) throw new CoreError(`未在校徽库找到「${schoolName}」，可先用 search_school_logos 查或直接传图片 base64 / URL`, "not_found");
    bundledFile = hits[0].file;
    schoolName = hits[0].school_name;
  }
  if (!bundledFile) return null;
  if (!isSchoolLogoFile(bundledFile)) {
    throw new CoreError(`校徽库文件名不合法：${bundledFile}（应如 0001.png）`, "invalid");
  }
  if (!deps.schoolLogos) {
    throw new CoreError("当前运行环境未挂载内置校徽图片库，请改传 data_base64 或 url", "unsupported");
  }
  const bytes = await deps.schoolLogos(bundledFile);
  if (!bytes || bytes.length === 0) {
    throw new CoreError(`内置校徽文件 ${bundledFile} 不存在`, "not_found");
  }
  return { schoolName: schoolName || bundledFile, bundledFile, bytes };
}

/** 1. Ingest a multimodal GenAI image (base64, URL, or bundled school emblem) into OfferU's local FileStore. */
export async function importMediaAsset(deps: ToolDeps, args: Json): Promise<Record<string, unknown>> {
  if (!isWritableFileStore(deps.files)) {
    throw new CoreError("当前运行环境不支持写入本地媒体文件库（无 FileStore）", "unsupported");
  }
  const rawKind = typeof args.kind === "string" ? args.kind.trim() : "image";
  const kind: SharedByoaMediaAsset["kind"] =
    rawKind === "photo" || rawKind === "school_logo" || rawKind === "portfolio" ? rawKind : "image";
  const sourceAgent = typeof args.source_agent === "string" && args.source_agent.trim()
    ? args.source_agent.trim().slice(0, 64)
    : deps.ctx.actor;

  let bytes: Uint8Array | null = null;
  let declaredMime: string | null = typeof args.mime === "string" && args.mime.trim() ? args.mime.trim().toLowerCase() : null;
  let inferredTitle = typeof args.title === "string" ? args.title.trim() : "";

  const rawBase64 = typeof args.data_base64 === "string" ? args.data_base64.trim() : "";
  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  const rawSchoolQuery = typeof args.school_query === "string" ? args.school_query.trim() : "";
  const rawSchoolFile = typeof args.school_logo_file === "string" ? args.school_logo_file.trim() : "";

  if (rawBase64) {
    const parsed = parseDataUrlOrBase64(rawBase64);
    bytes = parsed.bytes;
    declaredMime = parsed.declaredMime ?? declaredMime;
  } else if (rawSchoolQuery || rawSchoolFile) {
    const resolved = await resolveBundledSchoolLogo(deps, rawSchoolQuery, rawSchoolFile);
    if (!resolved) throw new CoreError("未能解析高校校徽", "invalid");
    bytes = resolved.bytes;
    declaredMime = "image/png";
    if (!inferredTitle) inferredTitle = `${resolved.schoolName}校徽`;
  } else if (rawUrl) {
    if (!/^https?:\/\//i.test(rawUrl)) {
      throw new CoreError("url 只允许 http:// 或 https:// 图片地址", "invalid");
    }
    if (!deps.fetch) {
      throw new CoreError("当前运行环境不支持外网抓取图片，请改传 data_base64", "unsupported");
    }
    let response: Response;
    try {
      response = await deps.fetch(rawUrl, { method: "GET", signal: deps.signal });
    } catch (cause) {
      throw new CoreError(`拉取图片失败：${cause instanceof Error ? cause.message : String(cause)}`, "upstream");
    }
    if (!response.ok) {
      throw new CoreError(`图片地址返回 HTTP ${response.status}`, "upstream");
    }
    const headerMime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (headerMime) declaredMime = headerMime;
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    throw new CoreError("请提供 data_base64、url、school_query 或 school_logo_file 之一", "invalid");
  }

  if (!bytes || bytes.length === 0) throw new CoreError("图片内容为空", "invalid");
  if (bytes.length > MAX_MEDIA_BYTES) {
    throw new CoreError(`图片体积 ${(bytes.length / 1024 / 1024).toFixed(2)} MB 超过 6 MB 上限`, "invalid");
  }

  const sniffed = sniffImageMime(bytes);
  const finalMime = sniffed ?? (declaredMime && ALLOWED_IMAGE_MIMES.has(declaredMime) ? declaredMime : null);
  if (!finalMime || !ALLOWED_IMAGE_MIMES.has(finalMime)) {
    throw new CoreError(`仅支持 PNG / JPG / WebP / GIF / SVG 图片（识别到：${declaredMime || "未知格式"}）`, "invalid");
  }
  if (finalMime === "image/svg+xml") {
    bytes = sanitizeSvgBytes(bytes);
  }

  const fileName = normalizeAssetFileName(
    typeof args.file_name === "string" ? args.file_name : null,
    kind,
    finalMime,
  );
  await deps.files.write(fileName, bytes);

  const forceClone = args.force_clone === true;
  let profileChangeId: number | null = null;
  if (kind === "photo" && args.apply_to_profile !== false && !forceClone) {
    const existingProfile = await deps.store.first("profile");
    const saved = await saveRecord(
      deps.store,
      { type: "profile", ...(existingProfile ? { id: existingProfile.id } : {}), data: { photo: fileName } },
      deps.ctx,
    );
    profileChangeId = saved.change_id;
  }

  let resumeBinding: Record<string, unknown> | null = null;
  const bindDocId = Number(args.doc_id);
  if (Number.isInteger(bindDocId) && bindDocId > 0) {
    const bindArgs: Json = {
      doc_id: bindDocId,
      allow_original_edit: args.allow_original_edit === true,
      ...(typeof args.clone_title === "string" ? { clone_title: args.clone_title } : {}),
      ...(forceClone ? { force_clone: true } : {}),
      ...(args.apply_to_profile === false ? { skip_profile_photo: true } : {}),
    };
    if (kind === "photo") {
      bindArgs.photo = true;
      bindArgs.photo_file = fileName;
    } else if (kind === "school_logo") {
      bindArgs.logo = fileName;
    }
    if ("photo" in bindArgs || "logo" in bindArgs) {
      resumeBinding = await setResumeMedia(deps, bindArgs);
    }
  }

  const title = inferredTitle || fileName;
  const boundDocId = resumeBinding && typeof resumeBinding.doc_id === "number" ? resumeBinding.doc_id : null;
  const url = `/api/files/${encodeURIComponent(fileName)}`;

  return {
    ok: true,
    file_name: fileName,
    url,
    mime: finalMime,
    bytes: bytes.length,
    kind,
    title,
    source_agent: sourceAgent,
    profile_change_id: profileChangeId,
    resume_binding: resumeBinding,
    edit_href: boundDocId ? `/resume/${boundDocId}` : "/resume",
    undoable: Boolean(profileChangeId || resumeBinding),
  };
}

/** 2. Bind photo, school logo, and visual style onto a resume doc with Original-Resume Preservation Lock. */
export async function setResumeMedia(deps: ToolDeps, args: Json): Promise<Record<string, unknown>> {
  const docId = Number(args.doc_id);
  if (!Number.isInteger(docId) || docId <= 0) throw new CoreError("doc_id 需要是正整数", "invalid");
  const { record: existing } = await getRecord(deps.store, { type: "doc", id: docId });
  if (!existing) throw new CoreError(`doc #${docId} 不存在`, "not_found");
  if (existing.kind !== "resume") throw new CoreError(`doc #${docId} 不是简历文档（kind=${String(existing.kind)}）`, "invalid");

  const allowOriginalEdit = args.allow_original_edit === true;
  const forceClone = args.force_clone === true;
  const skipProfilePhoto = args.skip_profile_photo === true;
  const shouldClone = forceClone || (!allowOriginalEdit && isOriginalMasterResume(existing));

  let profileChangeId: number | null = null;
  const photoFile = typeof args.photo_file === "string" ? baseName(args.photo_file.trim()) : "";
  if (photoFile) {
    if (deps.files) {
      const check = await deps.files.read(photoFile);
      if (!check) throw new CoreError(`未找到已上传照片文件「${photoFile}」，请先用 import_media_asset 导入`, "not_found");
    }
    if (!shouldClone && !skipProfilePhoto) {
      const existingProfile = await deps.store.first("profile");
      const savedProfile = await saveRecord(
        deps.store,
        { type: "profile", ...(existingProfile ? { id: existingProfile.id } : {}), data: { photo: photoFile } },
        deps.ctx,
      );
      profileChangeId = savedProfile.change_id;
    }
  }

  let resolvedLogoFile: string | null | undefined = undefined;
  if (typeof args.school_query === "string" && args.school_query.trim()) {
    if (!isWritableFileStore(deps.files)) {
      throw new CoreError("当前运行环境不支持写入校徽文件（无 FileStore）", "unsupported");
    }
    const found = await resolveBundledSchoolLogo(deps, args.school_query.trim(), null);
    if (found) {
      const targetName = `school-logo-${found.bundledFile}`;
      await deps.files.write(targetName, found.bytes);
      resolvedLogoFile = targetName;
    }
  } else if (args.logo === null || args.logo === "") {
    resolvedLogoFile = null;
  } else if (typeof args.logo === "string" && args.logo.trim()) {
    const bareLogo = baseName(args.logo.trim());
    if (deps.files) {
      const exists = await deps.files.read(bareLogo);
      if (!exists) {
        if (isSchoolLogoFile(bareLogo) && isWritableFileStore(deps.files) && deps.schoolLogos) {
          const bundled = await deps.schoolLogos(bareLogo);
          if (bundled) {
            await deps.files.write(bareLogo, bundled);
          } else {
            throw new CoreError(`未找到校徽文件「${bareLogo}」`, "not_found");
          }
        } else {
          throw new CoreError(`未找到已上传校徽文件「${bareLogo}」，请先用 import_media_asset 导入`, "not_found");
        }
      }
    }
    resolvedLogoFile = bareLogo;
  }

  const currentStyle = (existing.style && typeof existing.style === "object" && !Array.isArray(existing.style))
    ? { ...(existing.style as Record<string, unknown>) }
    : {};
  if (typeof args.photo === "boolean") currentStyle.photo = args.photo;
  else if (photoFile) currentStyle.photo = true;
  if (photoFile) {
    if (shouldClone || skipProfilePhoto) currentStyle.photoFile = photoFile;
    else delete currentStyle.photoFile;
  }
  if (resolvedLogoFile !== undefined) currentStyle.logo = resolvedLogoFile;
  if (typeof args.logo_position === "string" && args.logo_position) currentStyle.logoPosition = args.logo_position;
  if (typeof args.logo_height === "number") currentStyle.logoHeight = args.logo_height;
  if (typeof args.photo_shape === "string" && args.photo_shape) currentStyle.photoShape = args.photo_shape;
  if (typeof args.photo_width === "number") currentStyle.photoWidth = args.photo_width;
  if (typeof args.template === "string" && args.template) currentStyle.template = args.template;
  if (typeof args.link_style === "string" && args.link_style) currentStyle.linkStyle = args.link_style;

  checkStyle(currentStyle);

  if (shouldClone) {
    const baseTitle = typeof existing.title === "string" && existing.title.trim() ? existing.title.trim() : `简历 #${docId}`;
    const cloneTitle = typeof args.clone_title === "string" && args.clone_title.trim()
      ? args.clone_title.trim().slice(0, 100)
      : `${baseTitle} · 视觉精修副本`;
    const copyData: Json = {
      ...existing,
      title: cloneTitle,
      style: currentStyle,
      source_resume_id: docId,
      origin: "tailored_copy",
    };
    delete copyData.id;
    delete copyData.type;
    delete copyData.uid;
    delete copyData.created_at;
    delete copyData.updated_at;
    const saved = await saveRecord(deps.store, { type: "doc", data: copyData }, deps.ctx);
    const newId = Number(saved.record.id);
    return {
      ok: true,
      cloned_from_original: true,
      original_doc_id: docId,
      doc_id: newId,
      title: cloneTitle,
      style: resolveStyle(currentStyle, existing.template),
      change_id: saved.change_id,
      profile_change_id: profileChangeId,
      edit_href: `/resume/${newId}`,
      undoable: true,
      note: `原版简历 #${docId} 已保持原样未改动；本次媒体与样式改动已写入新建副本 #${newId}，支持人工精修或一键撤销。`,
    };
  }

  // 只有宿主内部（full 权限 / 用户确认卡）经 ToolDeps 传入的授权才能直接改原版主简历；
  // 未授权的 Agent 调用即使传 allow_original_edit=true，也会在 operations.saveRecord 被 403 拦下。
  const saved = await saveRecord(
    deps.store,
    { type: "doc", id: docId, data: { style: currentStyle } },
    deps.ctx,
    deps.allowMasterResumeOverwrite === true ? { allowMasterResumeOverwrite: true } : undefined,
  );
  return {
    ok: true,
    cloned_from_original: false,
    original_doc_id: typeof existing.source_resume_id === "number" ? existing.source_resume_id : null,
    doc_id: docId,
    title: String(saved.record.title ?? existing.title ?? ""),
    style: resolveStyle(currentStyle, existing.template),
    change_id: saved.change_id,
    profile_change_id: profileChangeId,
    edit_href: `/resume/${docId}`,
    undoable: true,
  };
}

/** 3. Search bundled Chinese/global university logos + user-uploaded custom logo files. */
export async function searchSchoolLogosTool(deps: ToolDeps, args: Json): Promise<Record<string, unknown>> {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const limit = Math.min(30, Math.max(1, Math.trunc(Number(args.limit ?? 10)) || 10));
  const bundled = query ? searchSchoolLogos(query, limit) : [];

  let customFiles: Array<{ file_name: string; url: string; mime: string | null }> = [];
  if (deps.files && typeof (deps.files as FileStore).list === "function") {
    const names = await (deps.files as FileStore).list!();
    const qLower = query.toLowerCase();
    customFiles = names
      .filter((name) => {
        const mime = guessMime(name);
        if (!mime || !mime.startsWith("image/")) return false;
        if (!qLower) return /logo|school|badge|emblem|校徽/i.test(name);
        return name.toLowerCase().includes(qLower) || /logo|school|校徽/i.test(name);
      })
      .slice(0, 10)
      .map((name) => ({ file_name: name, url: `/api/files/${encodeURIComponent(name)}`, mime: guessMime(name) }));
  }

  return {
    query,
    count: bundled.length,
    items: bundled.map((hit) => ({ ...hit, bundled: true })),
    custom_files: customFiles,
  };
}

/** 4. Measure A4 single-page layout density (Playwright exact height when available + deterministic heuristic). */
export async function measureResumePageTool(deps: ToolDeps, args: Json): Promise<Record<string, unknown>> {
  const docId = Number(args.doc_id);
  if (!Number.isInteger(docId) || docId <= 0) throw new CoreError("doc_id 需要是正整数", "invalid");
  const { record: doc } = await getRecord(deps.store, { type: "doc", id: docId });
  if (!doc) throw new CoreError(`doc #${docId} 不存在`, "not_found");
  if (doc.kind !== "resume") throw new CoreError(`doc #${docId} 不是简历文档`, "invalid");

  const resume = resumeOf(doc);
  const style = resolveStyle(doc.style, doc.template);
  const html = await resumeDocHtml(deps.store, doc, deps.files);

  const visibleSections = resume.sections.filter((sec) => !sec.hidden);
  const sectionCount = visibleSections.length;
  let itemCount = 0;
  let bulletCount = 0;
  let charCount = (resume.basics?.name || "").length
    + (resume.basics?.target || "").length
    + (resume.basics?.contacts || []).map((c) => `${c.label}${c.value}`).join(" ").length;
  for (const sec of visibleSections) {
    charCount += (sec.title || "").length;
    for (const item of sec.items) {
      itemCount += 1;
      charCount += (item.title || "").length + (item.subtitle || "").length + (item.date || "").length + (item.text || "").length;
      for (const b of item.bullets || []) {
        bulletCount += 1;
        charCount += b.length;
      }
    }
  }

  // Deterministic A4 page height heuristic (calibrated against OfferU classic/notion/clear templates at 1123px A4).
  const usableHeightMm = Math.max(180, 297 - style.margin.top - style.margin.bottom);
  const usableWidthMm = Math.max(120, 210 - style.margin.left - style.margin.right);
  const charsPerLine = Math.max(24, Math.floor((usableWidthMm / (style.bodySize * 0.3528)) * 0.92));
  const lineHeightMm = style.bodySize * 0.3528 * style.lineHeight;
  let estMm = 22; // name + contact header
  if (style.logo) estMm += Math.max(6, (style.logoHeight ?? 12) * 0.45);
  estMm += sectionCount * (style.sectionGap * 0.3528 + 7.5);
  estMm += itemCount * (style.itemGap * 0.3528 + lineHeightMm * 1.15);
  let textLines = 0;
  for (const sec of resume.sections) {
    for (const item of sec.items) {
      if (item.text) textLines += Math.ceil(item.text.length / charsPerLine);
      for (const b of item.bullets || []) {
        textLines += Math.max(1, Math.ceil((b.length + 3) / (charsPerLine - 2)));
      }
    }
  }
  estMm += textLines * lineHeightMm;
  const rawHeuristic = estMm / usableHeightMm;
  const heuristicPages = Number.isFinite(rawHeuristic) && rawHeuristic > 0 ? Number(rawHeuristic.toFixed(2)) : 1;

  let exactPages: number | null = null;
  if (deps.measure) {
    try {
      const measured = await deps.measure(html);
      if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) exactPages = measured;
    } catch {
      exactPages = null;
    }
  }

  const rawPages = exactPages ?? heuristicPages;
  const pages = Number.isFinite(rawPages) && rawPages > 0 ? rawPages : 1;
  const fillRatio = Number(Math.min(2, pages).toFixed(2));
  const overflowRisk: "fit" | "tight" | "overflow" =
    pages > 1.02 ? "overflow" : pages >= 0.92 ? "tight" : "fit";

  const suggestions: string[] = [];
  if (overflowRisk === "overflow") {
    suggestions.push(`预计超出单页（${pages} 页），可微调 bodySize（当前 ${style.bodySize}pt）或精简 2–3 条次要 bullet。`);
  } else if (pages < 0.72) {
    suggestions.push(`当前页面填充约 ${Math.round(pages * 100)}%，留白偏多，可补充核心项目量化成果或微调行距。`);
  } else {
    suggestions.push(`单页 A4 排版紧凑均衡（约 ${Math.round(Math.min(1, pages) * 100)}% 填充）。`);
  }

  return {
    doc_id: docId,
    title: String(doc.title ?? ""),
    measured_by: exactPages !== null ? "playwright" : "heuristic",
    pages,
    exact_pages: exactPages,
    estimated_pages: heuristicPages,
    fill_ratio: fillRatio,
    overflow_risk: overflowRisk,
    stats: { section_count: sectionCount, item_count: itemCount, bullet_count: bulletCount, char_count: charCount },
    style,
    suggestions,
    edit_href: `/resume/${docId}`,
    ...(args.include_html_preview === true ? { html_bytes: html.length } : {}),
  };
}

/** 5. Sync an external BYOA agent's turn (prompt, reply, tool steps, multimodal media) into OfferU /chat. */
export async function shareByoaTurnTool(deps: ToolDeps, args: Json): Promise<Record<string, unknown>> {
  if (!deps.conversations) {
    throw new CoreError("当前运行环境未启用共享对话存储（无 AgentConversations）", "unsupported");
  }
  const sourceAgent = typeof args.source_agent === "string" && args.source_agent.trim()
    ? args.source_agent.trim().slice(0, 64)
    : deps.ctx.actor;
  const assistantMessage = typeof args.assistant_message === "string" ? args.assistant_message.trim() : "";
  if (!assistantMessage) throw new CoreError("assistant_message 不能为空", "invalid");

  const jobId = typeof args.job_id === "number" && Number.isInteger(args.job_id) && args.job_id > 0 ? args.job_id : null;
  let conversationId = typeof args.conversation_id === "string" && args.conversation_id.trim()
    ? args.conversation_id.trim().slice(0, 80)
    : "";

  if (!conversationId && jobId) {
    const existingList = await deps.conversations.list();
    const match = existingList.find((c) => c.job_id === jobId);
    conversationId = match ? match.id : projectConversationId(jobId);
  }
  if (!conversationId) {
    conversationId = `conv_${randomHex(12)}`;
  }

  const userPrompt = typeof args.user_prompt === "string" ? args.user_prompt.trim() : "";
  let conv = null;
  if (userPrompt) {
    conv = await deps.conversations.append(conversationId, {
      role: "user",
      content: userPrompt,
      source_agent: sourceAgent,
      shared_byoa: true,
    });
  }

  const toolCalls: SharedByoaToolStep[] = Array.isArray(args.tool_calls)
    ? (args.tool_calls as SharedByoaToolStep[])
    : [];
  const mediaAssets: SharedByoaMediaAsset[] = Array.isArray(args.media_assets)
    ? (args.media_assets as SharedByoaMediaAsset[])
    : [];
  const replyToPreview = typeof args.reply_to_preview === "string" && args.reply_to_preview.trim()
    ? args.reply_to_preview.trim().slice(0, 120)
    : userPrompt
      ? userPrompt.slice(0, 80)
      : undefined;

  conv = await deps.conversations.append(conversationId, {
    role: "assistant",
    content: assistantMessage,
    source_agent: sourceAgent,
    shared_byoa: true,
    ...(replyToPreview ? { reply_to_preview: replyToPreview } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(mediaAssets.length ? { media_assets: mediaAssets } : {}),
  });

  return {
    ok: true,
    shared_byoa: true,
    conversation_id: conv.id,
    conversation_title: conv.title,
    job_id: conv.job_id ?? jobId,
    source_agent: sourceAgent,
    message_count: conv.message_count,
    tool_steps_recorded: toolCalls.length,
    media_assets_recorded: mediaAssets.length,
    chat_href: "/chat",
  };
}

/** 6. Drive OfferU's 100-node concurrent Canvas directly from pure BYOA (MCP / CLI / HTTP). */
export async function runCanvasBatchTool(deps: ToolDeps, args: Json): Promise<Record<string, unknown>> {
  if (!deps.runCanvasBatch) {
    throw new CoreError("当前运行环境不支持并发画布批量执行（无 canvasBatch 执行器）", "unsupported");
  }
  const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
  if (!rawTasks.length) throw new CoreError("tasks 至少需要 1 项", "invalid");

  const normalizedTasks = rawTasks.map((item, idx) => {
    const obj = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Json;
    const message = String(obj.message ?? obj.prompt ?? "").trim();
    if (!message) throw new CoreError(`tasks[${idx}] 需要提供 prompt 或 message`, "invalid");
    return {
      ...obj,
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `byoa_canvas_${idx + 1}`,
      message,
    };
  });

  const batchResult = await deps.runCanvasBatch({
    tasks: normalizedTasks,
    max_concurrency: typeof args.max_concurrency === "number" ? args.max_concurrency : Math.min(10, normalizedTasks.length),
    simulation: Boolean(args.simulation),
  });

  let sharedConversation: Record<string, unknown> | null = null;
  if (args.share_to_chat === true && deps.conversations) {
    const succeeded = Number(batchResult.succeeded ?? 0);
    const total = Number(batchResult.total ?? normalizedTasks.length);
    const sourceAgent = typeof args.source_agent === "string" && args.source_agent.trim()
      ? args.source_agent.trim()
      : deps.ctx.actor;
    sharedConversation = await shareByoaTurnTool(deps, {
      conversation_id: typeof args.conversation_id === "string" ? args.conversation_id : undefined,
      source_agent: sourceAgent,
      assistant_message: `已完成并发画布批处理（${succeeded}/${total} 项完成），所有卡片结果均可在画布中逐项查看与人工调整。`,
      tool_calls: [
        {
          name: "run_canvas_batch",
          summary: `并发执行 ${total} 项画布任务（成功 ${succeeded} 项）`,
          status: succeeded === total ? "done" : "error",
          edit_href: "/canvas",
        },
      ],
    });
  }

  return {
    ...batchResult,
    canvas_href: "/canvas",
    human_editable: true,
    shared_conversation: sharedConversation,
  };
}
