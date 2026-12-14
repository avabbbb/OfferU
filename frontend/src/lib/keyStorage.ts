/** 按后端如实说明模型密钥存在哪（/api/config 的 vault_status.backend），不再一律说「系统钥匙串」。 */
export function keyStorageNote(backend: string | undefined): string {
  if (backend === "file") return "密钥保存在本机 OfferU 数据目录的配置文件里（明文 JSON，仅本机当前用户可读），不会上传。";
  if (backend === "browser-indexeddb") return "密钥保存在这个浏览器的本地存储里，不会上传。";
  return "密钥只保存在本机，不会上传。";
}
