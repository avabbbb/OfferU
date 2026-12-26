// Real OPTIONS preflight diagnosis + ready-to-copy R2 / AWS S3 CORS templates (G12).
// Pure fetch-based, runtime-agnostic (browser local-web & Node companion share it).

import type { FetchLike } from "./blobstore";

export type SyncCorsConfig = {
  endpoint?: string;
  bucket: string;
  region?: string;
  prefix?: string;
  pathStyle?: boolean;
};

export type SyncCorsDiagnosis = {
  ok: boolean;
  /** Which probe produced this diagnosis: Node companion OPTIONS preflight, or browser-enforced simple GET. */
  probe?: "options" | "browser_get";
  origin: string;
  endpoint: string;
  bucket: string;
  request_url: string;
  status: number | null;
  allow_origin: string | null;
  allow_methods: string | null;
  allow_headers: string | null;
  error: string | null;
  cors: {
    cloudflare_r2: Array<Record<string, unknown>>;
    aws_s3: Array<Record<string, unknown>>;
  };
  message: string;
};

export function corsTemplates(origin: string): SyncCorsDiagnosis["cors"] {
  const rules = () => ([{
    AllowedOrigins: [origin],
    AllowedMethods: ["GET", "PUT", "HEAD"],
    AllowedHeaders: ["*"],
    ExposeHeaders: ["ETag"],
    MaxAgeSeconds: 3600,
  }]);
  return { cloudflare_r2: rules(), aws_s3: rules() };
}

function corsRequestUrl(config: SyncCorsConfig): string {
  const bucket = String(config.bucket ?? "").trim();
  const endpoint = String(config.endpoint ?? "").trim().replace(/\/+$/, "");
  const pathStyle = config.pathStyle ?? Boolean(endpoint);
  if (!endpoint) {
    const region = String(config.region ?? "").trim() && config.region !== "auto" ? String(config.region).trim() : "us-east-1";
    return `https://${bucket}.s3.${region}.amazonaws.com`;
  }
  if (pathStyle) return `${endpoint}/${bucket}`;
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${bucket}.${url.host}`;
  } catch {
    return `${endpoint}/${bucket}`;
  }
}

export async function diagnoseS3Cors(
  config: SyncCorsConfig,
  originRaw: string,
  fetcher?: FetchLike,
): Promise<SyncCorsDiagnosis> {
  const origin = String(originRaw ?? "").trim();
  if (!origin || !/^https?:\/\//i.test(origin)) throw new Error("需要合法的 origin（例如 http://127.0.0.1:7410）");
  const bucket = String(config.bucket ?? "").trim();
  if (!bucket) throw new Error("需要存储桶名称（bucket）");
  const endpoint = String(config.endpoint ?? "").trim();
  const requestUrl = corsRequestUrl({ ...config, bucket });
  const doFetch: FetchLike = fetcher ?? ((input, init) => fetch(input, init));
  const templates = corsTemplates(origin);
  try {
    const response = await doFetch(requestUrl, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    const allowOrigin = response.headers.get("access-control-allow-origin");
    const allowMethods = response.headers.get("access-control-allow-methods");
    const allowHeaders = response.headers.get("access-control-allow-headers");
    const originOk = Boolean(allowOrigin && (allowOrigin === "*" || allowOrigin === origin));
    const methodsOk = Boolean(allowMethods && /(?:^|[\s,])(?:PUT)(?:$|[\s,])/i.test(allowMethods));
    const ok = response.status >= 200 && response.status < 400 && originOk && methodsOk;
    const missing: string[] = [];
    if (!originOk) missing.push("Access-Control-Allow-Origin");
    if (!methodsOk) missing.push("Access-Control-Allow-Methods: PUT");
    return {
      ok,
      probe: "options",
      origin,
      endpoint,
      bucket,
      request_url: requestUrl,
      status: response.status,
      allow_origin: allowOrigin,
      allow_methods: allowMethods,
      allow_headers: allowHeaders,
      error: null,
      cors: templates,
      message: ok
        ? "CORS 预检通过：浏览器可以直接同步到这个存储桶。"
        : `CORS 预检未通过（缺少或未匹配 ${missing.join("、") || "允许的响应头"}）；把下面的模板粘贴到存储桶 CORS 设置里。`,
    };
  } catch (cause) {
    return {
      ok: false,
      probe: "options",
      origin,
      endpoint,
      bucket,
      request_url: requestUrl,
      status: null,
      allow_origin: null,
      allow_methods: null,
      allow_headers: null,
      error: cause instanceof Error ? cause.message : String(cause),
      cors: templates,
      message: "无法完成 CORS 预检请求（网络/CORS 拦截）；确认 Endpoint、桶名和下方 CORS 模板后重试。",
    };
  }
}

/**
 * Browser-observable CORS probe for local-web / showcase (where no server-side fetch exists).
 * Browsers forbid page scripts from sending a manual OPTIONS preflight with `Origin` /
 * `Access-Control-Request-Method` (forbidden headers), and `Access-Control-Allow-Origin` is not a
 * CORS-safelisted response header. So instead of the Node-style OPTIONS probe, issue a simple
 * cross-origin GET with no custom headers: the browser itself enforces the bucket CORS rule and
 * rejects the promise when this origin is not allowed. S3/R2 answer an unsigned GET with 200/403
 * but only after applying CORS, so a resolved response proves the origin is allowed.
 */
export async function diagnoseBrowserCors(
  config: SyncCorsConfig,
  originRaw: string,
  fetcher?: FetchLike,
): Promise<SyncCorsDiagnosis> {
  const origin = String(originRaw ?? "").trim();
  if (!origin || !/^https?:\/\//i.test(origin)) throw new Error("需要合法的 origin（例如 http://127.0.0.1:7410）");
  const bucket = String(config.bucket ?? "").trim();
  if (!bucket) throw new Error("需要存储桶名称（bucket）");
  const endpoint = String(config.endpoint ?? "").trim();
  const requestUrl = corsRequestUrl({ ...config, bucket });
  const doFetch: FetchLike = fetcher ?? ((input, init) => fetch(input, init));
  const templates = corsTemplates(origin);
  try {
    const response = await doFetch(requestUrl, { method: "GET", mode: "cors", cache: "no-store" });
    const status = Number.isFinite(Number(response.status)) ? Number(response.status) : null;
    return {
      ok: true,
      probe: "browser_get",
      origin,
      endpoint,
      bucket,
      request_url: requestUrl,
      status,
      allow_origin: null,
      allow_methods: null,
      allow_headers: null,
      error: null,
      cors: templates,
      message: `浏览器 CORS 探测通过：当前 origin 可读取存储桶响应（HTTP ${status ?? "-"}）；同步签名的 GET/PUT 还需模板同时允许 GET、PUT、HEAD。`,
    };
  } catch (cause) {
    return {
      ok: false,
      probe: "browser_get",
      origin,
      endpoint,
      bucket,
      request_url: requestUrl,
      status: null,
      allow_origin: null,
      allow_methods: null,
      allow_headers: null,
      error: cause instanceof Error ? cause.message : String(cause),
      cors: templates,
      message: "浏览器 CORS 探测失败：当前 origin 未被存储桶允许，或网络不可达；粘贴下方模板后重试。",
    };
  }
}
