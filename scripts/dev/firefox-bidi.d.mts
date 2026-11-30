export function deserializeBidiValue(val: unknown): unknown;
export function assertHostAllowed(rawUrl: string, allowedHosts?: readonly string[]): URL;
export function connectFirefoxBidi(options?: {
  wsUrl?: string;
  allowedHosts?: readonly string[];
  WebSocketImpl?: typeof WebSocket;
  timeoutMs?: number;
}): Promise<{
  sessionId: string | null;
  send(method: string, params?: Record<string, unknown>, callTimeout?: number): Promise<Record<string, unknown>>;
  listUserContexts(): Promise<string[]>;
  openTab(url: string, userContext?: string): Promise<string>;
  closeTab(context: string): Promise<void>;
  evalInTab(context: string, functionDeclaration: string): Promise<unknown>;
  screenshot(context: string): Promise<Buffer | null>;
  disconnect(): Promise<void>;
}>;
