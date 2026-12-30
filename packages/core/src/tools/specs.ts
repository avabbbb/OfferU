// Originally generated from the Python tool registry (backend/app/core/tools.py, tag python-backend-final); now the source of truth, edit by hand.
// Tool names, descriptions and input schemas exactly as Python exposes them on /api/tools and `offeru tool`.

import type { ToolSpec } from "./schema";

export const TOOL_INSTRUCTIONS = "OfferU 是用户本地的求职工作台。先调 overview 看阶段、下一步和待办；找用户的经历和说过的话用 search。写入直接生效，用户能在「最近改动」里撤销，所以该存就存：用户提到的新经历、偏好、截止时间、面试安排都存下来。只能用用户真实的经历写简历和网申，不编数字。不替用户提交网申、不发消息。";

export const TOOL_SPECS: ToolSpec[] = [
  {
    "name": "overview",
    "description": "先调这个。用户现在的求职阶段、下一步、待办（逾期/今天/7天内/以后/没定时间）、各状态岗位数、最近改动。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {},
      "title": "OverviewIn",
      "type": "object"
    }
  },
  {
    "name": "search",
    "description": "按关键词搜所有记录（档案、职业记忆、岗位、事项、文档），返回 type、id、摘要。找用户的经历和说过的话先用它。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "query": {
          "description": "关键词，空格分开",
          "minLength": 1,
          "title": "Query",
          "type": "string"
        },
        "types": {
          "anyOf": [
            {
              "items": {
                "enum": [
                  "profile",
                  "memory",
                  "job",
                  "event",
                  "doc"
                ],
                "type": "string"
              },
              "type": "array"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Types"
        },
        "limit": {
          "default": 20,
          "maximum": 100,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "required": [
        "query"
      ],
      "title": "SearchIn",
      "type": "object"
    }
  },
  {
    "name": "list",
    "description": "列出某类记录（长文本会截断，要全文用 get）。profile: 唯一一份。name, school, major, degree, grad_year, phone, email, city, target（求职方向）, stage（用户自己说的阶段）, about, photo（证件照文件名）, timezone（用户所在时区，IANA 名如 Asia/Shanghai；「今天」按它算，优先于 OFFERU_TZ / TZ；传 null 清除；context 的 timezone_source 是 default 时先问用户在哪个城市再存）。 memory: 职业记忆，一条一件事。kind: experience/project/education/skill/award/preference/note; title; body（具体经历、数字、用户原话）; start, end; mode（性质：experience 填 全职/实习/兼职，education 填 全日制/非全日制；不确定就问用户，别猜）; tags; quote（用户原话，原样）, said_at（用户说这话的日期 YYYY-MM-DD）; source（来源：user 用户说的 / resume 用户简历原文 / agent Agent 推断或总结的；新建时系统按调用者自动填，Agent 存的一律是 agent）, confirmed（用户是否确认过；Agent 存的记忆是待确认，不进定制简历；Agent 不能把 confirmed 设成 true，也不能把 source 改成 user，要请用户在档案页点「确认」）。 job: 岗位和投递状态。company, title, status: saved（想投）/ready（待投：材料备齐、等用户本人去投）/applied/test/interview/offer/rejected/closed（Agent 改成 applied 不会直接生效：返回 needs_confirmation 并挂待确认项，投递由用户本人完成；只有用户明确说「我已经投了」时把这句原话传 user_said 才直接记已投递）; discovered_at（发现线索的时间）, verification（official 要带 verification_evidence / poster_original / unverified）, demo（演示种子）, lead_status（stale 失效要带 lead_evidence 证据原文 / needs_review 待复核）; url, city, jd, notes, applied_at; source（来源站点：xhs / boss / feishu / moka / beisen / 域名）, images（页面图片链接，JD 可能在图里）；tags（标签，短词数组，整体替换；建岗和补 JD 时 Agent 会自动打招聘类型、城市、方向、公司属性，记在 auto_tags；用户删掉的 Agent 标签记在 tags_muted，以后不再自动加回；用户口头要加或去标签就直接改 tags）；截止日期存 event kind=deadline。 event: 待办和日程。title, kind: todo/deadline/test/interview; at（YYYY-MM-DD 或 YYYY-MM-DDTHH:MM，可空）, done, job_id, notes, url（笔试、面试链接，http(s)，可空）。 doc: 文档。kind: resume/apply_chat/email/review/research/evaluation/note; title, body（Markdown）, job_id, style（简历排版，对象，缺的键用模板默认值，更新时传完整对象：template classic 经典（默认）/ clear 清晰 / kami 留白 / compact 紧凑；font sans 黑体 / serif 宋体 / kai 楷体；bodySize 8–14（pt）；lineHeight 1–2；sectionGap 0–30（pt）；itemGap 0–20（pt）；margin {top, right, bottom, left} 3–30（mm）；accent #RRGGBB；photo true 用档案证件照；logo 校徽文件名）。简历以 resume 为准（对象：{basics: {name, target, contacts: [{label（电话 / 邮箱 / 城市 / 微信…，可空）, value}]}, sections: [{id, type, title, hidden, items: [{id, title, subtitle, date, location, bullets: [文字], text}]}]}），body 由它自动生成；也可以只传 body，写法：第一行 # 名字，下一段是联系方式，## 分节，### 学校或公司 | 专业或职位 | 时间（最后一段靠右），- 要点，保存时转成 resume。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "type": {
          "enum": [
            "profile",
            "memory",
            "job",
            "event",
            "doc"
          ],
          "title": "Type",
          "type": "string"
        },
        "status": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "岗位状态",
          "title": "Status"
        },
        "kind": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Kind"
        },
        "job_id": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Job Id"
        },
        "done": {
          "anyOf": [
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "事项是否完成",
          "title": "Done"
        },
        "tag": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "只列带这个标签的岗位",
          "title": "Tag"
        },
        "full": {
          "default": false,
          "description": "返回全文，不截断",
          "title": "Full",
          "type": "boolean"
        },
        "limit": {
          "default": 50,
          "maximum": 500,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "required": [
        "type"
      ],
      "title": "ListIn",
      "type": "object"
    }
  },
  {
    "name": "get",
    "description": "读一条完整记录。读岗位时连带它的事项和文档。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "type": {
          "enum": [
            "profile",
            "memory",
            "job",
            "event",
            "doc"
          ],
          "title": "Type",
          "type": "string"
        },
        "id": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "profile 不用传",
          "title": "Id"
        }
      },
      "required": [
        "type"
      ],
      "title": "GetIn",
      "type": "object"
    }
  },
  {
    "name": "save",
    "description": "新建或更新一条记录，直接生效，用户可以在「最近改动」里撤销。参数是 {type, id（更新时传）, data:{字段…}}，下面的字段都放在 data 里，例如 {\"type\":\"job\",\"id\":3,\"data\":{\"status\":\"applied\"}}。profile: 唯一一份。name, school, major, degree, grad_year, phone, email, city, target（求职方向）, stage（用户自己说的阶段）, about, photo（证件照文件名）, timezone（用户所在时区，IANA 名如 Asia/Shanghai；「今天」按它算，优先于 OFFERU_TZ / TZ；传 null 清除；context 的 timezone_source 是 default 时先问用户在哪个城市再存）。 memory: 职业记忆，一条一件事。kind: experience/project/education/skill/award/preference/note; title; body（具体经历、数字、用户原话）; start, end; mode（性质：experience 填 全职/实习/兼职，education 填 全日制/非全日制；不确定就问用户，别猜）; tags; quote（用户原话，原样）, said_at（用户说这话的日期 YYYY-MM-DD）; source（来源：user 用户说的 / resume 用户简历原文 / agent Agent 推断或总结的；新建时系统按调用者自动填，Agent 存的一律是 agent）, confirmed（用户是否确认过；Agent 存的记忆是待确认，不进定制简历；Agent 不能把 confirmed 设成 true，也不能把 source 改成 user，要请用户在档案页点「确认」）。 job: 岗位和投递状态。company, title, status: saved/applied/test/interview/offer/rejected/closed; url, city, jd, notes, applied_at, applied_resume_id（投递用的简历 doc id：改成已投递时自动记岗位定制版、没有就主简历；用户说用的是别的版本才传）; source（来源站点：xhs / boss / feishu / moka / beisen / 域名）, images（页面图片链接，JD 可能在图里）；tags（标签，短词数组，整体替换；建岗和补 JD 时 Agent 会自动打招聘类型、城市、方向、公司属性，记在 auto_tags；用户删掉的 Agent 标签记在 tags_muted，以后不再自动加回；用户口头要加或去标签就直接改 tags）；截止日期存 event kind=deadline。 event: 待办和日程。title, kind: todo/deadline/test/interview; at（YYYY-MM-DD 或 YYYY-MM-DDTHH:MM，可空）, done, job_id, notes, url（笔试、面试链接，http(s)，可空）。 doc: 文档。kind: resume/apply_chat/email/review/research/evaluation/note; title, body（Markdown）, job_id, style（简历排版，对象，缺的键用模板默认值，更新时传完整对象：template classic 经典（默认）/ clear 清晰 / kami 留白 / compact 紧凑；font sans 黑体 / serif 宋体 / kai 楷体；bodySize 8–14（pt）；lineHeight 1–2；sectionGap 0–30（pt）；itemGap 0–20（pt）；margin {top, right, bottom, left} 3–30（mm）；accent #RRGGBB；photo true 用档案证件照；logo 校徽文件名）。简历以 resume 为准（对象：{basics: {name, target, contacts: [{label（电话 / 邮箱 / 城市 / 微信…，可空）, value}]}, sections: [{id, type, title, hidden, items: [{id, title, subtitle, date, location, bullets: [文字], text}]}]}），body 由它自动生成；也可以只传 body，写法：第一行 # 名字，下一段是联系方式，## 分节，### 学校或公司 | 专业或职位 | 时间（最后一段靠右），- 要点，保存时转成 resume。 用户说了新的经历、偏好、截止时间，直接存。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "type": {
          "enum": [
            "profile",
            "memory",
            "job",
            "event",
            "doc"
          ],
          "title": "Type",
          "type": "string"
        },
        "data": {
          "additionalProperties": true,
          "description": "要写的字段；更新时只传要改的，传 null 删除该字段",
          "title": "Data",
          "type": "object"
        },
        "id": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "不传就新建；profile 不用传",
          "title": "Id"
        },
        "reason": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "可选：说明为什么执行这一步，仅展示在确认卡上",
          "title": "Reason"
        },
        "user_said": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "可选：用户本人这一轮的原话。只用于把岗位记成已投递：用户明确说自己已经投了（如「我已经投了」）才传，原样照抄；「帮我投」这类请求不算，状态不会改",
          "title": "User Said"
        }
      },
      "required": [
        "type",
        "data"
      ],
      "title": "SaveIn",
      "type": "object"
    }
  },
  {
    "name": "delete",
    "description": "删除一条记录（可撤销）。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "type": {
          "enum": [
            "profile",
            "memory",
            "job",
            "event",
            "doc"
          ],
          "title": "Type",
          "type": "string"
        },
        "id": {
          "title": "Id",
          "type": "integer"
        },
        "reason": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "可选：说明为什么执行这一步，仅展示在确认卡上",
          "title": "Reason"
        },
        "batch": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "可选：同一批批量删除共享的批次 id；在「最近改动」里一次撤销整批",
          "title": "Batch"
        }
      },
      "required": [
        "type",
        "id"
      ],
      "title": "DeleteIn",
      "type": "object"
    }
  },
  {
    "name": "undo",
    "description": "撤销一条改动，把记录恢复到改动之前。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "change_id": {
          "title": "Change Id",
          "type": "integer"
        }
      },
      "required": [
        "change_id"
      ],
      "title": "UndoIn",
      "type": "object"
    }
  },
  {
    "name": "changes",
    "description": "最近改动，谁改了什么，最新在前。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "limit": {
          "default": 20,
          "maximum": 200,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "title": "ChangesIn",
      "type": "object"
    }
  },
  {
    "name": "read_file",
    "description": "读本机 PDF / Word / txt / md 文件的文字，比如用户的旧简历。读完把经历拆成一条条 memory 存进档案。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "path": {
          "description": "本机文件的绝对路径，或用户上传后拿到的文件名",
          "title": "Path",
          "type": "string"
        }
      },
      "required": [
        "path"
      ],
      "title": "ReadFileIn",
      "type": "object"
    }
  },
  {
    "name": "find_files",
    "description": "找本机文件：列目录（默认只看 PDF / Word / txt / md，新改的在前，另给子目录名）；给 query 时按文件名或正文里的文字筛，带片段。用户说「H 盘 学习 留档」这类位置时，自己拼成绝对路径（H:/学习/留档）先找，挑出像简历的再 read_file，不要让用户报完整路径。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "dir": {
          "description": "本机目录的绝对路径。用户说「H 盘 学习 留档」就是 H:/学习/留档",
          "title": "Dir",
          "type": "string"
        },
        "query": {
          "default": "",
          "description": "要找的文字，空格分开的词都要出现在文件名或正文里；不填就只列文件",
          "title": "Query",
          "type": "string"
        },
        "pattern": {
          "default": "*",
          "description": "文件名通配，比如 *简历*；默认全部",
          "title": "Pattern",
          "type": "string"
        },
        "recursive": {
          "anyOf": [
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "是否进子目录（最多 3 层）；不填时有 query 就进，没有就不进",
          "title": "Recursive"
        },
        "docs_only": {
          "default": true,
          "description": "只列 read_file 能读的 PDF / Word / txt / md；有 query 时总是只看这些",
          "title": "Docs Only",
          "type": "boolean"
        },
        "limit": {
          "default": 50,
          "maximum": 200,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "required": [
        "dir"
      ],
      "title": "FindFilesIn",
      "type": "object"
    }
  },
  {
    "name": "web_search",
    "description": "搜公开网页，返回标题、链接、摘要；要正文再用 fetch_page。没配搜索服务（code=not_configured）或搜索服务出错（key 失效、额度用完、服务挂了）都会报错，不会假装没有结果，照实告诉用户。做岗位调研时官网、招聘官网、权威媒体优先，记下每个来源的链接和日期，按系统提示里的调研结构存成 research 文档。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "query": {
          "minLength": 1,
          "title": "Query",
          "type": "string"
        },
        "limit": {
          "default": 8,
          "maximum": 20,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "required": [
        "query"
      ],
      "title": "WebSearchIn",
      "type": "object"
    }
  },
  {
    "name": "export_resume_pdf",
    "description": "把一份简历（doc kind=resume）按它的排版（style）导出成 PDF，和工作台预览是同一份 HTML，返回文件路径。可传 name 指定附件文件名（不含 .pdf），不传就用「姓名-简历标题」。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "id": {
          "description": "简历 doc 的 id",
          "title": "Id",
          "type": "integer"
        },
        "name": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "附件文件名（不含 .pdf），不传就用「姓名-简历标题」",
          "title": "Name"
        }
      },
      "required": [
        "id"
      ],
      "title": "ExportIn",
      "type": "object"
    }
  },
  {
    "name": "fetch_page",
    "description": "抓取一个公开网页的文字（比如岗位详情页链接），需要登录或 JS 的页面可能拿不到内容。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "url": {
          "title": "Url",
          "type": "string"
        }
      },
      "required": [
        "url"
      ],
      "title": "FetchIn",
      "type": "object"
    }
  },
  {
    "name": "tailor_resume",
    "description": "按岗位 JD 改写简历：只用档案和记忆里的事实，参考这个岗位的评估报告（有的话）。传岗位简历就原地改；传主简历（没挂岗位）就写进这个岗位的定制简历，没有就新建一份，主简历不动。一条改动，可撤销；返回写入的 doc_id 和新正文。会调模型，要一两分钟。返回的 asks 是只写了动作、没写结果的句子（最多 3 句），可以拿去问用户；用户答完，把回答整理成记忆给用户看，用户确认后 save(memory)（带原话 quote 和日期 said_at，不加原话里没有的数字），再传 review_only=true 再改一下。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "skills": {
          "anyOf": [{ "items": { "type": "string" }, "type": "array" }, { "type": "null" }],
          "default": null,
          "description": "本次用哪些定制技能（设置 › 技能里挂到这一步的写法指导）：不传 = 按岗位公司 / 岗位自动选（最多 2 份）；[] = 这次不用；[\"技能名\" 或 \"技能 id\"] = 只用这几份。只认已启用的技能。",
          "title": "Skills"
        },
        "id": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "简历 doc 的 id（kind=resume）；不传就用这个岗位已有的定制简历，没有就用最新的主简历（这时要给 job_id）",
          "title": "Id"
        },
        "job_id": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "按哪个岗位改；不传就用简历上关联的岗位（岗位要有 JD）",
          "title": "Job Id"
        },
        "review_only": {
          "default": false,
          "description": "true：不重新起草，拿这个岗位已有的定制简历只跑审稿（档案补了新成果后再改一下）",
          "title": "Review Only",
          "type": "boolean"
        }
      },
      "title": "TailorIn",
      "type": "object"
    }
  },
  {
    "name": "split_resume",
    "description": "把一份旧简历（原文 text 或文件 path）拆成一条条 memory 直接存进档案，只整理不编造；每条一条改动，返回 change_ids 可逐条撤销。会调模型，要一两分钟。你自己能拆就用 read_file + save。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "text": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "简历原文；和 path 二选一",
          "title": "Text"
        },
        "path": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "本机文件的绝对路径，或用户上传后拿到的文件名",
          "title": "Path"
        }
      },
      "title": "SplitResumeIn",
      "type": "object"
    }
  },
  {
    "name": "add_job",
    "description": "用户贴来岗位链接或 JD 文本时用（贴的是文字、又知道出处时把出处链接传 source_url）：抓链接正文、拆出公司 / 岗位 / 城市 / JD，截止日期另存成 deadline 事项，返回岗位和 change_ids（可撤销）。重复链接保留原岗位信息和 JD，不覆盖也不重评。页面要登录或靠 JS 渲染时报错不存，让用户用插件「存为岗位」或贴 JD。会调模型。只有新存入（existed=false）才接着用 evaluate_jobs 评估这个岗位。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "text": {
          "description": "岗位详情页链接、整段 JD 文本，或只写「公司 岗位」（会联网找官方岗位页）",
          "title": "Text",
          "type": "string"
        },
        "source_url": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "贴 JD 文字时，这段文字原本所在的页面链接（如小红书笔记、BOSS 岗位页）：只记成岗位的 url，不抓取、不联网找；text 本身是链接时不用传",
          "title": "Source Url"
        },
        "discovered_at": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "什么时候发现这条线索：YYYY-MM-DD 或 ISO 时间（可带时区，如 2026-12-09T10:00:00+08:00），原样存成 job.discovered_at；超过 30 天会提示线索可能失效",
          "title": "Discovered At"
        },
        "verification": {
          "anyOf": [
            {
              "enum": [
                "official",
                "poster_original",
                "unverified"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "线索核验级别，存成 job.verification：official＝在官网或官方招聘系统查到（必须同时给 verification_evidence，否则降为 unverified）；poster_original＝招聘方本人发的原帖；unverified＝只有转述或演示种子。不确定就传 unverified，不要往高了填",
          "title": "Verification"
        },
        "verification_evidence": {
          "anyOf": [
            {
              "additionalProperties": false,
              "properties": {
                "url": { "description": "官方岗位页链接", "type": "string" },
                "excerpt": { "description": "官方页面上与这个岗位对应的原文摘录", "type": "string" },
                "fetched_at": { "description": "抓取 / 查看官方页面的时间（ISO）", "type": "string" }
              },
              "required": ["url"],
              "type": "object"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "verification=official 时必须给：官方页面 url，加 excerpt（摘录）或 fetched_at（抓取记录）其中之一；没有就降为 unverified。text 本身是官方岗位链接、被抓取到时自动记抓取记录",
          "title": "Verification Evidence"
        },
        "demo": {
          "anyOf": [
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "演示种子 / 合成线索传 true：存成 job.demo=true，核验级别一律记 unverified",
          "title": "Demo"
        },
        "skip_llm": {
          "anyOf": [
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "只抓取正文并用 0-Token 规则拆字段，不调用模型（批量补 JD 等不想花 Token 的场景传 true）",
          "title": "Skip Llm"
        }
      },
      "required": [
        "text"
      ],
      "title": "AddJobIn",
      "type": "object"
    }
  },
  {
    "name": "evaluate_jobs",
    "description": "评估岗位值不值得投：每个岗位出一份评估报告（结论、JD 逐条要求对档案的命中和差距、来源真假、职级薪资、简历怎么改、面试准备、反问），存成岗位下的 evaluation 文档（重评覆盖同一份），0–100 分和三句理由写回 job.score / reasons，每步一条改动可撤销。不联网：公司、竞品、面经调研另存 research。add_job 存完就传 ids 评这一个；不传 ids 按顺序评没评过的，一次最多 limit 个（默认 3）。返回的 remaining 大于 0 就再调一次。会调模型，每个岗位几十秒。没配模型时：命令行会返回 handoff 让你按提示作答，照常走事实核对和硬门槛，优先用它；拿不到 handoff 的接入方式才自己评，用 save 给 job 写 score（0–100）和 reasons（三句）。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "skills": {
          "anyOf": [{ "items": { "type": "string" }, "type": "array" }, { "type": "null" }],
          "default": null,
          "description": "本次用哪些定制技能（设置 › 技能里挂到这一步的写法指导）：不传 = 按岗位公司 / 岗位自动选（最多 2 份）；[] = 这次不用；[\"技能名\" 或 \"技能 id\"] = 只用这几份。只认已启用的技能。",
          "title": "Skills"
        },
        "ids": {
          "anyOf": [
            {
              "items": {
                "type": "integer"
              },
              "type": "array"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "只评这些岗位；不传就评所有没评过、没结束、有 JD 的岗位",
          "title": "Ids"
        },
        "redo": {
          "default": false,
          "description": "不传 ids 时，true 表示评过的也重评",
          "title": "Redo",
          "type": "boolean"
        },
        "limit": {
          "default": 3,
          "description": "本次最多评几个，默认 3；返回的 remaining 大于 0 就再调一次（同一个岗位几十秒，别超过工具超时）",
          "maximum": 20,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "title": "EvaluateJobsIn",
      "type": "object"
    }
  },
  {
    "name": "apply_answer",
    "description": "回答招聘官网的网申问题：用岗位 JD、这个岗位的定制简历、档案和记忆作答，问答追加到岗位下的 apply_chat 文档（一条改动，可撤销），返回回答。返回 checks 时，里面是档案找不到出处的数字或拔高说法，照实告诉用户并改掉，不要原样让用户粘贴。会调模型。没配模型时你自己写好，用 save 存成 kind=apply_chat 的文档。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "skills": {
          "anyOf": [{ "items": { "type": "string" }, "type": "array" }, { "type": "null" }],
          "default": null,
          "description": "本次用哪些定制技能（设置 › 技能里挂到这一步的写法指导）：不传 = 按岗位公司 / 岗位自动选（最多 2 份）；[] = 这次不用；[\"技能名\" 或 \"技能 id\"] = 只用这几份。只认已启用的技能。",
          "title": "Skills"
        },
        "job_id": {
          "description": "岗位 id（要有 JD）",
          "title": "Job Id",
          "type": "integer"
        },
        "question": {
          "description": "官网上的问题原文，有字数限制一起贴",
          "title": "Question",
          "type": "string"
        }
      },
      "required": [
        "job_id",
        "question"
      ],
      "title": "ApplyAnswerIn",
      "type": "object"
    }
  },
  {
    "name": "draft_email",
    "description": "写邮件投递草稿：从岗位 JD / 备注里拆出投递邮箱和标题、附件要求，按档案写标题和正文，导出简历 PDF，存成岗位下的 email 文档（可撤销）。不会发送：把草稿给用户看，用户在邮件客户端里确认后自己发。标题格式和 JD 要求不一致时提醒用户改。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "job_id": {
          "description": "岗位 id（JD 或备注里要有投递邮箱）",
          "title": "Job Id",
          "type": "integer"
        },
        "resume_id": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "附哪份简历；不传就用这个岗位下最新的简历，没有就用主简历",
          "title": "Resume Id"
        }
      },
      "required": [
        "job_id"
      ],
      "title": "DraftEmailIn",
      "type": "object"
    }
  },
  {
    "name": "reconcile_memory",
    "description": "只读核对职业记忆（不改任何记录）：同一个数或时间前后写法不一样（记忆之间、记忆和原话 quote、主简历、档案）、一处写已完成一处写计划中、重复记了两次、待补 / 记不清放太久。每条给证据、一句建议，能直接改的给 proposed（一次 save 的参数）。别自己拿 proposed 去 save：告诉用户去档案页「待核对」点采纳。",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {},
      "title": "ReconcileIn",
      "type": "object"
    }
  }
];
