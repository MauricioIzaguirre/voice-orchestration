'use strict';

import { config } from '../config';
import { withTimeout, withRetry, CircuitBreaker } from '../utils/RetryUtils';
import { upsampleBufferToWav } from '../audio/Resampler';
import { ILogger } from '../utils/Logger';

export interface SttResult {
  text: string;
  confidence: number;
  durationMs: number;
}

/**
 * STT client for the faster-whisper microservice.
 *
 * Endpoint: POST {STT_URL}/transcribe
 * Content-Type: audio/wav
 * Body: WAV file at 16kHz PCM16
 *
 * Response: { text: string, confidence: number }
 *
 * The orchestration layer receives PCM16 at 8kHz from AudioSocket.
 * This client handles upsampling to 16kHz and WAV wrapping before sending.
 */
export class SttClient {
  private readonly breaker: CircuitBreaker;

  constructor(private readonly log: ILogger) {
    this.breaker = new CircuitBreaker(5, 30000, 'STT');
  }

  /**
   * Transcribe accumulated caller audio.
   *
   * @param pcm8kBuffer - raw PCM16 at 8kHz (accumulated during speech)
   * @returns transcript text and confidence score
   */
  async transcribe(pcm8kBuffer: Buffer): Promise<SttResult> {
    const startMs = Date.now();

    if (pcm8kBuffer.length < 320) {
      return { text: '', confidence: 0, durationMs: 0 };
    }

    // Upsample 8kHz → 16kHz and wrap in WAV container
    const wavBuffer = upsampleBufferToWav(pcm8kBuffer);

    const result = await this.breaker.call(() =>
      withRetry(
        async (attempt) => {
          this.log.debug('STT transcribe attempt', { attempt, bytes: wavBuffer.length });

          return withTimeout(
            async () => {
              const res = await fetch(`${config.STT_URL}${config.STT_TRANSCRIBE_PATH}`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'audio/wav',
                  'X-Language': config.STT_LANGUAGE,
                },
                body: wavBuffer,
              });

              if (!res.ok) {
                const body = await res.text();
                throw new Error(`STT HTTP ${res.status}: ${body}`);
              }

              const json = await res.json() as { text?: string; confidence?: number };
              return {
                text: (json.text ?? '').trim(),
                confidence: json.confidence ?? 1.0,
                durationMs: Date.now() - startMs,
              };
            },
            config.LLM_REQUEST_TIMEOUT_MS,
            'STT transcribe'
          );
        },
        { maxAttempts: 2, baseDelayMs: 500, maxDelayMs: 2000 },
        (err, attempt, delay) =>
          this.log.warn('STT retry', { attempt, delay, error: err.message })
      )
    );

    this.log.info('STT result', {
      chars: result.text.length,
      confidence: result.confidence,
      durationMs: result.durationMs,
    });

    return result;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await fetch(`${config.STT_URL}/health`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }
}
