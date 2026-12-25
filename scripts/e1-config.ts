// Pin an explicit local provider for a complete E1 batch. Never pass credentials via argv or logs.
import assert from "node:assert/strict";
import fs from "node:fs";
import { finModelConfig } from "../src/server/manta/config";

export function e1Config(input: unknown) {
  const {default_model, default_base_url, default_api_key} = (input ?? {}) as Record<string, unknown>;
  assert(default_model === "DeepSeek-V4-Flash-Vision-Exp", "Unexpected E1 model");
  assert(typeof default_base_url === "string" && /^http:\/\/127\.0\.0\.1:(18098|8341|8343)\/v1\/?$/.test(default_base_url),
    "Unexpected E1 endpoint. Choose the local DeepSeek connection, Remora or Manta Serve.");
  assert(typeof default_api_key === "string" && default_api_key.trim(), "Missing E1 credential");
  return {default_model, default_base_url:default_base_url.replace(/\/$/,""), default_api_key};
}

export function readE1Config() {
  const file = process.env.FIN_E1_CONFIG;
  return e1Config(file ? Bun.TOML.parse(fs.readFileSync(file, "utf8")) : finModelConfig());
}
