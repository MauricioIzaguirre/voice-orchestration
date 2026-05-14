'use strict';

import { config } from '../config';
import { ConversationMessage, ToolCall } from '../session/SessionState';
import { TOOL_DEFINITIONS } from '../tools/definitions';
import { ILogger } from '../utils/Logger';
import { CircuitBreaker } from '../utils/RetryUtils';

export interface LlmChunk {
  /** Non-empty when the model is streaming text */
  token: string;
  /** Populated at end of stream when the model called tools */
  toolCalls: ToolCall[];
  /** True on the final chunk */
  done: boolean;
  /** 'stop' | 'tool_calls' — set when done=true */
  finishReason: string;
}

export interface LlmStreamResult {
  fullText: string;
  toolCalls: ToolCall[];
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
}

// Ollama /api/chat streaming response line
interface OllamaStreamLine {
  model: string;
  done: boolean;
  message?: {
    role: string;
    content: string;
    tool_calls?: Array<{
      function: {
        name: string;
        arguments: Record<string, unknown> | string;
      };
    }>;
  };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

// OpenAI-compatible SSE delta for tool calls (used when streaming=true with tools)
interface OllamaOpenAiDelta {
  choices: Array<{
    delta: {
      content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
  };
}


/**
 * Strip qwen3 thinking blocks from model output.
 *
 * When think=false is not fully honoured by the Ollama version in use,
 * qwen3 may still emit <think>...</think> blocks at the start of its
 * response. These must be removed before passing text to TTS.
 *
 * Also strips the common "/no_think" suffix that some qwen3 prompts add.
 */
function stripThinkingBlocks(text: string): string {
  // Remove <think>...</think> blocks (including multi-line)
  let clean = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  // Remove orphaned opening/closing tags if block was split across chunks
  clean = clean.replace(/<\/?think>/gi, '');
  // Trim leading/trailing whitespace left by removal
  return clean.trim();
}

/**
 * Ollama LLM client with:
 * - Streaming text responses (sentence-level buffering for TTS)
 * - Tool call detection and accumulation across fragmented SSE chunks
 * - Two-phase strategy: tool resolution (non-streaming) + final response (streaming)
 *
 * Tool calling flow with qwen3:4b:
 *   1. Send messages + tools via /api/chat (stream=false for clarity)
 *   2. If response.message.tool_calls exists → return tool calls
 *   3. Caller executes tools, appends results to messages
 *   4. Caller calls streamFinalResponse() for the text response (stream=true)
 *
 * This two-phase approach is more reliable than detecting tool calls mid-stream
 * because some Ollama versions don't stream tool calls correctly.
 */
export class LlmClient {
  private readonly breaker: CircuitBreaker;

  constructor(private readonly log: ILogger) {
    this.breaker = new CircuitBreaker(5, 30000, 'LLM');
  }

  /**
   * Phase 1: Non-streaming call to detect tool usage.
   * Returns either the direct text response OR a list of tool calls.
   *
   * We use stream=false here for reliable tool_calls JSON extraction.
   * If no tools are needed, falls through to streamFinalResponse.
   */
  async resolveTools(messages: ConversationMessage[]): Promise<{
    text: string;
    toolCalls: ToolCall[];
    usage: { promptTokens: number; completionTokens: number };
  }> {
    const startMs = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.LLM_REQUEST_TIMEOUT_MS);

    try {
      const body = {
        model: config.LLM_MODEL,
        messages,
        tools: TOOL_DEFINITIONS,
        stream: false,
        options: {
          temperature: config.LLM_TEMPERATURE,
          num_predict: config.LLM_MAX_TOKENS,
          num_ctx: config.LLM_NUM_CTX,
          think: config.LLM_THINK,
        },
      };

      const res = await this.breaker.call(() =>
        fetch(`${config.LLM_URL}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
      );

      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`Ollama HTTP ${res.status}: ${txt}`);
      }

      const json = await res.json() as OllamaStreamLine;
      const msg = json.message;

      if (!msg) throw new Error('Ollama returned no message');

      const toolCalls: ToolCall[] = [];
      if (msg.tool_calls?.length) {
        for (let i = 0; i < msg.tool_calls.length; i++) {
          const tc = msg.tool_calls[i];
          const argsStr =
            typeof tc.function.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments);

          toolCalls.push({
            id: `call_${Date.now()}_${i}`,
            type: 'function',
            function: {
              name: tc.function.name,
              arguments: argsStr,
            },
          });
        }
      }

      this.log.info('LLM tool resolve', {
        toolCount: toolCalls.length,
        tools: toolCalls.map(t => t.function.name),
        durationMs: Date.now() - startMs,
      });

      return {
        text: stripThinkingBlocks(msg.content ?? ''),
        toolCalls,
        usage: {
          promptTokens: json.prompt_eval_count ?? 0,
          completionTokens: json.eval_count ?? 0,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Phase 2: Streaming call for the final text response.
   * Yields tokens one by one. No tools are expected at this stage.
   *
   * @param messages  - full conversation including tool results
   * @param onToken   - callback invoked for each streamed token
   * @param signal    - AbortSignal for barge-in cancellation
   */
  async *streamFinalResponse(
    messages: ConversationMessage[],
    signal?: AbortSignal
  ): AsyncGenerator<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.LLM_REQUEST_TIMEOUT_MS);

    // Merge external signal with our timeout
    signal?.addEventListener('abort', () => controller.abort());

    const body = {
      model: config.LLM_MODEL,
      messages,
      // No tools in the final response phase — prevents re-tooling
      stream: true,
      options: {
        temperature: config.LLM_TEMPERATURE,
        num_predict: config.LLM_MAX_TOKENS,
        num_ctx: config.LLM_NUM_CTX,
        think: config.LLM_THINK,
      },
    };

    let res: Response;
    try {
      res = await this.breaker.call(() =>
        fetch(`${config.LLM_URL}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
      );
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }

    if (!res.ok) {
      clearTimeout(timer);
      const txt = await res.text();
      throw new Error(`Ollama HTTP ${res.status}: ${txt}`);
    }

    if (!res.body) {
      clearTimeout(timer);
      throw new Error('Ollama returned no response body');
    }

    try {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let remainder = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        remainder += decoder.decode(value, { stream: true });
        const lines = remainder.split('\n');
        remainder = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          try {
            const parsed: OllamaStreamLine = JSON.parse(trimmed);
            if (parsed.message?.content) {
              const clean = stripThinkingBlocks(parsed.message.content);
              if (clean) yield clean;
            }
            if (parsed.done) return;
          } catch {
            // Malformed line — skip
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await fetch(`${config.LLM_URL}/api/tags`, {
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

/**
 * Split accumulated LLM text into complete sentences for TTS dispatch.
 * Returns { complete: string[], remainder: string }
 *
 * Sentence boundaries: '.', '!', '?', '…' followed by whitespace or end.
 */
export function extractCompleteSentences(text: string): {
  complete: string[];
  remainder: string;
} {
  // Split on sentence-ending punctuation followed by space or end of string
  const sentenceEnd = /([.!?…]+)\s+/g;
  const complete: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = sentenceEnd.exec(text)) !== null) {
    const sentence = text.slice(lastIndex, match.index + match[1].length).trim();
    if (sentence.length > 0) complete.push(sentence);
    lastIndex = match.index + match[0].length;
  }

  return { complete, remainder: text.slice(lastIndex) };
}
