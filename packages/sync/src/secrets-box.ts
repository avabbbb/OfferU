// The secrets file of 「导出全部数据」(docs/vault.md §5): model keys, the mailbox 授权码, the sync
// bucket keys + passphrase, sealed with a passphrase the user picks at export time.
//
//   .offeru/secrets.enc = JSON (readable header, so a future version can be told apart):
//   { "format": "offeru-secrets", "version": 1,
//     "kdf": { "alg": "PBKDF2-SHA256", "iterations": 600000, "salt": <16 random bytes, base64> },
//     "cipher": "AES-256-GCM",
//     "data": base64( seal(keys, json, aad) ) }
//   keys = deriveKeys(passphrase, kdf)            -- the same KDF and key split as the sync repo
//   aad  = "offeru-secrets/v1/<iterations>/<salt>" -- the header cannot be swapped onto other data
//
// The salt is fresh per export. A wrong passphrase fails AES-GCM authentication: SyncError("passphrase").

import { fromBase64, fromUtf8, toBase64, utf8 } from "./bytes";
import { DEFAULT_KDF_ITERATIONS, deriveKeys, newKdfParams, open, seal, type KdfParams } from "./crypto";
import { SyncError } from "./errors";

export const SECRETS_FORMAT = "offeru-secrets";
export const SECRETS_VERSION = 1;
export const MIN_EXPORT_PASSPHRASE = 8;
// Enough to refuse a forged cheap header, low enough that tests run fast.
const MIN_ITERATIONS = 1000;
const MAX_ITERATIONS = 5_000_000;

export type SecretsEnvelope = {
  format: typeof SECRETS_FORMAT;
  version: typeof SECRETS_VERSION;
  kdf: KdfParams;
  cipher: "AES-256-GCM";
  data: string;
};

const aadOf = (kdf: KdfParams) => `offeru-secrets/v1/${kdf.iterations}/${kdf.salt}`;

export function checkExportPassphrase(passphrase: string): void {
  if (passphrase.length < MIN_EXPORT_PASSPHRASE) {
    throw new SyncError("config", `导出口令至少 ${MIN_EXPORT_PASSPHRASE} 个字符；它是解开密钥文件的唯一办法，丢了就恢复不了密钥`);
  }
}

/** value → the text of .offeru/secrets.enc. */
export async function sealSecrets(value: unknown, passphrase: string, options: { iterations?: number } = {}): Promise<string> {
  checkExportPassphrase(passphrase);
  const kdf = newKdfParams(options.iterations ?? DEFAULT_KDF_ITERATIONS);
  const keys = await deriveKeys(passphrase, kdf);
  const sealed = await seal(keys, utf8(JSON.stringify(value)), aadOf(kdf));
  const envelope: SecretsEnvelope = { format: SECRETS_FORMAT, version: SECRETS_VERSION, kdf, cipher: "AES-256-GCM", data: toBase64(sealed) };
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

/** The text of .offeru/secrets.enc → value. Wrong passphrase: SyncError("passphrase"); not this format: SyncError("format"). */
export async function openSecrets<T = unknown>(text: string, passphrase: string): Promise<T> {
  let envelope: SecretsEnvelope;
  try {
    envelope = JSON.parse(text) as SecretsEnvelope;
  } catch {
    throw new SyncError("format", "密钥文件不是 OfferU 导出格式（不是 JSON）");
  }
  if (envelope?.format !== SECRETS_FORMAT) throw new SyncError("format", "密钥文件不是 OfferU 导出格式");
  if (envelope.version !== SECRETS_VERSION) throw new SyncError("format", `密钥文件版本 ${String(envelope.version)} 这个 OfferU 读不了，先升级`);
  const kdf = envelope.kdf;
  if (!kdf || !Number.isInteger(kdf.iterations) || kdf.iterations < MIN_ITERATIONS || kdf.iterations > MAX_ITERATIONS || typeof kdf.salt !== "string") {
    throw new SyncError("format", "密钥文件的头部被改过");
  }
  if (!passphrase) throw new SyncError("passphrase", "这份导出带密钥文件，要输入导出时设的口令");
  const keys = await deriveKeys(passphrase, kdf);
  try {
    return JSON.parse(fromUtf8(await open(keys, fromBase64(envelope.data), aadOf(kdf)))) as T;
  } catch {
    throw new SyncError("passphrase", "导出口令不对，解不开密钥文件");
  }
}
