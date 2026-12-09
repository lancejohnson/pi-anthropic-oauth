import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/messages.js";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  calculateCost,
  type TranscriptContext,
  type ToolCall,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
} from "@earendil-works/pi-ai";
import { isClaudeOAuthAccessToken, USER_AGENT } from "./auth.js";
import {
  convertPiMessagesToAnthropic,
  convertPiToolsToAnthropic,
  fromClaudeCodeToolName,
  type IndexedBlock,
} from "./convert.js";
import { buildAnthropicSystemPrompt } from "./prompt.js";
import { resolveProviderContext } from "./context.js";
import {
  formatAnthropicUsageLimitError,
  getCachedAnthropicOAuthUsage,
  isRateLimitError,
  saveRateLimitHeaders,
} from "./usage.js";

const REQUIRED_BETAS = [
  "claude-code-20250219",
  "oauth-2025-04-20",
  // fine-grained-tool-streaming removed: it ships the model's raw, unvalidated
  // tool-input JSON. For large edits full of quotes/newlines the streamed
  // string escaping breaks, so a field (e.g. edit.oldText) swallows the rest of
  // the structure — surfacing as either a hard JSON.parse crash or a wrong-shape
  // schema-validation failure. Default streaming has the server validate/buffer
  // tool JSON, guaranteeing well-formed, correctly-structured input.
  "interleaved-thinking-2025-05-14",
] as const;

/**
 * Why a stop that maps to "error" happened. Without it pi reports "Unknown error": seen
 * 2026-11-02, Opus refused a 740k-token session (stop_reason "refusal", category "cyber")
 * and every chat and compaction call failed with no reason shown.
 */
export function stopErrorMessage(
  reason: string | null | undefined,
  details?: { explanation?: string | null; category?: string | null } | null,
): string {
  if (reason === "refusal") {
    const why = details?.explanation || "The model refused to complete the request";
    return details?.category ? `Refused (${details.category}): ${why}` : why;
  }
  return `Anthropic stopped with: ${reason ?? "no stop reason"}`;
}

function mapStopReason(reason: string | null | undefined): StopReason {
  switch (reason) {
    case "end_turn":
    case "pause_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "toolUse";
    default:
      return "error";
  }
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function makeDefaultHeaders(
  isOAuth: boolean,
  options?: SimpleStreamOptions,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "anthropic-dangerous-direct-browser-access": "true",
  };

  if (isOAuth) {
    headers["anthropic-beta"] = REQUIRED_BETAS.join(",");
    headers["user-agent"] = USER_AGENT;
    headers["x-app"] = "cli";
  } else {
    headers["anthropic-beta"] = ["interleaved-thinking-2025-05-14"].join(",");
  }

  if (options?.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      const normalizedKey = key.toLowerCase();
      if (
        isOAuth &&
        (normalizedKey === "x-api-key" || normalizedKey === "authorization")
      ) {
        continue;
      }
      const existingKey = Object.keys(headers).find(
        (header) => header.toLowerCase() === normalizedKey,
      );
      if (existingKey) delete headers[existingKey];
      if (value !== null) headers[key] = value;
    }
  }

  return headers;
}

export function streamAnthropicOAuth(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const apiKey = options?.apiKey;
  const isOAuth = apiKey ? isClaudeOAuthAccessToken(apiKey) : false;

  void (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };

    try {
      if (!apiKey) {
        throw new Error(
          "No Anthropic auth available. Run /login and choose Claude Pro/Max.",
        );
      }

      const defaultHeaders = makeDefaultHeaders(isOAuth, options);

      if (isOAuth) defaultHeaders.authorization = `Bearer ${apiKey}`;

      const client = new Anthropic({
        baseURL: model.baseUrl,
        apiKey: isOAuth ? null : apiKey,
        authToken: isOAuth ? apiKey : null,
        defaultHeaders,
        dangerouslyAllowBrowser: true,
      });

      const maxTokens =
        options?.maxTokens || Math.floor(model.maxTokens / 3);

      const params: MessageCreateParamsStreaming = {
        model: model.id,
        messages: convertPiMessagesToAnthropic(context.messages, isOAuth, model),
        max_tokens: maxTokens,
        stream: true,
      };

      const { systemPrompt, tools } = resolveProviderContext(context.messages);
      const system = buildAnthropicSystemPrompt(systemPrompt, isOAuth);
      if (system) params.system = system as never;
      if (tools.length)
        params.tools = convertPiToolsToAnthropic(tools, isOAuth);

      // Match Pi's built-in retention policy, including cache-free summary calls.
      const retention = options?.cacheRetention ??
        ((options?.env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) === "long" ? "long" : "short");
      const supportsLong = !model.compat || !("supportsLongCacheRetention" in model.compat) ||
        model.compat.supportsLongCacheRetention !== false;
      const cacheControl = retention === "none" ? undefined : {
        type: "ephemeral" as const,
        ...(retention === "long" && supportsLong ? { ttl: "1h" as const } : {}),
      };
      const cacheBlocks = [
        ...(Array.isArray(params.system) ? params.system : []),
        ...params.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []),
      ];
      for (const block of cacheBlocks) {
        if ("cache_control" in block) {
          if (cacheControl) block.cache_control = cacheControl;
          else delete block.cache_control;
        }
      }

      if (options?.reasoning && model.reasoning && maxTokens > 1) {
        const defaultBudgets: Record<string, number> = {
          minimal: 1024,
          low: 4096,
          medium: 10240,
          high: 20480,
          xhigh: 32000,
        };
        const customBudget =
          options.thinkingBudgets?.[
            options.reasoning as keyof typeof options.thinkingBudgets
          ];
        const requestedBudget =
          customBudget ?? defaultBudgets[options.reasoning] ?? 10240;

        params.thinking = {
          type: "enabled",
          budget_tokens: Math.min(requestedBudget, maxTokens - 1),
        };
      }

      // Raw stream instead of the MessageStream helper: MessageStream
      // accumulates tool_use input and JSON.parses it on content_block_stop,
      // which throws under fine-grained-tool-streaming (input may be invalid
      // mid-flight) and aborts the turn. The raw stream yields the same
      // RawMessageStreamEvents; tool args are already parsed leniently below.
      const { data: anthropicStream, response: httpResponse } =
        await client.messages
          .create(params, {
            signal: options?.signal,
          })
          .withResponse();
      void saveRateLimitHeaders(httpResponse.headers);

      if (options?.onResponse) {
        try {
          await options.onResponse(
            {
              status: httpResponse.status,
              headers: headersToRecord(httpResponse.headers),
            },
            model,
          );
        } catch {
          // Response hooks are best-effort and should not break streaming.
        }
      }

      stream.push({ type: "start", partial: output });

      const blocks = output.content as IndexedBlock[];

      for await (const event of anthropicStream) {
        if (event.type === "message_start") {
          output.usage.input = event.message.usage.input_tokens || 0;
          output.usage.output = event.message.usage.output_tokens || 0;
          output.usage.cacheRead =
            (event.message.usage as { cache_read_input_tokens?: number })
              .cache_read_input_tokens || 0;
          output.usage.cacheWrite =
            (event.message.usage as { cache_creation_input_tokens?: number })
              .cache_creation_input_tokens || 0;
          output.usage.totalTokens =
            output.usage.input +
            output.usage.output +
            output.usage.cacheRead +
            output.usage.cacheWrite;
          calculateCost(model, output.usage);
          continue;
        }

        if (event.type === "content_block_start") {
          if (event.content_block.type === "text") {
            output.content.push({
              type: "text",
              text: "",
              index: event.index,
            } as IndexedBlock);
            stream.push({
              type: "text_start",
              contentIndex: output.content.length - 1,
              partial: output,
            });
          } else if (event.content_block.type === "thinking") {
            output.content.push({
              type: "thinking",
              thinking: "",
              thinkingSignature: "",
              index: event.index,
            } as IndexedBlock);
            stream.push({
              type: "thinking_start",
              contentIndex: output.content.length - 1,
              partial: output,
            });
          } else if (event.content_block.type === "redacted_thinking") {
            output.content.push({
              type: "thinking",
              thinking: "[Reasoning redacted]",
              thinkingSignature: event.content_block.data,
              redacted: true,
              index: event.index,
            } as IndexedBlock);
            stream.push({
              type: "thinking_start",
              contentIndex: output.content.length - 1,
              partial: output,
            });
          } else if (event.content_block.type === "tool_use") {
            output.content.push({
              type: "toolCall",
              id: event.content_block.id,
              name: isOAuth
                ? fromClaudeCodeToolName(
                    event.content_block.name,
                    tools,
                  )
                : event.content_block.name,
              arguments: {},
              partialJson: "",
              index: event.index,
            } as IndexedBlock);
            stream.push({
              type: "toolcall_start",
              contentIndex: output.content.length - 1,
              partial: output,
            });
          }
          continue;
        }

        if (event.type === "content_block_delta") {
          const contentIndex = blocks.findIndex(
            (block) => block.index === event.index,
          );
          const block = blocks[contentIndex];
          if (!block) continue;

          if (event.delta.type === "text_delta" && block.type === "text") {
            block.text += event.delta.text;
            stream.push({
              type: "text_delta",
              contentIndex,
              delta: event.delta.text,
              partial: output,
            });
          } else if (
            event.delta.type === "thinking_delta" &&
            block.type === "thinking"
          ) {
            block.thinking += event.delta.thinking;
            stream.push({
              type: "thinking_delta",
              contentIndex,
              delta: event.delta.thinking,
              partial: output,
            });
          } else if (
            event.delta.type === "signature_delta" &&
            block.type === "thinking"
          ) {
            block.thinkingSignature =
              (block.thinkingSignature || "") + event.delta.signature;
          } else if (
            event.delta.type === "input_json_delta" &&
            block.type === "toolCall"
          ) {
            block.partialJson += event.delta.partial_json;
            try {
              block.arguments = JSON.parse(block.partialJson) as ToolCall["arguments"];
            } catch {}
            stream.push({
              type: "toolcall_delta",
              contentIndex,
              delta: event.delta.partial_json,
              partial: output,
            });
          }
          continue;
        }

        if (event.type === "content_block_stop") {
          const contentIndex = blocks.findIndex(
            (block) => block.index === event.index,
          );
          const block = blocks[contentIndex];
          if (!block) continue;

          delete (block as { index?: number }).index;
          if (block.type === "text") {
            stream.push({
              type: "text_end",
              contentIndex,
              content: block.text,
              partial: output,
            });
          } else if (block.type === "thinking") {
            stream.push({
              type: "thinking_end",
              contentIndex,
              content: block.thinking,
              partial: output,
            });
          } else if (block.type === "toolCall") {
            try {
              block.arguments = JSON.parse(block.partialJson) as ToolCall["arguments"];
            } catch {}
            delete (block as { partialJson?: string }).partialJson;
            stream.push({
              type: "toolcall_end",
              contentIndex,
              toolCall: block,
              partial: output,
            });
          }
          continue;
        }

        if (event.type === "message_delta") {
          output.stopReason = mapStopReason(event.delta.stop_reason);
          if (output.stopReason === "error") {
            output.errorMessage = stopErrorMessage(
              event.delta.stop_reason,
              (event.delta as { stop_details?: { explanation?: string; category?: string } }).stop_details,
            );
          }
          output.usage.input =
            (event.usage as { input_tokens?: number }).input_tokens ||
            output.usage.input;
          output.usage.output =
            (event.usage as { output_tokens?: number }).output_tokens ||
            output.usage.output;
          output.usage.cacheRead =
            (event.usage as { cache_read_input_tokens?: number })
              .cache_read_input_tokens || 0;
          output.usage.cacheWrite =
            (event.usage as { cache_creation_input_tokens?: number })
              .cache_creation_input_tokens || 0;
          const thinkingTokens = (
            event.usage as {
              output_tokens_details?: { thinking_tokens?: number };
            }
          ).output_tokens_details?.thinking_tokens;
          if (thinkingTokens != null) {
            output.usage.reasoning = thinkingTokens;
          }
          output.usage.totalTokens =
            output.usage.input +
            output.usage.output +
            output.usage.cacheRead +
            output.usage.cacheWrite;
          calculateCost(model, output.usage);
        }
      }

      if (options?.signal?.aborted) throw new Error("Request aborted");
      if (output.stopReason === "error") throw new Error(output.errorMessage);
      stream.push({
        type: "done",
        reason: output.stopReason as "stop" | "length" | "toolUse",
        message: output,
      });
      stream.end();
    } catch (error) {
      // A refusal (429) carries the same headers, and is when they matter most.
      void saveRateLimitHeaders((error as { headers?: Headers } | null)?.headers);
      for (const block of output.content as Array<{
        index?: number;
        partialJson?: string;
      }>) {
        delete block.index;
        delete block.partialJson;
      }
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      const originalError =
        error instanceof Error ? error.message : String(error);
      output.errorMessage = originalError;

      if (
        isOAuth &&
        apiKey &&
        !options?.signal?.aborted &&
        isRateLimitError(error)
      ) {
        const usage = await getCachedAnthropicOAuthUsage(apiKey, model.baseUrl);
        const enrichedError = usage
          ? formatAnthropicUsageLimitError(usage, model.id)
          : undefined;
        if (enrichedError) output.errorMessage = enrichedError;
      }

      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}
