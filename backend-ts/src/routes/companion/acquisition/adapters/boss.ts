// BOSS adapter. The bundled CLI currently exposes login/status; search/detail
// are only used when a future CLI reports them, otherwise the same shared
// login-state sidecar is used. Both paths share BOSS_SITE_PROFILE and pacing.

import type {
  AcquisitionRunContext,
  AdapterFetchInput,
  AdapterFetchResult,
  JobSourceAdapter,
} from "@offeru/core";

import { bossSchema } from "../../boss-cli";
import { LoginStateBoardAdapter, type LoginStateBoardAdapterOptions } from "../board/login-state-adapter";
import { BOSS_SITE_PROFILE } from "../board/profiles/boss";
import type { BoardBrowserSidecar } from "../board/sidecar";

export class BossAdapter implements JobSourceAdapter {
  readonly id = "boss" as const;
  readonly label = "BOSS 直聘";
  readonly capabilities = {
    hires: ["intern", "campus", "experienced", "any"] as const,
    coverage: "national" as const,
    supports_keywords: true,
    supports_pagination: true,
    max_pages: BOSS_SITE_PROFILE.max_pages,
    requests_per_minute: 2,
  };

  private readonly board: LoginStateBoardAdapter;
  private readonly probe: () => Promise<Record<string, unknown> | null>;
  private probed = false;
  private cliSearch = false;

  constructor(
    sidecar: BoardBrowserSidecar,
    options: Partial<Omit<LoginStateBoardAdapterOptions, "sidecar">> & { schemaProbe?: () => Promise<Record<string, unknown> | null> } = {},
  ) {
    const { schemaProbe, ...boardOptions } = options;
    this.board = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar, ...boardOptions });
    this.probe = schemaProbe ?? (() => bossSchema());
  }

  ready(): boolean {
    return true;
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    if (!this.probed) {
      this.probed = true;
      const schema = await this.probe().catch(() => null);
      const commands = schema?.commands && typeof schema.commands === "object" ? schema.commands as Record<string, unknown> : {};
      this.cliSearch = Boolean(commands.search);
    }
    const result = await this.board.fetch(input, ctx);
    if (this.cliSearch) {
      result.warnings = [...(result.warnings ?? []), "BOSS CLI 报告支持 search，但当前版本仍使用本机登录态浏览器路径；CLI search 契约待验证。"];
    }
    return result;
  }
}
