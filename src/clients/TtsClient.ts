'use strict';

import WebSocket from 'ws';
import { config } from '../config';
import { ILogger } from '../utils/Logger';

export interface TtsStreamOptions {
  text: string;
  voice?: string;
  audioFormat?: 'pcm8' | 'ulaw' | 'pcm16' | 'wav';
  ddpmSteps?: number;
}

export interface TtsChunk {
  audio: Buffer;
}

export type TtsStatusMessage =
  | { type: 'first_chunk'; latency_ms: number; session_id: string }
  | { type: 'done'; total_ms: number; bytes: number; duration_s: number; interrupted: boolean; session_id: string }
  | { type: 'error'; message: string };

/**
 * VibeVoice TTS WebSocket client.
 *
 * Protocol:
 *   1. Connect to ws://localhost:8000/stream/tts
 *   2. Send JSON text frame with synthesis request
 *   3. Receive binary audio chunks (PCM8 or μ-law at 8kHz)
 *   4. Receive JSON status frames (first_chunk, done)
 *   5. To interrupt: send any text frame → TTS stops within ~85ms
 *   6. Connection closes after done message
 *
 * Audio format choice:
 *   'pcm8' → raw PCM16 at 8kHz (no μ-law encode/decode needed)
 *   This avoids the codec round-trip and is the preferred format for AudioSocket.
 */
export class TtsClient {
  /** Active WebSocket during synthesis; null when idle */
  private activeWs: WebSocket | null = null;
  private interruptSent = false;

  constructor(private readonly log: ILogger) {}

  /**
   * Stream TTS audio for a single text segment.
   *
   * Yields PCM audio Buffer chunks as they arrive from VibeVoice.
   * The caller writes these chunks directly to the Asterisk AudioSocket.
   *
   * Interruption: call interrupt() from any concurrent path.
   * The generator will finish yielding after the next chunk boundary.
   */
  async *stream(
    options: TtsStreamOptions,
    interruptSignal?: AbortSignal
  ): AsyncGenerator<Buffer> {
    const {
      text,
      voice = config.TTS_VOICE,
      audioFormat = config.TTS_AUDIO_FORMAT as TtsStreamOptions['audioFormat'],
      ddpmSteps = config.TTS_DDPM_STEPS,
    } = options;

    if (!text.trim()) return;

    this.interruptSent = false;

    // Audio chunk queue — generator yields from this
    const queue: Array<Buffer | null> = []; // null = stream end sentinel
    let resolve: (() => void) | null = null;

    const push = (item: Buffer | null) => {
      queue.push(item);
      resolve?.();
      resolve = null;
    };

    const wait = (): Promise<void> =>
      new Promise(r => {
        resolve = r;
      });

    const wsUrl = config.TTS_WS_URL;

    const ws = new WebSocket(wsUrl);
    this.activeWs = ws;

    ws.on('open', () => {
      const request = {
        text,
        speaker: voice,
        audio_format: audioFormat,
        ddpm_steps: ddpmSteps,
      };
      ws.send(JSON.stringify(request));
      this.log.debug('TTS request sent', { chars: text.length, voice, audioFormat });
    });

    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) {
        push(data as Buffer);
      } else {
        try {
          const msg: TtsStatusMessage = JSON.parse(data.toString());
          if (msg.type === 'first_chunk') {
            this.log.debug('TTS first chunk', { latency_ms: msg.latency_ms });
          } else if (msg.type === 'done') {
            this.log.info('TTS done', {
              total_ms: msg.total_ms,
              bytes: msg.bytes,
              interrupted: msg.interrupted,
            });
            push(null); // sentinel
          } else if (msg.type === 'error') {
            this.log.error('TTS error', { message: msg.message });
            push(null);
          }
        } catch {
          // Non-JSON text — ignore
        }
      }
    });

    ws.on('error', (err: Error) => {
      this.log.error('TTS WebSocket error', { error: err.message });
      push(null);
    });

    ws.on('close', () => {
      push(null); // Ensure generator always terminates
      this.activeWs = null;
    });

    // Watch for external interrupt signal
    const onAbort = () => void this.interrupt();
    interruptSignal?.addEventListener('abort', onAbort);

    try {
      // Yield audio chunks as they arrive
      while (true) {
        while (queue.length === 0) await wait();
        const item = queue.shift()!;
        if (item === null) break; // stream ended (done or error)
        yield item;
      }
    } finally {
      interruptSignal?.removeEventListener('abort', onAbort);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
      this.activeWs = null;
    }
  }

  /**
   * Send the interrupt signal to VibeVoice.
   * The TTS service stops synthesis within ~85ms (one chunk cycle).
   */
  async interrupt(): Promise<void> {
    if (!this.activeWs || this.interruptSent) return;
    if (this.activeWs.readyState !== WebSocket.OPEN) return;

    this.interruptSent = true;
    this.activeWs.send('interrupt');
    this.log.info('TTS interrupt sent');
  }

  /**
   * True if TTS is currently streaming audio.
   */
  isActive(): boolean {
    return (
      this.activeWs !== null &&
      (this.activeWs.readyState === WebSocket.OPEN ||
       this.activeWs.readyState === WebSocket.CONNECTING)
    );
  }

  async healthCheck(): Promise<boolean> {
    try {
      // VibeVoice exposes HTTP health at the base URL (port 8000)
      const httpUrl = config.TTS_WS_URL
        .replace('ws://', 'http://')
        .replace('wss://', 'https://')
        .replace('/stream/tts', '/health');
      const res = await fetch(httpUrl, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }
}
