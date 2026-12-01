export interface SenderLike {
  origin?: string;
  url?: string;
}

export function senderOrigin(sender?: SenderLike | null): string {
  if (!sender) return "";
  if (sender.origin) return sender.origin;
  try {
    return sender.url ? new URL(sender.url).origin : "";
  } catch {
    return "";
  }
}
