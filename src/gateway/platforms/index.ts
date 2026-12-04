import { registerPlatform } from "../platform.ts";
import { createFakePlatform } from "./fake/index.ts";
import { createWecomPlatform } from "./wecom/index.ts";

let registered = false;

/** 内置平台注册：新增飞书 / QQ 在这里加一行 + 一个目录，命令入口与 handler 不动 */
export function registerBuiltinPlatforms(): void {
  if (registered) return;
  registered = true;
  registerPlatform("wecom", createWecomPlatform);
  registerPlatform("fake", createFakePlatform);
}
