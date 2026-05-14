'use strict';

import { preparePcmForVad } from './Resampler';
import { config } from '../config';
import { ILogger } from '../utils/Logger';

// avr-vad exports a VoiceActivityDetector class compatible with Silero v5
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { VoiceActivityDetector } = require('avr-vad');

export interface VadState {
  isSpeech: boolean;
  probability: number;
  consecutiveSpeechFrames: number;
  consecutiveSilenceFrames: number;
}

export class VadProcessor {
  private vad: InstanceType<typeof VoiceActivityDetector> | null = null;
  private initialized = false;

  // Frame counters — caller resets as needed via reset()
  private consecutiveSpeechFrames = 0;
  private consecutiveSilenceFrames = 0;
  private lastIsSpeech = false;

  private readonly speechThreshold: number;
  private readonly log: ILogger;

  constructor(log: ILogger, speechThreshold?: number) {
    this.log = log.child({ module: 'VadProcessor' });
    this.speechThreshold = speechThreshold ?? config.VAD_SPEECH_THRESHOLD;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.vad = new VoiceActivityDetector({ sampleRate: 16000 });
    await this.vad.init();
    this.initialized = true;
    this.log.debug('VAD initialized (Silero v5 @ 16kHz)');
  }

  /**
   * Process one 8kHz PCM16 frame (320 bytes = 20ms).
   * Returns the raw speech probability from Silero.
   *
   * Caller is responsible for thresholding and state tracking
   * (different thresholds for LISTENING vs SPEAKING/barge-in).
   */
  async processFrame(pcm8kFrame: Buffer): Promise<number> {
    if (!this.vad || !this.initialized) {
      throw new Error('VadProcessor not initialized — call init() first');
    }

    // Upsample 8kHz→16kHz, convert to Float32 (Silero requirement)
    const float32at16k = preparePcmForVad(pcm8kFrame);
    const probability: number = await this.vad.process(float32at16k);
    return probability;
  }

  /**
   * Stateful processing with consecutive-frame counters.
   * Returns the current VAD state after processing this frame.
   *
   * @param pcm8kFrame  - 320-byte PCM16 8kHz audio frame
   * @param threshold   - override default speechThreshold if provided
   */
  async processStateful(pcm8kFrame: Buffer, threshold?: number): Promise<VadState> {
    const prob = await this.processFrame(pcm8kFrame);
    const thr = threshold ?? this.speechThreshold;
    const isSpeech = prob >= thr;

    if (isSpeech) {
      this.consecutiveSpeechFrames++;
      this.consecutiveSilenceFrames = 0;
    } else {
      this.consecutiveSilenceFrames++;
      this.consecutiveSpeechFrames = 0;
    }

    this.lastIsSpeech = isSpeech;

    return {
      isSpeech,
      probability: prob,
      consecutiveSpeechFrames: this.consecutiveSpeechFrames,
      consecutiveSilenceFrames: this.consecutiveSilenceFrames,
    };
  }

  /**
   * Check if enough consecutive speech frames have been seen to confirm speech.
   */
  isSpeechConfirmed(requiredFrames: number): boolean {
    return this.consecutiveSpeechFrames >= requiredFrames;
  }

  /**
   * Check if enough consecutive silence frames have been seen to confirm end of speech.
   */
  isSilenceConfirmed(requiredFrames: number): boolean {
    return this.consecutiveSilenceFrames >= requiredFrames;
  }

  /**
   * Reset frame counters (call when transitioning states).
   */
  reset(): void {
    this.consecutiveSpeechFrames = 0;
    this.consecutiveSilenceFrames = 0;
    this.lastIsSpeech = false;
  }

  async destroy(): Promise<void> {
    if (this.vad && typeof this.vad.destroy === 'function') {
      await this.vad.destroy();
    }
    this.vad = null;
    this.initialized = false;
  }
}
