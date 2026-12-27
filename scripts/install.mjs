#!/usr/bin/env node
// 把仓库 plugin/ 下的文件复制到 Alma 插件目录（已存在则覆盖），并打印后续的 refresh 命令。
// 用法：node scripts/install.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const sourceDir = path.join(repoRoot, "plugin");

const pluginsRoot = process.env.ALMA_PLUGINS_DIR
  ? path.resolve(process.env.ALMA_PLUGINS_DIR)
  : path.join(os.homedir(), ".config", "alma", "plugins");
const targetDir = path.join(pluginsRoot, "voice-glossary");
const almaPort = process.env.ALMA_PORT ?? "23001";

if (!fs.existsSync(sourceDir)) {
  console.error(`找不到插件源码目录：${sourceDir}`);
  process.exit(1);
}

const files = fs
  .readdirSync(sourceDir, { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name)
  .sort();

if (files.length === 0) {
  console.error(`插件源码目录为空：${sourceDir}`);
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });

// 先删掉目标目录里仓库已经没有的文件（改名或删掉的源码留在那儿，Alma 编译时仍会算进去）。
const stale = fs
  .readdirSync(targetDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && !files.includes(entry.name))
  .map((entry) => entry.name)
  .sort();
for (const name of stale) fs.rmSync(path.join(targetDir, name), { force: true });

for (const name of files) {
  fs.copyFileSync(path.join(sourceDir, name), path.join(targetDir, name));
}

console.log(`已安装 ${files.length} 个文件到 ${targetDir}`);
for (const name of files) console.log(`  - ${name}`);
if (stale.length > 0) {
  console.log(`清理了 ${stale.length} 个仓库里已不存在的旧文件：`);
  for (const name of stale) console.log(`  - ${name}`);
}
console.log("");
console.log("下一步让 Alma 重新编译并激活插件：");
console.log(`  curl -fsS -X POST http://127.0.0.1:${almaPort}/api/plugins/refresh`);
console.log(`  curl -fsS http://127.0.0.1:${almaPort}/api/plugins/voice-glossary`);
console.log("");
console.log("之后可用命令（启用/停用/打开面板/导入/导出）：");
console.log(
  `  curl -fsS -X POST http://127.0.0.1:${almaPort}/api/plugins/execute-command -H 'Content-Type: application/json' -d '{"commandId":"voice-glossary.enable","args":[]}'`,
);
