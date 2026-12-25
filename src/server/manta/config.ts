import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Match the native bridge's customer for the planner, reviewer and E1 proxy.
export function finModelConfig(root = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")) {
  const file = path.join(root, "rustcode", "config.toml");
  const config = Bun.TOML.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const remora = path.join(root, "remora");
  if (typeof config.default_base_url === "string" &&
      /^http:\/\/127\.0\.0\.1:8343\/v1\/?$/.test(config.default_base_url) &&
      fs.existsSync(path.join(remora, "router.json"))) {
    const key = fs.readFileSync(path.join(remora, "fin.key"), "utf8").trim();
    if (!/^[!-~]{24,}$/.test(key)) throw new Error("Invalid Fin gateway key");
    config.default_api_key = key;
  }
  return config;
}
