import { useEffect, useState } from "react";
import { Input, Select } from "@/components/ui";
import { request } from "@/lib/api";
import { safeClientErrorMessage } from "@/lib/safe-error";

interface Props {
  baseUrl: string; apiKey: string; apiFormat: string; configId: string;
  value: string; onChange: (value: string, modelName?: string) => void;
  /** 模型列表加载后，把当前模型对应的服务商显示名报给调用方（显示名称跟随当前模型）。 */
  onModelNameChange?: (name: string) => void;
  error?: string;
}
interface Model { id: string; name: string }

export function ModelPicker({ baseUrl, apiKey, apiFormat, configId, value, onChange, onModelNameChange, error }: Props) {
  const [models, setModels] = useState<Model[]>([]);
  const [status, setStatus] = useState("填写接口地址和密钥后自动获取模型。");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [manual, setManual] = useState(false);
  useEffect(() => {
    setModels([]);
    setLoading(false);
    if (!/^https?:\/\//i.test(baseUrl.trim()) || !(apiKey.trim() || configId) || !apiFormat) {
      setStatus("填写接口地址和密钥后自动获取模型。");
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setStatus("正在获取可用模型…");
      try {
        const result = await request<{ success: boolean; models: Model[]; message: string }>("/api/config/fetch-models", {
          method: "POST", body: JSON.stringify({ base_url: baseUrl.trim(), api_key: apiKey.trim(), api_format: apiFormat, config_id: configId }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!result.success) throw new Error(result.message);
        setModels(result.models);
        setStatus(result.models.length ? `已获取 ${result.models.length} 个模型，请选择。` : "服务未返回模型；可重试或手动填写模型 ID。");
      } catch (err) {
        if (!controller.signal.aborted) setStatus(safeClientErrorMessage(err, "获取失败，请重试或手动填写模型 ID。"));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 800);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [baseUrl, apiKey, apiFormat, configId, revision]);
  useEffect(() => {
    if (!value) return;
    const selected = models.find((model) => model.id === value);
    if (selected) onModelNameChange?.(selected.name || selected.id);
  }, [models, value, onModelNameChange]);
  const options = [
    ...(value && !models.some((model) => model.id === value) ? [{ value, label: `${value}（当前配置）` }] : []),
    ...models.map((model) => ({ value: model.id, label: model.name === model.id ? model.id : `${model.name} · ${model.id}` })),
  ];
  return <div className="ou-field">
    <label className="ou-field-label" htmlFor="embedded-model">选择模型</label>
    {!manual ? <Select id="embedded-model" value={value || undefined} onValueChange={(next) => onChange(next, models.find((model) => model.id === next)?.name || next)} options={options}
      placeholder={loading ? "正在获取模型…" : "选择一个可用模型"} />
      : <Input id="embedded-model" name="model" autoComplete="off" spellCheck={false} value={value} onChange={(event) => onChange(event.target.value, event.target.value)} placeholder="输入服务支持的模型 ID…" aria-invalid={!!error} aria-describedby="model-status" />}
    <p id="model-status" role="status" className="ou-field-hint">{status}</p>
    {error && <p role="alert" className="ou-field-error">{error}</p>}
    <div className="-ml-2 flex flex-wrap gap-1">
      <button type="button" disabled={loading || !baseUrl.trim() || !(apiKey.trim() || configId)} onClick={() => setRevision((current) => current + 1)} className="ou-text-button">重新获取</button>
      <button type="button" onClick={() => setManual((current) => !current)} className="ou-text-button">{manual ? "从列表选择" : "手动填写模型 ID"}</button>
    </div>
  </div>;
}
