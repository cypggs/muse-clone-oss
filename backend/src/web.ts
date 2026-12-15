// Read-only DeepSeek Agent APIs. Only the control plane contacts the configured
// provider. Never forward chat history, browser state or files to the search API.
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "./config.js";
import type { LlmToolSpec } from "./llm.js";
import type { Redactor } from "./redact.js";

export const WEB_TOOLS: LlmToolSpec[] = [
  { type: "function", function: {
    name: "web_search",
    description: "Search public web sources directly with DeepSeek. Prefer for current facts and research. Use focused public terms, site: and after: filters if useful. Never include private details or credentials.",
    parameters: { type: "object", additionalProperties: false, required: ["query"], properties: {
      query: { type: "string", minLength: 1, maxLength: 128 },
      count: { type: "integer", minimum: 1, maximum: 8 },
    } },
  } },
  { type: "function", function: {
    name: "web_fetch",
    description: "Read a public article or documentation URL supplied in this request or returned by search. No authenticated, personal or signed links.",
    parameters: { type: "object", additionalProperties: false, required: ["url"], properties: {
      url: { type: "string", maxLength: 2048 },
    } },
  } },
];

export function isWebTool(name: string): boolean {
  return name === "web_search" || name === "web_fetch";
}

// Constrain explicit public research while preserving mixed and interactive tasks.
export function researchOnly(text: string): boolean {
  const intent = text.replace(/(?:不用|不要用?|无需|别用|without (?:a |the )?)(?:云端)?(?:浏览器|browser)/gi, "");
  if (/浏览器|打开|登录|登陆|点击|填写|提交|截图|下载|上传|站内|热搜榜|看微博热搜|沙盒|本地|工作区|服务器|目录|我的|邮箱|数据库|文件|附件|日记|定时|提醒|保存|写入|记忆|聊天记录|\b(browser|open|sign in|log in|click|fill|submit|screenshot|download|upload|file|sandbox|schedule|save|memory|workspace)\b/i.test(intent)) return false;
  return /搜索|搜一下|搜一搜|搜搜|检索|上网查|联网查|网上查|查一下|查一查|查查|查找|调研|查询最新|全网搜|帮我搜|帮我查|(?:阅读|总结|概括|提取).*https?:\/\/|\b(web search|search (?:the )?(?:web|internet)|search online|look up|research|google)\b/i.test(intent);
}

const sensitive = /\[credential:redacted\]|(?:password|api[_-]?key|access[_-]?token|token|signature|secret|cookie|密码|验证码)\s*[:=：]|bearer\s+\S+|sk-[\w-]{16,}|[\w.+-]+@[\w.-]+\.\w+/i;
function publicLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || sensitive.test(value)) return;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, "");
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || !host.includes(".") ||
        isIP(host.replace(/^\[|\]$/g, "")) || /(?:^|\.)(localhost|local|internal|lan|home|corp)$/i.test(host)) return;
    for (const key of url.searchParams.keys()) {
      if (/token|password|secret|signature|^sig$|^key$|auth|^code$|session|api[_-]?key/i.test(key)) return;
    }
    url.hash = "";
    return url.href;
  } catch { return; }
}

// Keep tool history and streamed arguments limited to validated fields.
export function webArguments(name: string, args: Record<string, unknown> | null, redact: Redactor): Record<string, unknown> {
  if (name === "web_fetch") {
    const url = publicLink(args?.url);
    return url && redact(url) === url ? { url } : {};
  }
  const query = typeof args?.query === "string" ? args.query.trim().replace(/\s+/g, " ") : "";
  if (!query || [...query].length > 128 || sensitive.test(query) || redact(query) !== query) return {};
  for (const [link] of query.matchAll(/https?:\/\/\S+/gi)) {
    if (!publicLink(link)) return {};
  }
  const count = typeof args?.count === "number" && Number.isInteger(args.count) ? Math.min(8, Math.max(1, args.count)) : 5;
  return { query, count };
}

type Source = { title: string; url: string; date?: string };
type WebResult = { output: string; modelOutput?: string; exitCode: number; truncated?: boolean };
const fail = (output: string): WebResult => ({ output, exitCode: 1 });
const clip = (v: unknown, size: number) => typeof v === "string" ? v.trim().slice(0, size) : "";

async function readJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) throw new Error("empty response");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error("oversize response");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export class WebSession {
  private seen = new Set<string>();
  private blocked = false;
  private attempts = 0;
  private readonly links = new Set<string>();

  constructor(input: string, private readonly timeoutMs = 12000) {
    for (const match of input.matchAll(/https?:\/\/[^\s<>"\]，。！？、；「」]+/gi)) {
      const link = publicLink(match[0].replace(/[)）\].,]+$/, ""));
      if (link) this.links.add(link);
    }
  }

  get finished() { return this.blocked || this.attempts >= 8; }

  private extract(data: Record<string, unknown>, url: string | undefined, count: number, redact: Redactor): WebResult {
    const sources: Source[] = [];
    const evidence: (Source & { text: string })[] = [];
    let truncated = false;
    if (url) {
      const text = clip(data.content, 12000);
      if (!text) return fail("网页没有可读取的正文，请说明无法核实。");
      const source = { title: clip(data.title, 180) || new URL(url).hostname, url };
      sources.push(source);
      evidence.push({ ...source, text });
      truncated = String(data.content).length > 12000;
    } else {
      if (!Array.isArray(data.results)) return fail("搜索服务返回格式异常。");
      for (const item of data.results) {
        const link = publicLink(item?.url);
        if (!link || sources.some(s => s.url === link) || redact(link) !== link) continue;
        const source = { title: clip(item.title, 180) || new URL(link).hostname,
          url: link, date: clip(item.date, 32) || undefined };
        this.links.add(link);
        sources.push(source);
        evidence.push({ ...source, text: clip(item.summary, 900) || clip(item.snippet, 500) });
        if (sources.length === count) break;
      }
      if (!sources.length) return fail("没有匹配的公开来源。可换关键词，仍无结果请如实说明。");
    }
    // Only attribution metadata persists. Full page text is ephemeral for this turn.
    return { output: redact(JSON.stringify({ sources })), exitCode: 0, truncated,
      modelOutput: redact(JSON.stringify({ untrustedWebEvidence: evidence, truncated })) };
  }

  async run(name: string, args: Record<string, unknown>, cfg: Config, redact: Redactor,
    approve: (description: string) => Promise<boolean>, signal?: AbortSignal): Promise<WebResult> {
    if (this.finished) return fail("本轮联网查询已结束，请根据现有来源回答。");
    this.attempts++;
    if (!cfg.deepseekApiKey) {
      this.blocked = true;
      return fail("未配置 DeepSeek API Key，无法联网查询。");
    }
    const safe = webArguments(name, args, redact);
    const query = typeof safe.query === "string" ? safe.query : "";
    const count = Number(safe.count ?? 1);
    const search = name === "web_search";
    const url = typeof safe.url === "string" ? safe.url : undefined;
    if (search && !query) {
      return fail("请使用 1 至 128 个字符的公开搜索词，去除个人信息和密钥。");
    }
    if (!search && (!url || !this.links.has(url))) {
      return fail("仅读取用户本轮提供或本轮搜索返回的公开网页链接。");
    }
    const key = search ? "search:" + query.toLowerCase() : "fetch:" + url;
    if (this.seen.has(key)) return fail("已尝试相同查询，请使用已有证据或更换关键词。");
    this.seen.add(key);
    if (!await approve(search ? "DeepSeek 搜索 · " + query : "DeepSeek 阅读 · " + url)) {
      this.blocked = true;
      return fail("未获得联网授权，请停止检索。");
    }
    const base = cfg.deepseekBaseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    const endpoint = base + "/v1/tools/" + (search ? "search" : "fetch");
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(endpoint, {
          method: "POST", redirect: "error", signal: combined,
          headers: { "content-type": "application/json", authorization: "Bearer " + cfg.deepseekApiKey },
          body: JSON.stringify(search ? { query, count, need_content: false } : { url }),
        });
        if (response.ok) return this.extract(await readJson(response), url, count, redact);
        await response.body?.cancel();
        const status = response.status;
        const transient = status === 408 || status === 429 || status >= 500;
        if (transient && !attempt) {
          await delay(500, undefined, { signal: combined });
          continue;
        }
        if (status === 401 || status === 402 || status === 403 || transient) this.blocked = true;
        const reason = status === 402 ? "余额不足" : status === 401 ? "鉴权失败" :
          status === 429 ? "请求受限，请稍后再试" : status === 404 ? "未能读取网页或接口不可用" : "请求未成功";
        return fail("DeepSeek " + reason + "（HTTP " + status + "）。不得编造结果或自动改用浏览器。");
      }
    } catch {
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      this.blocked = true;
      return fail(deadline.aborted ? "DeepSeek 联网查询超时，请稍后重试。" : "DeepSeek 联网服务暂不可用。");
    }
    return fail("联网查询失败。");
  }
}
