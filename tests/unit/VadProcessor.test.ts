import { VadProcessor } from '../../src/audio/VadProcessor';
import { logger } from '../../src/utils/Logger';
import { setMockProbability } from '../__mocks__/avr-vad';
import { int16ArrayToBuffer } from '../../src/audio/Resampler';

function makePcm8Frame(): Buffer {
  return int16ArrayToBuffer(new Int16Array(160)); // 320 bytes, silence
}

describe('VadProcessor', () => {
  let vad: VadProcessor;

  beforeEach(async () => {
    setMockProbability(0.1); // default: silence
    vad = new VadProcessor(logger, 0.5);
    await vad.init();
  });

  afterEach(async () => {
    await vad.destroy();
  });

  it('returns low probability for silence frames', async () => {
    setMockProbability(0.1);
    const frame = makePcm8Frame();
    const prob = await vad.processFrame(frame);
    expect(prob).toBe(0.1);
  });

  it('returns high probability for speech frames', async () => {
    setMockProbability(0.9);
    const frame = makePcm8Frame();
    const prob = await vad.processFrame(frame);
    expect(prob).toBe(0.9);
  });

  describe('processStateful', () => {
    it('increments consecutiveSpeechFrames on speech', async () => {
      setMockProbability(0.8);
      const frame = makePcm8Frame();
      const state1 = await vad.processStateful(frame);
      const state2 = await vad.processStateful(frame);
      expect(state1.consecutiveSpeechFrames).toBe(1);
      expect(state2.consecutiveSpeechFrames).toBe(2);
    });

    it('increments consecutiveSilenceFrames on silence', async () => {
      setMockProbability(0.1);
      const frame = makePcm8Frame();
      const s1 = await vad.processStateful(frame);
      const s2 = await vad.processStateful(frame);
      expect(s1.consecutiveSilenceFrames).toBe(1);
      expect(s2.consecutiveSilenceFrames).toBe(2);
    });

    it('resets speech counter when silence detected', async () => {
      const frame = makePcm8Frame();
      setMockProbability(0.9);
      await vad.processStateful(frame);
      await vad.processStateful(frame);

      setMockProbability(0.1);
      const silenceState = await vad.processStateful(frame);
      expect(silenceState.consecutiveSpeechFrames).toBe(0);
    });

    it('respects custom threshold override', async () => {
      setMockProbability(0.55); // between 0.5 (default) and 0.7 (custom)
      const frame = makePcm8Frame();

      const defaultState = await vad.processStateful(frame); // uses 0.5 → speech
      expect(defaultState.isSpeech).toBe(true);

      vad.reset();
      const customState = await vad.processStateful(frame, 0.7); // uses 0.7 → silence
      expect(customState.isSpeech).toBe(false);
    });
  });

  describe('isSpeechConfirmed / isSilenceConfirmed', () => {
    it('returns true after N consecutive speech frames', async () => {
      setMockProbability(0.9);
      const frame = makePcm8Frame();
      for (let i = 0; i < 3; i++) await vad.processStateful(frame);
      expect(vad.isSpeechConfirmed(3)).toBe(true);
      expect(vad.isSpeechConfirmed(4)).toBe(false);
    });

    it('returns true after N consecutive silence frames', async () => {
      setMockProbability(0.1);
      const frame = makePcm8Frame();
      for (let i = 0; i < 5; i++) await vad.processStateful(frame);
      expect(vad.isSilenceConfirmed(5)).toBe(true);
    });
  });

  describe('reset', () => {
    it('resets all counters to zero', async () => {
      setMockProbability(0.9);
      const frame = makePcm8Frame();
      for (let i = 0; i < 5; i++) await vad.processStateful(frame);

      vad.reset();
      expect(vad.isSpeechConfirmed(1)).toBe(false);
      expect(vad.isSilenceConfirmed(1)).toBe(false);
    });
  });

  it('throws if processFrame called before init', async () => {
    const uninitialized = new VadProcessor(logger);
    const frame = makePcm8Frame();
    await expect(uninitialized.processFrame(frame)).rejects.toThrow('not initialized');
  });
});
