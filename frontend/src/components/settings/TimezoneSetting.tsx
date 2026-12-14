"use client";

import { useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import { Globe2 } from "lucide-react";

import { Button, Input } from "@/components/ui";
import { SettingsGroup, SettingsItem } from "@/components/settings/SettingsLayout";
import { careerOsApi } from "@/lib/api";
import { useTool, write } from "@/lib/core";
import { safeClientErrorMessage } from "@/lib/safe-error";

export type TimeZoneSource = "profile" | "browser" | "env" | "system" | "default";

const SOURCE_LABEL: Record<TimeZoneSource, string> = {
  profile: "你设置的",
  browser: "跟随这个浏览器",
  env: "来自环境变量 OFFERU_TZ / TZ",
  system: "跟随系统",
  default: "兜底 UTC",
};

/** Intl 能认的 IANA 时区名。 */
export function isValidTimeZone(value: string): boolean {
  const name = value.trim();
  if (!name) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function timeZoneOptions(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try {
    return intl.supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
}

/** 纯展示 + 交互：当前生效时区 / 来源，输入或选一个 IANA 时区保存，或清除回到自动。 */
export function TimezoneSettingView({
  saved,
  effective,
  source,
  browserTimeZone: suggested,
  onSave,
}: {
  saved: string | null;
  effective?: string | null;
  source?: TimeZoneSource | null;
  browserTimeZone: string;
  onSave: (next: string | null) => Promise<void>;
}) {
  const [value, setValue] = useState(saved || suggested);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const options = useMemo(timeZoneOptions, []);

  useEffect(() => {
    setValue(saved || suggested);
  }, [saved, suggested]);

  const persist = async (next: string | null) => {
    setStatus("");
    setError("");
    if (next !== null && !isValidTimeZone(next)) {
      setError(`「${next}」不是有效的时区，请填 IANA 时区名，例如 Asia/Shanghai、Asia/Hong_Kong`);
      return;
    }
    setSaving(true);
    try {
      await onSave(next === null ? null : next.trim());
      setStatus(next === null ? "已清除，回到自动（环境变量 / 系统时区）" : "已保存，「今天」和截止日立即按新时区算");
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "保存失败，请稍后重试"));
    } finally {
      setSaving(false);
    }
  };

  const current = effective
    ? `当前：${effective}${source ? `（${SOURCE_LABEL[source] ?? source}）` : ""}`
    : "当前：读取中…";

  return (
    <SettingsGroup
      label="时区"
      testId="timezone-setting"
      note="「今天」、截止日还剩几天、定时任务都按这个时区算。优先级：这里的设置 > OFFERU_TZ > TZ > 系统时区 > UTC。"
    >
      <SettingsItem
        icon={<Globe2 size={16} />}
        label="时区"
        htmlFor="settings-timezone"
        description={<span data-testid="timezone-current">{current}{!saved && suggested && suggested !== effective ? ` · 浏览器是 ${suggested}` : ""}</span>}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="settings-timezone"
            aria-label="时区"
            list="settings-timezone-options"
            value={value}
            placeholder="Asia/Shanghai"
            onChange={(event) => setValue(event.target.value)}
            disabled={saving}
            className="w-[220px]"
          />
          <datalist id="settings-timezone-options">
            {options.map((name) => <option key={name} value={name} />)}
          </datalist>
          <Button type="button" size="sm" onClick={() => void persist(value)} disabled={saving}>保存</Button>
          {saved && (
            <Button type="button" size="sm" variant="ghost" onClick={() => void persist(null)} disabled={saving}>清除</Button>
          )}
        </div>
      </SettingsItem>
      {(status || error) && (
        <p className={error ? "px-4 pb-3 text-xs text-[var(--ou-danger,#c0392b)]" : "px-4 pb-3 text-xs text-[var(--ou-text-secondary)]"} role={error ? "alert" : "status"}>
          {error || status}
        </p>
      )}
    </SettingsGroup>
  );
}

/** 设置 › 时区：存在档案 profile.timezone（本机 companion 是 SQLite，网页版是浏览器本地库），各入口都按它算。 */
export function TimezoneSetting() {
  const { data: profileData, mutate: refreshProfile } = useTool<{ record: Record<string, unknown> | null }>("get", { type: "profile" });
  const { data: context, mutate: refreshContext } = useSWR(["timezone-context"], () => careerOsApi.byoaContext());
  const saved = typeof profileData?.record?.timezone === "string" ? profileData.record.timezone : null;
  const effective = typeof context?.timezone === "string" ? context.timezone : null;
  const source = typeof context?.timezone_source === "string" ? (context.timezone_source as TimeZoneSource) : null;
  return (
    <TimezoneSettingView
      saved={saved}
      effective={effective}
      source={source}
      browserTimeZone={browserTimeZone()}
      onSave={async (next) => {
        await write("save", { type: "profile", data: { timezone: next } });
        await Promise.all([refreshProfile(), refreshContext()]);
      }}
    />
  );
}
