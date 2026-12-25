import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, searchForWorkspaceRoot } from "vite";

import {
  FORWARD_REQUEST_HEADERS,
  FORWARD_RESPONSE_HEADERS,
  LLM_PROXY_MAX_BODY_BYTES,
  validateLlmProxyTarget,
} from "../packages/core/src/llm-proxy-policy";

function resolveGitBuildMeta(): { commit: string; dirty: boolean; timestamp: string } {
  const timestamp = new Date().toISOString();
  // Avoid spawning two synchronous `git` processes on every Vitest startup.
  if (process.env.VITEST) return { commit: "test", dirty: false, timestamp };
  try {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: __dirname, encoding: "utf8" }).trim() || "unknown";
    const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd: __dirname, encoding: "utf8" }).trim();
    return { commit, dirty: Boolean(porcelain), timestamp };
  } catch {
    return { commit: "unknown", dirty: false, timestamp };
  }
}
const GIT_BUILD_META = resolveGitBuildMeta();

const REACTION_CATALOG_ID = "virtual:offeru-interview-reactions";
const RESOLVED_REACTION_CATALOG_ID = `\0${REACTION_CATALOG_ID}`;
const REACTION_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const packageManifest = JSON.parse(
  fs.readFileSync(path.join(__dirname, "package.json"), "utf8"),
) as { version?: string };
const APP_VERSION = packageManifest.version || "0.0.0";

function readReactionCatalog(root: string) {
  const assetRoot = path.join(root, "public", "interview-reactions");
  if (!fs.existsSync(assetRoot)) return {};
  return Object.fromEntries(
    fs
      .readdirSync(assetRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const assets = fs
          .readdirSync(path.join(assetRoot, entry.name), { withFileTypes: true })
          .filter(
            (item) =>
              item.isFile() && REACTION_EXTENSIONS.has(path.extname(item.name).toLowerCase()),
          )
          .map(
            (item) =>
              `/interview-reactions/${encodeURIComponent(entry.name)}/${encodeURIComponent(item.name)}`,
          );
        return [entry.name, assets];
      })
      .filter(([, assets]) => assets.length > 0),
  );
}

function reactionCatalogPlugin(root: string) {
  return {
    name: "offeru-interview-reaction-catalog",
    resolveId(id: string) {
      return id === REACTION_CATALOG_ID ? RESOLVED_REACTION_CATALOG_ID : null;
    },
    load(id: string) {
      if (id !== RESOLVED_REACTION_CATALOG_ID) return null;
      return `export default ${JSON.stringify(readReactionCatalog(root))};`;
    },
  };
}

// 校徽 PNG（约 800 个、5.8 MB）放在 backend-ts/assets/school_logos。网页版把它们当静态文件放在 school-logos/ 下，
// 用户挑中学校时才按文件名单个去取（core 的 staticSchoolLogos），不进 JS 主包；桌面版（Tauri）由本机伴侣提供，不拷。
const SCHOOL_LOGO_DIR = path.resolve(__dirname, "../backend-ts/assets/school_logos");
const SCHOOL_LOGO_FILE = /^\d{4}\.png$/;

function schoolLogoAssetsPlugin() {
  return {
    name: "offeru-school-logo-assets",
    configureServer(server: { middlewares: { use: (path: string, fn: (req: { url?: string }, res: { setHeader: (k: string, v: string) => void; end: (b: Buffer) => void }, next: () => void) => void) => void } }) {
      server.middlewares.use("/school-logos", (req, res, next) => {
        const file = (req.url || "").replace(/^\/+/, "").split("?")[0];
        if (!SCHOOL_LOGO_FILE.test(file) || !fs.existsSync(path.join(SCHOOL_LOGO_DIR, file))) return next();
        res.setHeader("Content-Type", "image/png");
        res.end(fs.readFileSync(path.join(SCHOOL_LOGO_DIR, file)));
      });
    },
    generateBundle(this: { emitFile: (file: { type: "asset"; fileName: string; source: Uint8Array }) => void }) {
      if (process.env.TAURI_ENV_PLATFORM || !fs.existsSync(SCHOOL_LOGO_DIR)) return;
      for (const file of fs.readdirSync(SCHOOL_LOGO_DIR)) {
        if (SCHOOL_LOGO_FILE.test(file)) {
          this.emitFile({ type: "asset", fileName: `school-logos/${file}`, source: fs.readFileSync(path.join(SCHOOL_LOGO_DIR, file)) });
        }
      }
    },
  };
}

function firstHeader(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

function sendProxyJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readProxyBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

// Dev-only /llm-proxy relay reusing packages/core's shared policy.
// Registered strictly in configureServer (never production static build or companion server.ts).
function devLlmProxyPlugin(env: Record<string, string>) {
  return {
    name: "offeru-dev-llm-proxy",
    configureServer(server: {
      middlewares: {
        use: (route: string, fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void;
      };
    }) {
      server.middlewares.use("/llm-proxy", (req, res, next) => {
        const subPath = (req.url || "/").split("?")[0];
        if (subPath !== "/" && subPath !== "") {
          next();
          return;
        }
        void (async () => {
          try {
            if ((process.env.LLM_PROXY ?? env.LLM_PROXY) === "off") {
              sendProxyJson(res, 404, { detail: "模型转发已关闭", code: "unsupported" });
              return;
            }
            const method = (req.method || "").toUpperCase();
            if (method !== "POST" && method !== "GET") {
              sendProxyJson(res, 405, { detail: "只支持 POST / GET", code: "invalid" });
              return;
            }
            const origin = firstHeader(req.headers.origin);
            const host = firstHeader(req.headers.host);
            const proto = (req.socket as { encrypted?: boolean } | undefined)?.encrypted ? "https:" : "http:";
            const self = host ? `${proto}//${host}` : "";
            if (origin && (!self || origin !== self)) {
              sendProxyJson(res, 403, { detail: "只转发本站页面的请求", code: "forbidden" });
              return;
            }
            const extraHosts = process.env.LLM_PROXY_EXTRA_HOSTS ?? env.LLM_PROXY_EXTRA_HOSTS ?? "";
            const check = validateLlmProxyTarget(
              firstHeader(req.headers["x-offeru-llm-url"]),
              method,
              extraHosts,
              { allowLoopbackHttp: true },
            );
            if (!check.ok) {
              sendProxyJson(res, check.status, { detail: check.detail, code: check.code });
              return;
            }
            const contentLength = Number(firstHeader(req.headers["content-length"]) || 0);
            if (contentLength > LLM_PROXY_MAX_BODY_BYTES) {
              sendProxyJson(res, 413, { detail: "请求体太大", code: "invalid" });
              return;
            }
            let body: Uint8Array | undefined;
            if (method === "POST") {
              const raw = await readProxyBody(req, LLM_PROXY_MAX_BODY_BYTES);
              if (raw === null) {
                sendProxyJson(res, 413, { detail: "请求体太大", code: "invalid" });
                return;
              }
              body = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
            }

            const headers = new Headers();
            for (const name of FORWARD_REQUEST_HEADERS) {
              const value = firstHeader(req.headers[name]);
              if (value) headers.set(name, value);
            }
            const controller = new AbortController();
            const onClose = () => {
              if (!res.writableEnded) controller.abort();
            };
            res.once("close", onClose);
            try {
              const upstream = await fetch(check.target.toString(), {
                method,
                headers,
                body: body as BodyInit | undefined,
                redirect: "manual",
                signal: controller.signal,
              });
              if (res.destroyed || res.writableEnded) return;
              res.statusCode = upstream.status;
              res.setHeader("Cache-Control", "no-store");
              res.setHeader("X-Accel-Buffering", "no");
              for (const name of FORWARD_RESPONSE_HEADERS) {
                const value = upstream.headers.get(name);
                if (value) res.setHeader(name, value);
              }
              if (!upstream.body) {
                if (!res.destroyed && !res.writableEnded) res.end();
                return;
              }
              const reader = upstream.body.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done || res.destroyed || res.writableEnded) break;
                if (value) res.write(Buffer.from(value));
              }
              if (!res.destroyed && !res.writableEnded) res.end();
            } catch (cause) {
              if (!res.headersSent) {
                sendProxyJson(res, 502, {
                  detail: `模型转发失败：${cause instanceof Error ? cause.message : String(cause)}`,
                  code: "upstream_error",
                });
              } else if (!res.destroyed && !res.writableEnded) {
                res.end();
              }
            } finally {
              res.removeListener("close", onClose);
            }
          } catch {
            if (!req.destroyed && !res.destroyed && !res.writableEnded && !res.headersSent) {
              sendProxyJson(res, 400, { detail: "读取请求体失败", code: "invalid" });
            } else if (!res.destroyed && !res.writableEnded) {
              res.end();
            }
          }
        })();
      });
    },
  };
}

function classifyFrontendTestLanes(srcRoot: string): {
  nodeLane: string[];
  isolatedNodeLane: string[];
  sharedDomLane: string[];
  isolatedDomLane: string[];
} {
  const nodeLane: string[] = [];
  const isolatedNodeLane: string[] = [];
  const sharedDomLane: string[] = [];
  const isolatedDomLane: string[] = [];
  const domRe = /\b(?:window|document|localStorage|sessionStorage|HTMLElement|Element|Node|MessageEvent|CustomEvent|EventSource|MutationObserver|ResizeObserver)\b|@testing-library\//;
  const mockRe = /\bvi\.mock\s*\(/;
  const stack = [srcRoot];
  while (stack.length) {
    const dir = stack.pop()!;
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") stack.push(full);
      } else if (/\.test\.tsx?$/.test(entry.name)) {
        const rel = path.relative(__dirname, full).replace(/\\/g, "/");
        const content = fs.readFileSync(full, "utf8");
        const needsDom = entry.name.endsWith(".test.tsx") || domRe.test(content) || content.includes("@vitest-environment jsdom");
        const needsIsolate = mockRe.test(content) || process.env.OFFERU_VITEST_ISOLATE === "1";
        if (!needsDom) {
          if (needsIsolate) isolatedNodeLane.push(rel);
          else nodeLane.push(rel);
        } else if (needsIsolate) {
          isolatedDomLane.push(rel);
        } else {
          sharedDomLane.push(rel);
        }
      }
    }
  }
  return { nodeLane, isolatedNodeLane, sharedDomLane, isolatedDomLane };
}

const TEST_LANES = process.env.VITEST ? classifyFrontendTestLanes(path.join(__dirname, "src")) : null;

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, "");
  const tauriHost = process.env.TAURI_DEV_HOST;

  return {
    base: "./",
    plugins: [reactionCatalogPlugin(__dirname), schoolLogoAssetsPlugin(), devLlmProxyPlugin(env), react()],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "src"),
        // The web build runs backend-ts's runtime-agnostic Hono app in the page (src/lib/local).
        "@offeru/backend": path.resolve(__dirname, "../backend-ts/src"),
        "next/link": path.resolve(__dirname, "src/compat/next-link.tsx"),
        "next/navigation": path.resolve(__dirname, "src/compat/next-navigation.ts"),
      },
      // One copy of hono / core / sync / image codecs for the page and the backend-ts sources it imports;
      // resolving them from frontend/ keeps the Pages build working without backend-ts/node_modules.
      dedupe: ["hono", "@offeru/core", "@offeru/sync", "fast-png", "jpeg-js"],
    },
    define: {
      "import.meta.env.VITE_APP_VERSION": JSON.stringify(APP_VERSION),
      "import.meta.env.VITE_BUILD_COMMIT": JSON.stringify(process.env.OFFERU_BUILD_COMMIT || GIT_BUILD_META.commit),
      "import.meta.env.VITE_BUILD_TIME": JSON.stringify(process.env.OFFERU_BUILD_TIME || GIT_BUILD_META.timestamp),
      "import.meta.env.VITE_BUILD_DIRTY": JSON.stringify(String(GIT_BUILD_META.dirty)),
      "process.env.NEXT_PUBLIC_API_URL": JSON.stringify(
        env.VITE_API_URL || env.NEXT_PUBLIC_API_URL || "",
      ),
      "process.env.VITE_SHOWCASE": JSON.stringify(
        process.env.VITE_SHOWCASE || env.VITE_SHOWCASE || "",
      ),
    },
    envPrefix: ["VITE_", "TAURI_ENV_*"],
    server: {
      host: tauriHost || "127.0.0.1",
      port: 7410,
      strictPort: true,
      open: false,
      hmr: tauriHost
        ? {
            protocol: "ws",
            host: tauriHost,
            port: 7411,
          }
        : undefined,
      watch: {
        ignored: ["**/src-tauri/**", "**/midscene_run/**", "**/e2e/midscene/**"],
      },
      fs: {
        allow: [searchForWorkspaceRoot(process.cwd()), path.resolve(__dirname, "../packages"), path.resolve(__dirname, "../backend-ts")],
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome111" : "safari16.4",
    },
    test: {
      globals: true,
      pool: "threads",
      maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || undefined,
      css: false,
      projects: TEST_LANES
        ? [
          ...(TEST_LANES.nodeLane.length ? [{
            extends: true,
            test: {
              name: "unit-node",
              environment: "node",
              isolate: false,
              include: TEST_LANES.nodeLane,
              setupFiles: [],
            },
          }] : []),
          ...(TEST_LANES.isolatedNodeLane.length ? [{
            extends: true,
            test: {
              name: "isolated-node",
              environment: "node",
              isolate: true,
              include: TEST_LANES.isolatedNodeLane,
              setupFiles: [],
            },
          }] : []),
          ...(TEST_LANES.sharedDomLane.length ? [{
            extends: true,
            test: {
              name: "ui-shared",
              environment: "jsdom",
              isolate: false,
              include: TEST_LANES.sharedDomLane,
              setupFiles: ["./src/test/setup.ts"],
            },
          }] : []),
          ...(TEST_LANES.isolatedDomLane.length ? [{
            extends: true,
            test: {
              name: "isolated-dom",
              environment: "jsdom",
              isolate: true,
              include: TEST_LANES.isolatedDomLane,
              setupFiles: ["./src/test/setup.ts"],
            },
          }] : []),
        ]
        : undefined,
    },
  };
});
