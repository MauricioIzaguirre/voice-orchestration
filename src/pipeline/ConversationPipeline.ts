'use strict';

import { SttClient } from '../clients/SttClient';
import { LlmClient, extractCompleteSentences } from '../clients/LlmClient';
import { TtsClient } from '../clients/TtsClient';
import { ToolExecutor, ToolExecutionContext } from '../tools/ToolExecutor';
import { ConversationMessage, ToolCall } from '../session/SessionState';
import { config } from '../config';
import { ILogger } from '../utils/Logger';

export interface PipelineCallbacks {
  /**
   * Called with each PCM audio chunk from TTS.
   * The caller writes this to the Asterisk AudioSocket.
   * Returns false if the audio should stop (e.g., connection closed).
   */
  onAudioChunk(chunk: Buffer): boolean;

  /** Called when the first audio chunk arrives (for latency metrics) */
  onFirstAudio?(): void;

  /** Called if the pipeline finishes because barge-in was triggered */
  onInterrupted?(): void;

  /** Emits each sentence as it's about to be spoken (for logging) */
  onSentence?(sentence: string): void;

  /** Emits each tool call before execution */
  onToolCall?(name: string, args: Record<string, unknown>): void;

  /** Emits tool result after execution */
  onToolResult?(name: string, durationMs: number, success: boolean): void;
}

export interface PipelineResult {
  transcript: string;
  llmResponse: string;
  interrupted: boolean;
  toolIterations: number;
  totalToolMs: number;
  sttDurationMs: number;
  llmDurationMs: number;
  ttsDurationMs: number;
}

/**
 * ConversationPipeline orchestrates one full turn:
 *   PCM audio → STT → LLM (with tool execution loop) → TTS → PCM audio
 *
 * Tool-calling loop (agentic reasoning):
 *   The pipeline supports up to LLM_MAX_TOOL_ITERATIONS rounds of:
 *     LLM decides → calls tools → tool results appended → LLM continues
 *   After tool resolution the final streaming response is piped to TTS.
 *
 * Barge-in:
 *   An AbortController is passed through the TTS streaming path.
 *   When interrupt() is called, the signal fires, TTS stops within ~85ms.
 */
export class ConversationPipeline {
  private interrupted = false;
  private bargeInController: AbortController = new AbortController();
  private activeTtsClient: TtsClient | null = null;

  constructor(
    private readonly stt: SttClient,
    private readonly llm: LlmClient,
    private readonly toolCtx: ToolExecutionContext,
    private readonly log: ILogger
  ) {}

  /**
   * Execute a full turn from raw caller PCM audio.
   *
   * @param audioBuffer  Accumulated PCM16 8kHz caller audio
   * @param history      Full conversation history (mutated — appends new turns)
   * @param callbacks    Audio + event callbacks
   */
  async run(
    audioBuffer: Buffer,
    history: ConversationMessage[],
    callbacks: PipelineCallbacks
  ): Promise<PipelineResult> {
    this.interrupted = false;
    this.bargeInController = new AbortController();

    // ── 1. STT ──────────────────────────────────────────────────────────
    const sttStart = Date.now();
    const sttResult = await this.stt.transcribe(audioBuffer);
    const sttDurationMs = Date.now() - sttStart;

    if (!sttResult.text.trim()) {
      this.log.info('STT returned empty transcript — ignoring turn');
      return {
        transcript: '',
        llmResponse: '',
        interrupted: false,
        toolIterations: 0,
        totalToolMs: 0,
        sttDurationMs,
        llmDurationMs: 0,
        ttsDurationMs: 0,
      };
    }

    this.log.info('Transcript', { text: sttResult.text, confidence: sttResult.confidence });
    history.push({ role: 'user', content: sttResult.text });

    // ── 2. LLM + Tool Loop ───────────────────────────────────────────────
    const llmStart = Date.now();
    let toolIterations = 0;
    let totalToolMs = 0;
    let llmFinalResponse = '';

    for (let iteration = 0; iteration < config.LLM_MAX_TOOL_ITERATIONS; iteration++) {
      const { text, toolCalls, usage } = await this.llm.resolveTools(history);

      if (toolCalls.length === 0) {
        // No tools — this is the final text response
        llmFinalResponse = text;
        break;
      }

      // Tool calls present — record the assistant message with tool_calls
      const assistantMsg: ConversationMessage = {
        role: 'assistant',
        content: text,
        tool_calls: toolCalls,
      };
      history.push(assistantMsg);
      toolIterations++;

      this.log.info('LLM tool calls', {
        iteration,
        tools: toolCalls.map(t => t.function.name),
      });

      // Execute all tools
      const executor = new ToolExecutor(this.toolCtx, this.log);
      const toolStart = Date.now();

      for (const call of toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try { parsedArgs = JSON.parse(call.function.arguments); } catch { /* */ }
        callbacks.onToolCall?.(call.function.name, parsedArgs);
      }

      const results = await executor.executeAll(toolCalls);
      totalToolMs += Date.now() - toolStart;

      for (const r of results) {
        callbacks.onToolResult?.(r.name, r.durationMs, r.success);
        // Append tool result as a 'tool' role message
        history.push({
          role: 'tool',
          content: r.result,
          tool_call_id: r.tool_call_id,
          name: r.name,
        });
      }

      // If this was the last allowed iteration, break and use accumulated text
      if (iteration === config.LLM_MAX_TOOL_ITERATIONS - 1) {
        llmFinalResponse = 'I encountered an issue processing your request. Please try again.';
      }
    }

    const llmDurationMs = Date.now() - llmStart;

    // Append assistant's final response to history
    if (llmFinalResponse) {
      history.push({ role: 'assistant', content: llmFinalResponse });
    } else {
      // Use streaming for the final response after tool resolution
      const streamResult = await this.streamLlmAndSpeak(history, callbacks);
      llmFinalResponse = streamResult.text;
      history.push({ role: 'assistant', content: llmFinalResponse });

      return {
        transcript: sttResult.text,
        llmResponse: llmFinalResponse,
        interrupted: this.interrupted,
        toolIterations,
        totalToolMs,
        sttDurationMs,
        llmDurationMs: llmDurationMs + streamResult.durationMs,
        ttsDurationMs: streamResult.ttsDurationMs,
      };
    }

    // ── 3. TTS streaming for direct (non-tool) response ──────────────────
    const ttsStart = Date.now();
    await this.speakText(llmFinalResponse, callbacks);
    const ttsDurationMs = Date.now() - ttsStart;

    return {
      transcript: sttResult.text,
      llmResponse: llmFinalResponse,
      interrupted: this.interrupted,
      toolIterations,
      totalToolMs,
      sttDurationMs,
      llmDurationMs,
      ttsDurationMs,
    };
  }

  /**
   * Stream LLM tokens, buffer into sentences, dispatch each to TTS.
   * Used for tool-resolved final response where streaming is desired.
   */
  private async streamLlmAndSpeak(
    history: ConversationMessage[],
    callbacks: PipelineCallbacks
  ): Promise<{ text: string; durationMs: number; ttsDurationMs: number }> {
    const start = Date.now();
    let accumulated = '';
    let fullText = '';
    let firstAudio = false;
    let ttsDurationMs = 0;

    const tokenStream = this.llm.streamFinalResponse(history, this.bargeInController.signal);

    for await (const token of tokenStream) {
      if (this.interrupted) break;
      accumulated += token;
      fullText += token;

      const { complete, remainder } = extractCompleteSentences(accumulated);
      accumulated = remainder;

      for (const sentence of complete) {
        if (this.interrupted) break;
        callbacks.onSentence?.(sentence);

        const ttsStart = Date.now();
        const ttsClient = new TtsClient(this.log);
        this.activeTtsClient = ttsClient;
        let audioSent = false;

        for await (const chunk of ttsClient.stream(
          { text: sentence },
          this.bargeInController.signal
        )) {
          if (!audioSent) {
            if (!firstAudio) { firstAudio = true; callbacks.onFirstAudio?.(); }
            audioSent = true;
          }
          const ok = callbacks.onAudioChunk(chunk);
          if (!ok || this.interrupted) {
            await ttsClient.interrupt();
            break;
          }
        }

        this.activeTtsClient = null;
        ttsDurationMs += Date.now() - ttsStart;
      }
    }

    // Flush any remaining text
    if (accumulated.trim() && !this.interrupted) {
      callbacks.onSentence?.(accumulated.trim());
      const ttsClient = new TtsClient(this.log);
      this.activeTtsClient = ttsClient;
      const ttsStart = Date.now();

      for await (const chunk of ttsClient.stream(
        { text: accumulated.trim() },
        this.bargeInController.signal
      )) {
        const ok = callbacks.onAudioChunk(chunk);
        if (!ok || this.interrupted) {
          await ttsClient.interrupt();
          break;
        }
      }
      this.activeTtsClient = null;
      ttsDurationMs += Date.now() - ttsStart;
    }

    if (this.interrupted) callbacks.onInterrupted?.();

    return { text: fullText, durationMs: Date.now() - start, ttsDurationMs };
  }

  /**
   * Speak a fixed text string, sentence by sentence.
   */
  private async speakText(
    text: string,
    callbacks: PipelineCallbacks
  ): Promise<void> {
    // Split on sentence boundaries
    const sentenceRegex = /[^.!?…]+[.!?…]*/g;
    const sentences = text.match(sentenceRegex) ?? [text];
    let firstAudio = false;

    for (const sentence of sentences) {
      const trimmed = sentence.trim();
      if (!trimmed || this.interrupted) break;

      callbacks.onSentence?.(trimmed);

      const ttsClient = new TtsClient(this.log);
      this.activeTtsClient = ttsClient;

      for await (const chunk of ttsClient.stream(
        { text: trimmed },
        this.bargeInController.signal
      )) {
        if (!firstAudio) {
          firstAudio = true;
          callbacks.onFirstAudio?.();
        }
        const ok = callbacks.onAudioChunk(chunk);
        if (!ok || this.interrupted) {
          await ttsClient.interrupt();
          break;
        }
      }

      this.activeTtsClient = null;
    }

    if (this.interrupted) callbacks.onInterrupted?.();
  }

  /**
   * Trigger barge-in: abort streaming LLM + interrupt TTS.
   * Safe to call from any concurrent path (AudioSocket listener loop).
   */
  async bargeIn(): Promise<void> {
    if (this.interrupted) return;
    this.interrupted = true;
    this.log.info('Barge-in triggered');

    // 1. Abort the LLM streaming generator
    this.bargeInController.abort();

    // 2. Interrupt TTS WebSocket (stops within ~85ms)
    if (this.activeTtsClient) {
      await this.activeTtsClient.interrupt();
    }
  }

  isInterrupted(): boolean {
    return this.interrupted;
  }
}
