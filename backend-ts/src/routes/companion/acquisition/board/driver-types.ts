// Shared browser-driver contract. Kept separate from sidecar.ts so the native
// CDP driver and the sidecar do not form an import cycle.

export interface BoardCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface BoardResponse {
  url(): string;
  status(): number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface BoardPage {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  waitForResponse(predicate: (response: BoardResponse) => boolean, options?: { timeout?: number }): Promise<BoardResponse>;
  waitForTimeout(ms: number): Promise<void>;
  cookies(): Promise<BoardCookie[]>;
  url(): string;
  content(): Promise<string>;
  /** True when the rendered DOM actually contains the selector (not just HTML text). */
  hasSelector?(selector: string): Promise<boolean>;
  /** Poll until the selector appears; resolves false on timeout instead of throwing. */
  waitForSelector?(selector: string, timeoutMs?: number): Promise<boolean>;
}

export interface BoardContext {
  newPage(): Promise<BoardPage>;
  cookies(): Promise<BoardCookie[]>;
  addCookies?(cookies: BoardCookie[]): Promise<void>;
  close(): Promise<void>;
}

export interface BoardOpenPersistentOptions {
  headless: boolean;
  /** URL patterns to block at the browser transport (CDP Network.setBlockedURLs); only forwarded when non-empty. */
  blockedUrlPatterns?: readonly string[];
}

export interface BoardDriver {
  openPersistent(profileDir: string, options: BoardOpenPersistentOptions): Promise<BoardContext>;
}
