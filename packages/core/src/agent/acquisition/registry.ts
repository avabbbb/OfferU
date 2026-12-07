// The 14-source registry. Declarative only: an adapter is registered by the
// runtime that can actually reach the site. `ready` therefore means "this
// process has an adapter", not "the source is enabled".

import {
  ACQUISITION_SOURCE_IDS,
  type AcquisitionSource,
  type AcquisitionSourceId,
  type JobSourceAdapter,
  type SourceCapabilities,
  type SourceDefinition,
} from "./types";

const ALL_HIRES = ["intern", "campus", "experienced", "any"] as const;
const CAMPUS_INTERN = ["intern", "campus", "any"] as const;

function caps(partial: Partial<SourceCapabilities> = {}): SourceCapabilities {
  return {
    hires: ALL_HIRES,
    coverage: "national",
    supports_keywords: true,
    supports_pagination: true,
    max_pages: 5,
    requests_per_minute: 10,
    ...partial,
  };
}

export const SOURCE_DEFINITIONS: readonly SourceDefinition[] = [
  {
    id: "shixiseng",
    label: "实习僧",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ hires: ["intern", "any"], max_pages: 3, requests_per_minute: 20 }),
    note: "桌面伴侣本机采集；不登录、不读取 Cookie、不绕反爬。",
  },
  {
    id: "beisen",
    label: "北森",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ coverage: "national", max_pages: 9, requests_per_minute: 200 }),
    note: "北森 iTalent 官网公开职位接口；单租户失败不影响其他租户。",
  },
  {
    id: "feishu",
    label: "飞书招聘",
    session_kind: "browser",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ max_pages: 5 }),
    note: "公开无头浏览器读取飞书招聘官网；不使用登录 Cookie。",
  },
  {
    id: "moka",
    label: "Moka",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ max_pages: 5, requests_per_minute: 200 }),
    note: "Moka 官网公开职位；匿名 JSON + AES-CBC 响应解密，租户配置按站点读取。",
  },
  {
    id: "ats_greenhouse",
    label: "Greenhouse",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ coverage: "global", max_pages: 10, requests_per_minute: 240 }),
    note: "Greenhouse 公开 boards API。",
  },
  {
    id: "ats_lever",
    label: "Lever",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ coverage: "global", max_pages: 10, requests_per_minute: 240 }),
    note: "Lever 公开 postings API。",
  },
  {
    id: "ats_ashby",
    label: "Ashby",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ coverage: "global", max_pages: 10, requests_per_minute: 240 }),
    note: "Ashby 公开 job board API（响应上限 20MB）。",
  },
  {
    id: "ats_workable",
    label: "Workable",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ coverage: "global", max_pages: 10, requests_per_minute: 240 }),
    note: "Workable 公开 jobs API。",
  },
  {
    id: "ats_smartrecruiters",
    label: "SmartRecruiters",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ coverage: "global", max_pages: 10, requests_per_minute: 240 }),
    note: "SmartRecruiters 公开 postings API。",
  },
  {
    id: "ats_workday",
    label: "Workday",
    session_kind: "http",
    default_enabled: true,
    requires_login: false,
    capabilities: caps({ coverage: "global", max_pages: 10, requests_per_minute: 240 }),
    note: "Workday 公开 CXS API；每页 20 条，不信任 total。",
  },
  {
    id: "boss",
    label: "BOSS 直聘",
    session_kind: "cli",
    default_enabled: false,
    requires_login: true,
    capabilities: caps({ max_pages: 10, requests_per_minute: 2 }),
    note: "本地个人模式，默认关闭；需同意风险条款并按站开启，30–60 秒/页、最多 10 页、单账号串行。",
  },
  {
    id: "zhilian",
    label: "智联招聘",
    session_kind: "browser",
    default_enabled: false,
    requires_login: true,
    capabilities: caps({ max_pages: 8, requests_per_minute: 3 }),
    note: "本地个人模式，默认关闭；需同意风险条款并按站开启，独立 Profile 与限频。",
  },
  {
    id: "job51",
    label: "前程无忧 51job",
    session_kind: "browser",
    default_enabled: false,
    requires_login: true,
    capabilities: caps({ max_pages: 6, requests_per_minute: 2 }),
    note: "本地个人模式，默认关闭；需同意风险条款并按站开启，遇 WAF/验证即停。",
  },
  {
    id: "liepin",
    label: "猎聘",
    session_kind: "browser",
    default_enabled: false,
    requires_login: true,
    capabilities: caps({ hires: ["experienced", "campus", "any"], max_pages: 6, requests_per_minute: 2 }),
    note: "本地个人模式，默认关闭；偏中高端社招，匿名猎头岗不参与跨源合并。",
  },
];

const BY_ID = new Map<AcquisitionSourceId, SourceDefinition>(
  SOURCE_DEFINITIONS.map((definition) => [definition.id, definition]),
);

export function sourceDefinition(id: AcquisitionSourceId): SourceDefinition | null {
  return BY_ID.get(id) ?? null;
}

export function sourceLabel(id: string): string {
  return BY_ID.get(id as AcquisitionSourceId)?.label ?? id;
}

export function isAcquisitionSourceId(value: unknown): value is AcquisitionSourceId {
  return typeof value === "string" && BY_ID.has(value as AcquisitionSourceId);
}

/** Static view: no adapters registered, so `ready=false` until a runtime registers them. */
export function listAcquisitionSources(): AcquisitionSource[] {
  return SOURCE_DEFINITIONS.map((definition) => ({
    ...definition,
    capabilities: { ...definition.capabilities, hires: [...definition.capabilities.hires] },
    enabled: definition.default_enabled,
    ready: false,
  }));
}

export class AcquisitionSourceRegistry {
  private readonly definitions = new Map<AcquisitionSourceId, SourceDefinition>();
  private readonly adapters = new Map<AcquisitionSourceId, JobSourceAdapter>();

  constructor(definitions: readonly SourceDefinition[] = SOURCE_DEFINITIONS) {
    for (const definition of definitions) this.definitions.set(definition.id, definition);
  }

  register(adapter: JobSourceAdapter): this {
    if (!this.definitions.has(adapter.id)) {
      throw new Error(`未知采集来源：${adapter.id}`);
    }
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  unregister(id: AcquisitionSourceId): void {
    this.adapters.delete(id);
  }

  get(id: AcquisitionSourceId): JobSourceAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  has(id: AcquisitionSourceId): boolean {
    return this.adapters.has(id);
  }

  definition(id: AcquisitionSourceId): SourceDefinition | null {
    return this.definitions.get(id) ?? null;
  }

  ids(): AcquisitionSourceId[] {
    return [...this.definitions.keys()];
  }

  list(options: { enabled?: (id: AcquisitionSourceId) => boolean } = {}): AcquisitionSource[] {
    return [...this.definitions.values()].map((definition) => {
      const adapter = this.adapters.get(definition.id);
      let ready = Boolean(adapter);
      if (adapter?.ready) {
        try {
          const value = adapter.ready();
          if (typeof value === "boolean") ready = value;
        } catch {
          ready = false;
        }
      }
      return {
        ...definition,
        capabilities: { ...definition.capabilities, hires: [...definition.capabilities.hires] },
        enabled: options.enabled ? options.enabled(definition.id) : definition.default_enabled,
        ready,
      };
    });
  }
}

/** Every declared id, in stable display order. */
export function acquisitionSourceIds(): readonly AcquisitionSourceId[] {
  return ACQUISITION_SOURCE_IDS;
}
