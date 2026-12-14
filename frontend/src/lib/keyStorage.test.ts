import { expect, it } from "vitest";
import { keyStorageNote } from "./keyStorage";

it("模型密钥存放位置：本机后端是明文配置文件，不说钥匙串", () => {
  expect(keyStorageNote("file")).toContain("明文 JSON");
  expect(keyStorageNote("browser-indexeddb")).toContain("浏览器");
  for (const backend of ["file", undefined]) expect(keyStorageNote(backend)).not.toContain("钥匙串");
});
