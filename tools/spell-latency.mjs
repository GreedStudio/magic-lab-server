// Match one Workers Logs spell_attempt with Bifrost HTTP completion.
// Use Docker's millisecond timestamp, not the application log's rounded seconds.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [id, sent, headers] = process.argv.slice(2);
if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
    !/^\d{13}$/.test(sent) || (headers !== undefined && (!/^\d{13}$/.test(headers) || +headers < +sent))) {
  console.error("node tools/spell-latency.mjs <gateway_id> <sent_at_ms> [headers_at_ms]");
  process.exit(2);
}
const container = process.env.GATEWAY_CONTAINER;
if (!container || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) {
  console.error("请将 GATEWAY_CONTAINER 设为本机模型网关容器名。");
  process.exit(2);
}
const docker = spawn("docker", ["logs", "--timestamps", "--since", new Date(+sent - 10000).toISOString(),
  "--until", new Date(+sent + 150000).toISOString(), container], { stdio: ["ignore", "pipe", "pipe"] });
let found = false;
async function scan(stream) {
  for await (const line of createInterface({ input: stream })) {
    if (!line.includes(id)) continue;
    const pos = line.indexOf(" ");
    const end = Date.parse(line.slice(0, pos));
    let row;
    try { row = JSON.parse(line.slice(pos + 1)); } catch { continue; }
    const duration = row["http.request_duration_ms"];
    if (row.request_id !== id || row["http.target"] !== "/v1/chat/completions" ||
        !Number.isFinite(end) || !Number.isFinite(duration)) continue;
    console.log(JSON.stringify({
      gateway_id: id, status: row["http.status_code"], before_gateway_ms: end - duration - Number(sent),
      gateway_http_ms: duration, after_gateway_to_headers_ms: headers ? Number(headers) - end : undefined,
    }));
    found = true;
  }
}
await Promise.all([scan(docker.stdout), scan(docker.stderr)]);
if (!found) {
  console.error("未匹配到 Bifrost 完成记录，请检查时间、容器和日志保留范围。");
  process.exitCode = 1;
}
