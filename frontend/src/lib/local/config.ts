// Browser ConfigStore for /api/config: the user's model settings in IndexedDB.
// API keys never sit in plaintext at rest: each is AES-GCM encrypted with this browser's
// non-extractable device key (demo/keyVault). Same-origin script can still use them.

import localforage from "localforage";
import { SEARCH_KEY_FIELDS, type ConfigStore, type ConsentRecord, type ConsentStore, type StoredConfig } from "@offeru/core";

import { decryptSecret, encryptSecret, type EncryptedSecret } from "@/lib/demo/keyVault";

type AtRest = Omit<Partial<StoredConfig>, "llm_api_configs" | "search_config"> & {
  llm_api_configs?: (Record<string, unknown> & { secret?: EncryptedSecret })[];
  search_config?: Record<string, unknown> & { secrets?: Partial<Record<(typeof SEARCH_KEY_FIELDS)[number], EncryptedSecret>> };
};

const LEGACY_KEYS = ["deepseek_api_key", "openai_api_key", "qwen_api_key", "siliconflow_api_key", "gemini_api_key", "zhipu_api_key", "active_llm_api_key"];
const KEY = "config:v1";

export function indexedDbConfigStore(database = "offeru-local-config"): ConfigStore {
  const db = localforage.createInstance({ name: database, storeName: "config" });
  return {
    async load() {
      const stored = await db.getItem<AtRest>(KEY);
      if (!stored) return null;
      const configs = await Promise.all((stored.llm_api_configs ?? []).map(async ({ secret, ...item }) => {
        let apiKey = "";
        try {
          apiKey = await decryptSecret(secret);
        } catch {
          apiKey = ""; // site data / device key cleared: the user re-enters the key
        }
        return { ...item, api_key: apiKey };
      }));
      let searchConfig: Record<string, unknown> | undefined;
      if (stored.search_config && typeof stored.search_config === "object") {
        const { secrets, ...restSearch } = stored.search_config;
        const decrypted: Record<string, unknown> = { ...restSearch };
        for (const field of SEARCH_KEY_FIELDS) {
          let val = "";
          try {
            val = await decryptSecret(secrets?.[field]);
          } catch {
            val = "";
          }
          decrypted[field] = val;
        }
        searchConfig = decrypted;
      }
      return { ...stored, llm_api_configs: configs, ...(searchConfig ? { search_config: searchConfig } : {}) } as Partial<StoredConfig>;
    },
    async save(config) {
      const configs = await Promise.all(config.llm_api_configs.map(async ({ api_key, ...item }) => ({
        ...item,
        api_key: "",
        ...(api_key && !/^env:/i.test(api_key) ? { secret: await encryptSecret(api_key) } : {}),
      })));
      const searchSecrets: Partial<Record<(typeof SEARCH_KEY_FIELDS)[number], EncryptedSecret>> = {};
      const plainSearch: Record<string, unknown> = { provider: config.search_config?.provider ?? "auto" };
      for (const field of SEARCH_KEY_FIELDS) {
        const val = config.search_config?.[field] ?? "";
        plainSearch[field] = "";
        if (val && !/^env:/i.test(val)) searchSecrets[field] = await encryptSecret(val);
      }
      const rest: Record<string, unknown> = { ...config };
      for (const field of LEGACY_KEYS) rest[field] = "";
      await db.setItem(KEY, { ...rest, llm_api_configs: configs, search_config: { ...plainSearch, secrets: searchSecrets } });
    },
  };
}

/** Browser ConsentStore for /api/consent/platform-collect (version + agreed_at only). */
export function indexedDbConsentStore(database = "offeru-local-config"): ConsentStore {
  const db = localforage.createInstance({ name: database, storeName: "consent" });
  const key = "platform-collect";
  return {
    async load() {
      return (await db.getItem<ConsentRecord>(key)) ?? null;
    },
    async save(record) {
      if (record) await db.setItem(key, record);
      else await db.removeItem(key);
    },
  };
}
