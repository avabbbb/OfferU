// OfferU vault (docs/vault.md): records ⇄ Markdown files with YAML frontmatter.
export * from "./layout";
export * from "./map";
export { sha256BytesHex, sha256HexSync } from "./sha256";
export { vaultGuide } from "./guide";
export { emitYaml, joinFrontmatter, parseYaml, splitFrontmatter, YamlError } from "./yaml";
export { crc32, zipStore } from "./zip";
