'use strict';

import { preparePcmForVad } from './Resampler';
import { config } from '../config';
import { ILogger } from '../utils/Logger';

/**
 * avr-vad exports RealTimeVAD and NonRealTimeVAD classes.
 * RealTimeVAD.new() is the factory method to create instances.
 */
function _loadVADClass() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('avr-vad');

  const cls = mod.RealTimeVAD ?? mod.default?.RealTimeVAD ?? mod.default;

  if (typeof cls !== 'function') {
    throw new Error(
      `avr-vad: could not resolve RealTimeVAD constructor. ` +
      `Module keys: ${Object.keys(mod).join(', ')}`
    );
  }

  return cls;
}

// Resolve once at module load time so the error surfaces immediately
// rather than on the first call attempt.
const RealTimeVAD = _loadVADClass();

export interface VadState {
  isSpeech: boolean;
  probability: number;
  consecutiveSpeechFrames: number;
  consecutiveSilenceFrames: number;
}

export class VadProcessor {
  private vad: InstanceType<typeof RealTimeVAD> | null = null;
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
    this.vad = await RealTimeVAD.new({ model: 'v5' });
    this.initialized = true;
    this.log.debug('VAD initialized (Silero v5 @ 16kHz)');
  }

  /**
   * Process one 8kHz PCM16 frame (320 bytes = 20ms).
   * Returns the raw speech probability from Silero.
   */
  async processFrame(pcm8kFrame: Buffer): Promise<number> {
    if (!this.vad || !this.initialized) {
      throw new Error('VadProcessor not initialized — call init() first');
    }

    const float32at16k = preparePcmForVad(pcm8kFrame);
    const probability: number = await this.vad.process(float32at16k);
    return probability;
  }

  /**
   * Stateful processing with consecutive-frame counters.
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

  isSpeechConfirmed(requiredFrames: number): boolean {
    return this.consecutiveSpeechFrames >= requiredFrames;
  }

  isSilenceConfirmed(requiredFrames: number): boolean {
    return this.consecutiveSilenceFrames >= requiredFrames;
  }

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