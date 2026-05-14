'use strict';

import * as net from 'net';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

import {
  SessionState,
  SessionEvent,
  ConversationMessage,
  SessionContext,
  StateTransition,
} from './SessionState';
import { AudioSocketParser, buildAudioFrame, buildSilenceFrame, FRAME_BYTES } from '../audio/AudioSocketProtocol';
import { VadProcessor } from '../audio/VadProcessor';
import { SttClient } from '../clients/SttClient';
import { LlmClient } from '../clients/LlmClient';
import { TtsClient } from '../clients/TtsClient';
import { ConversationPipeline } from '../pipeline/ConversationPipeline';
import { ToolExecutionContext } from '../tools/ToolExecutor';
import { config } from '../config';
import { ILogger, sessionLogger } from '../utils/Logger';
import {
  TurnMetrics,
  SessionMetrics,
  createSessionMetrics,
  finalizeSessionMetrics,
} from '../utils/Metrics';

export interface SessionOptions {
  socket: net.Socket;
  callUuid: string;
  tenantId: string;
  remoteAddress: string;
  channelId?: string;
  systemPromptOverride?: string;
}

/**
 * CallSession manages the complete lifecycle of one voice call.
 *
 * State machine:
 *   IDLE → LISTENING → TRANSCRIBING → THINKING → SPEAKING → LISTENING (loop)
 *   Any state → TERMINATED (hangup or fatal error)
 *
 * Key design decisions:
 *   - One VadProcessor per session (stateful frame counters, reset between states)
 *   - Audio buffer accumulated in LISTENING state, cleared on each turn start
 *   - Barge-in: VAD runs with higher threshold in SPEAKING state;
 *     N consecutive speech frames → pipeline.bargeIn() → state → LISTENING
 *   - Greeting spoken once on IDLE→LISTENING transition
 *   - All audio writes to Asterisk serialized through writeAudio()
 *   - Session cleans up all resources on TERMINATED
 */
export class CallSession extends EventEmitter {
  public readonly sessionId: string;
  public readonly ctx: SessionContext;

  private state: SessionState = SessionState.IDLE;
  private transitions: StateTransition[] = [];

  private readonly socket: net.Socket;
  private readonly parser: AudioSocketParser;
  private readonly vad: VadProcessor;
  private readonly stt: SttClient;
  private readonly llm: LlmClient;
  private readonly log: ILogger;
  private readonly metrics: SessionMetrics;
  private readonly systemPrompt: string;

  // Per-turn state
  private audioBuffer: Buffer = Buffer.alloc(0);
  private currentPipeline: ConversationPipeline | null = null;
  private turnIndex = 0;
  private currentTurn: Partial<TurnMetrics> | null = null;

  // Conversation history shared across all turns
  private readonly history: ConversationMessage[] = [];

  // Prevents concurrent pipeline runs (guard against rapid state triggers)
  private pipelineRunning = false;

  constructor(private readonly opts: SessionOptions) {
    super();

    this.sessionId = uuidv4();
    this.ctx = {
      sessionId: this.sessionId,
      callUuid: opts.callUuid,
      tenantId: opts.tenantId,
      remoteAddress: opts.remoteAddress,
      connectedAt: new Date(),
    };

    this.socket = opts.socket;
    this.parser = new AudioSocketParser();
    this.log = sessionLogger(this.sessionId, opts.tenantId);
    this.vad = new VadProcessor(this.log);
    this.stt = new SttClient(this.log);
    this.llm = new LlmClient(this.log);
    this.metrics = createSessionMetrics(this.sessionId, opts.tenantId);

    this.systemPrompt = opts.systemPromptOverride ?? config.SYSTEM_PROMPT;

    // Initialize conversation with system prompt
    this.history.push({
      role: 'system',
      content: this.buildSystemPrompt(),
    });

    this.setupSocketHandlers();
  }

  // ─────────────────────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.log.info('Session starting', {
      callUuid: this.ctx.callUuid,
      tenantId: this.ctx.tenantId,
      remote: this.ctx.remoteAddress,
    });

    await this.vad.init();
    await this.transition(SessionState.LISTENING, 'session_started');

    // Play greeting immediately
    await this.playGreeting();
  }

  getState(): SessionState {
    return this.state;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getMetrics(): SessionMetrics {
    return this.metrics;
  }

  // ─────────────────────────────────────────────────────────────────────
  // Socket setup
  // ─────────────────────────────────────────────────────────────────────

  private setupSocketHandlers(): void {
    this.socket.on('data', (data: Buffer) => {
      void this.handleSocketData(data);
    });

    this.socket.on('end', () => {
      this.log.info('Socket end (hangup)');
      void this.terminate('socket_end');
    });

    this.socket.on('close', () => {
      void this.terminate('socket_close');
    });

    this.socket.on('error', (err: Error) => {
      this.log.error('Socket error', { error: err.message });
      void this.terminate('socket_error');
    });

    // Keep socket alive — Asterisk streams continuously
    this.socket.setKeepAlive(true, 5000);
    this.socket.setNoDelay(true);
  }

  // ─────────────────────────────────────────────────────────────────────
  // AudioSocket data handler
  // ─────────────────────────────────────────────────────────────────────

  private async handleSocketData(data: Buffer): Promise<void> {
    if (this.state === SessionState.TERMINATED) return;

    const frames = this.parser.feed(data);

    for (const frame of frames) {
      if (frame.type === 0x01) {
        // Hangup frame
        this.log.info('Received hangup frame from Asterisk');
        await this.terminate('asterisk_hangup');
        return;
      }

      if (frame.type === 0x10 && frame.payload.length > 0) {
        // Audio frame — process through VAD
        await this.processAudioFrame(frame.payload);
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // VAD + state-driven audio processing
  // ─────────────────────────────────────────────────────────────────────

  private async processAudioFrame(pcm8kFrame: Buffer): Promise<void> {
    try {
      if (this.state === SessionState.LISTENING) {
        await this.handleListeningFrame(pcm8kFrame);
      } else if (this.state === SessionState.SPEAKING) {
        await this.handleSpeakingFrame(pcm8kFrame);
      }
      // TRANSCRIBING / THINKING: discard incoming audio (no VAD needed)
    } catch (err) {
      this.log.error('Error processing audio frame', {
        error: err instanceof Error ? err.message : String(err),
        state: this.state,
      });
    }
  }

  private async handleListeningFrame(pcm8kFrame: Buffer): Promise<void> {
    const vadState = await this.vad.processStateful(
      pcm8kFrame,
      config.VAD_SPEECH_THRESHOLD
    );

    if (vadState.isSpeech) {
      // Accumulate speech audio
      this.audioBuffer = Buffer.concat([this.audioBuffer, pcm8kFrame]);

      if (!this.currentTurn) {
        this.currentTurn = {
          sessionId: this.sessionId,
          turnIndex: this.turnIndex,
          vadSpeechStartMs: Date.now(),
        };
        this.emit('event', { type: 'speech_detected' } as SessionEvent);
        this.log.debug('Speech detected');
      }
    } else {
      // Silence frame — still accumulate if we were just speaking (trailing silence)
      if (vadState.consecutiveSilenceFrames <= 5 && this.audioBuffer.length > 0) {
        this.audioBuffer = Buffer.concat([this.audioBuffer, pcm8kFrame]);
      }

      // Check if we've hit end-of-speech silence threshold
      if (
        this.audioBuffer.length > 0 &&
        vadState.consecutiveSilenceFrames >= config.VAD_SILENCE_FRAMES_FOR_END &&
        !this.pipelineRunning
      ) {
        this.vad.reset();
        await this.triggerPipeline();
      }
    }
  }

  private async handleSpeakingFrame(pcm8kFrame: Buffer): Promise<void> {
    // Run VAD with higher barge-in threshold
    const vadState = await this.vad.processStateful(
      pcm8kFrame,
      config.VAD_BARGE_IN_THRESHOLD
    );

    if (
      vadState.isSpeech &&
      vadState.consecutiveSpeechFrames >= config.VAD_BARGE_IN_CONSECUTIVE_FRAMES
    ) {
      this.log.info('Barge-in detected', {
        consecutiveFrames: vadState.consecutiveSpeechFrames,
        probability: vadState.probability,
      });

      this.emit('event', { type: 'barge_in', timestamp: Date.now() } as SessionEvent);

      // Interrupt the active pipeline
      if (this.currentPipeline) {
        await this.currentPipeline.bargeIn();
      }

      // Transition immediately to LISTENING and start buffering
      this.audioBuffer = Buffer.from(pcm8kFrame);
      this.vad.reset();
      await this.transition(SessionState.LISTENING, 'barge_in');
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // Pipeline execution
  // ─────────────────────────────────────────────────────────────────────

  private async triggerPipeline(): Promise<void> {
    if (this.pipelineRunning) return;
    if (this.state !== SessionState.LISTENING) return;

    const audioToProcess = Buffer.from(this.audioBuffer);
    this.audioBuffer = Buffer.alloc(0);

    if (audioToProcess.length < FRAME_BYTES * 2) {
      this.log.debug('Audio buffer too short — ignoring');
      return;
    }

    this.pipelineRunning = true;

    if (this.currentTurn) {
      this.currentTurn.vadSpeechEndMs = Date.now();
    }

    try {
      await this.transition(SessionState.TRANSCRIBING, 'speech_ended');

      const toolCtx: ToolExecutionContext = {
        sessionId: this.sessionId,
        tenantId: this.ctx.tenantId,
        channelId: this.opts.channelId ?? this.ctx.callUuid,
      };

      const pipeline = new ConversationPipeline(
        this.stt,
        this.llm,
        toolCtx,
        this.log
      );
      this.currentPipeline = pipeline;

      if (this.currentTurn) {
        this.currentTurn.sttStartMs = Date.now();
      }

      const result = await pipeline.run(audioToProcess, this.history, {
        onAudioChunk: (chunk: Buffer): boolean => {
          if (this.state === SessionState.TERMINATED) return false;
          this.writeAudio(chunk);
          return true;
        },
        onFirstAudio: () => {
          if (this.currentTurn) this.currentTurn.ttsFirstAudioMs = Date.now();
          void this.transition(SessionState.SPEAKING, 'tts_first_audio');
        },
        onInterrupted: () => {
          this.log.info('Pipeline reported barge-in completion');
        },
        onSentence: (sentence: string) => {
          this.log.debug('Speaking sentence', { chars: sentence.length });
        },
        onToolCall: (name: string) => {
          void this.transition(SessionState.THINKING, `tool_call:${name}`);
          this.emit('event', {
            type: 'tool_called',
            name,
            args: {},
          } as SessionEvent);
        },
        onToolResult: (name: string, durationMs: number, success: boolean) => {
          this.emit('event', {
            type: 'tool_result',
            name,
            durationMs,
            success,
          } as SessionEvent);
        },
      });

      // Record turn metrics
      if (this.currentTurn) {
        const t = this.currentTurn as TurnMetrics;
        t.sttEndMs = Date.now();
        t.llmStartMs = t.sttEndMs;
        t.llmFirstTokenMs = t.llmStartMs;
        t.llmEndMs = t.llmStartMs + result.llmDurationMs;
        t.ttsStartMs = t.llmEndMs;
        t.ttsEndMs = t.ttsStartMs + result.ttsDurationMs;
        t.toolIterations = result.toolIterations;
        t.toolTotalMs = result.totalToolMs;
        t.bargedIn = result.interrupted;
        this.metrics.turns.push(t);
        this.metrics.totalTurns++;
      }

      this.log.info('Turn complete', {
        turn: this.turnIndex,
        transcript: result.transcript.slice(0, 60),
        interrupted: result.interrupted,
        toolIterations: result.toolIterations,
        sttMs: result.sttDurationMs,
        llmMs: result.llmDurationMs,
        ttsMs: result.ttsDurationMs,
      });

      this.emit('event', {
        type: 'turn_complete',
        turnIndex: this.turnIndex,
      } as SessionEvent);

      this.turnIndex++;
      this.currentTurn = null;
      this.currentPipeline = null;

      // Return to LISTENING if not terminated
      if ((this.state as SessionState) !== SessionState.TERMINATED) {
        await this.transition(SessionState.LISTENING, 'turn_complete');
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.log.error('Pipeline error', { error: error.message });
      this.emit('event', { type: 'error', error } as SessionEvent);

      if ((this.state as SessionState) !== SessionState.TERMINATED) {
        await this.transition(SessionState.LISTENING, 'pipeline_error');
        await this.speakErrorFallback();
      }
    } finally {
      this.pipelineRunning = false;
      this.currentPipeline = null;
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // Audio output helpers
  // ─────────────────────────────────────────────────────────────────────

  /**
   * Write a PCM audio chunk to Asterisk via AudioSocket.
   * Pads to FRAME_BYTES if needed, handles backpressure.
   */
  private writeAudio(pcm8kChunk: Buffer): void {
    if (this.socket.destroyed || !this.socket.writable) return;

    // Pad if chunk is smaller than a full frame (shouldn't happen but defensive)
    const payload =
      pcm8kChunk.length === FRAME_BYTES
        ? pcm8kChunk
        : pcm8kChunk.length > FRAME_BYTES
        ? pcm8kChunk.slice(0, FRAME_BYTES)
        : Buffer.concat([pcm8kChunk, Buffer.alloc(FRAME_BYTES - pcm8kChunk.length)]);

    const frame = buildAudioFrame(payload);
    this.socket.write(frame);
  }

  /** Play a synthesized greeting when the call first connects. */
  private async playGreeting(): Promise<void> {
    const greeting = this.buildGreeting();
    this.log.info('Playing greeting');

    const ttsClient = new TtsClient(this.log);
    await this.transition(SessionState.SPEAKING, 'greeting');

    for await (const chunk of ttsClient.stream({ text: greeting })) {
      if (this.state === SessionState.TERMINATED) break;
      this.writeAudio(chunk);
    }

    if (this.state !== SessionState.TERMINATED) {
      await this.transition(SessionState.LISTENING, 'greeting_done');
    }
  }

  /** Speak a short error message when the pipeline fails. */
  private async speakErrorFallback(): Promise<void> {
    const text = "I'm sorry, I had trouble processing that. Could you please repeat?";
    const ttsClient = new TtsClient(this.log);

    for await (const chunk of ttsClient.stream({ text })) {
      if (this.state === SessionState.TERMINATED) break;
      this.writeAudio(chunk);
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // State machine helpers
  // ─────────────────────────────────────────────────────────────────────

  private async transition(to: SessionState, reason: string): Promise<void> {
    const from = this.state;
    if (from === to) return;
    if (from === SessionState.TERMINATED) return;

    this.state = to;
    const transition: StateTransition = {
      from,
      to,
      reason,
      timestampMs: Date.now(),
    };
    this.transitions.push(transition);

    this.log.debug('State transition', { from, to, reason });
    this.emit('event', {
      type: 'state_changed',
      from,
      to,
      reason,
    } as SessionEvent);
  }

  async terminate(reason: string): Promise<void> {
    if (this.state === SessionState.TERMINATED) return;

    this.log.info('Terminating session', { reason });

    // Interrupt any active pipeline
    if (this.currentPipeline) {
      await this.currentPipeline.bargeIn();
    }

    await this.transition(SessionState.TERMINATED, reason);

    // Cleanup
    await this.vad.destroy();
    finalizeSessionMetrics(this.sessionId);

    if (!this.socket.destroyed) {
      this.socket.destroy();
    }

    this.emit('event', { type: 'hangup', reason } as SessionEvent);
    this.emit('terminated', this.sessionId);
  }

  // ─────────────────────────────────────────────────────────────────────
  // Content helpers
  // ─────────────────────────────────────────────────────────────────────

  private buildSystemPrompt(): string {
    const now = new Date().toLocaleString('en-US', { timeZone: 'America/Jamaica' });
    return (
      `${this.systemPrompt}\n\n` +
      `Current date/time: ${now}.\n` +
      `Tenant ID: ${this.ctx.tenantId}.\n` +
      `When using the search_business_info tool, always pass tenant_id: "${this.ctx.tenantId}".`
    );
  }

  private buildGreeting(): string {
    const hour = new Date().toLocaleString('en-US', {
      timeZone: 'America/Jamaica',
      hour: 'numeric',
      hour12: false,
    });
    const h = parseInt(hour, 10);
    const timeOfDay = h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
    return `Good ${timeOfDay}! Thank you for calling. How can I help you today?`;
  }
}
