import fs from "node:fs";
import path from "node:path";

/** 示例 program 任务：在工作区写一份日报，返回产物路径 */
export default async function report({ payload, workspace, log }) {
  const day = payload.day ?? new Date().toISOString().slice(0, 10);
  const dir = path.join(workspace, "reports");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${day}.md`);
  fs.writeFileSync(file, `# ${day} 日报\n\n- 生成时间：${new Date().toISOString()}\n`, "utf8");
  log(`已写 ${file}`);
  return { result: `日报已生成：reports/${day}.md`, artifacts: [`reports/${day}.md`] };
}
