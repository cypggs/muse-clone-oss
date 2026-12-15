// DeepSeek inference proxy client (OpenAI-compatible chat completions).
// The API key lives ONLY in the control plane and is shared with web.ts.

export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | LlmContentPart[] | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  /** Reasoning models (deepseek-flash): must be echoed back on follow-ups. */
  reasoning_content?: string | null;
}

export interface LlmToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface LlmStreamResult {
  content: string;
  toolCalls: LlmMessage["tool_calls"];
  reasoningContent?: string | null;
  usage: LlmUsage;
}

export interface LlmClient {
  streamChat(opts: {
    messages: LlmMessage[];
    tools?: LlmToolSpec[];
    signal?: AbortSignal;
    onDelta?: (delta: string) => void;
  }): Promise<LlmStreamResult>;
  /** Short non-streaming completion (used for chat auto-titling). */
  complete(opts: { messages: LlmMessage[]; signal?: AbortSignal; maxTokens?: number }): Promise<string>;
}

interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    message?: { content?: string | null };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function createDeepSeekClient(cfg: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  firstTokenMs?: number;
  idleMs?: number;
  totalMs?: number;
}): LlmClient {
  const endpoint = `${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`;

  async function* parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<OpenAiStreamChunk> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const rawLine of block.split("\n")) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") return;
          try {
            yield JSON.parse(data) as OpenAiStreamChunk;
          } catch {
            /* ignore malformed keep-alive fragments */
          }
        }
      }
    }
    // Do not interpret an interrupted stream as an executable tool call.
    throw new Error("model_stream_interrupted");
  }

  return {
    async streamChat({ messages, tools, signal, onDelta }) {
      if (!cfg.apiKey) throw new Error("DEEPSEEK_API_KEY is not configured");
      const deadline = new AbortController();
      const combined = AbortSignal.any(signal ? [deadline.signal, signal] : [deadline.signal]);
      let timer: NodeJS.Timeout;
      const arm = (ms: number, code: string) => {
        clearTimeout(timer);
        timer = setTimeout(() => deadline.abort(new Error(code)), ms);
        timer.unref();
      };
      const total = setTimeout(() => deadline.abort(new Error("model_total_timeout")), cfg.totalMs ?? 180_000);
      total.unref();
      arm(cfg.firstTokenMs ?? 60_000, "model_first_token_timeout");
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify({
            model: cfg.model,
            messages,
            tools,
            stream: true,
            stream_options: { include_usage: true },
          }),
          signal: combined,
        });
        if (!response.ok || !response.body) {
          const text = (await response.text().catch(() => "")).slice(0, 500);
          throw new Error(`DeepSeek request failed (${response.status}): ${text}`);
        }

        let content = "";
        let reasoningContent = "";
        const toolCalls = new Map<number, { id: string; name: string; args: string }>();
        let usage: LlmUsage = { promptTokens: 0, completionTokens: 0 };

        for await (const chunk of parseSse(response.body)) {
          const delta = chunk.choices?.[0]?.delta;
          if (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length) {
            arm(cfg.idleMs ?? 30_000, "model_idle_timeout");
          }
          if (delta?.reasoning_content) {
            reasoningContent += delta.reasoning_content;
          }
          if (delta?.content) {
            content += delta.content;
            onDelta?.(delta.content);
          }
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const existing = toolCalls.get(tc.index) ?? { id: "", name: "", args: "" };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.args += tc.function.arguments;
              toolCalls.set(tc.index, existing);
            }
          }
          if (chunk.usage) {
            usage = {
              promptTokens: chunk.usage.prompt_tokens ?? usage.promptTokens,
              completionTokens: chunk.usage.completion_tokens ?? usage.completionTokens,
            };
          }
        }

        return {
          content,
          toolCalls: [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => ({
            id: tc.id || `call-${Math.random().toString(36).slice(2)}`,
            type: "function" as const,
            function: { name: tc.name, arguments: tc.args },
          })),
          reasoningContent: reasoningContent || null,
          usage,
        };
      } catch (err) {
        if (combined.aborted) throw combined.reason;
        throw err;
      } finally {
        clearTimeout(timer!);
        clearTimeout(total);
      }
    },

    async complete({ messages, signal, maxTokens = 40 }) {
      if (!cfg.apiKey) throw new Error("DEEPSEEK_API_KEY is not configured");
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({ model: cfg.model, messages, max_tokens: maxTokens, stream: false }),
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(12_000)]),
      });
      if (!response.ok) {
        const text = (await response.text().catch(() => "")).slice(0, 500);
        throw new Error(`DeepSeek request failed (${response.status}): ${text}`);
      }
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      return data.choices?.[0]?.message?.content?.trim() ?? "";
    },
  };
}

/** Deterministic LLM double for tests. */
export function createMockLlm(
  handler: (messages: LlmMessage[]) => {
    content?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    usage?: LlmUsage;
  },
): LlmClient {
  return {
    async streamChat({ messages, onDelta }) {
      const result = handler(messages);
      if (result.content && onDelta) onDelta(result.content);
      return {
        content: result.content ?? "",
        toolCalls: (result.toolCalls ?? []).map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
        usage: result.usage ?? { promptTokens: 10, completionTokens: 5 },
      };
    },
    async complete({ messages }) {
      return handler(messages).content ?? "";
    },
  };
}
