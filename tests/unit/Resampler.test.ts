import {
  upsample8kTo16k,
  downsample16kTo8k,
  pcm16ToFloat32,
  float32ToPcm16,
  bufferToInt16Array,
  int16ArrayToBuffer,
  preparePcmForVad,
  buildWavBuffer,
  upsampleBufferToWav,
} from '../../src/audio/Resampler';

describe('Resampler', () => {
  describe('upsample8kTo16k', () => {
    it('doubles the sample count', () => {
      const input = new Int16Array([100, 200, 300, 400]);
      const output = upsample8kTo16k(input);
      expect(output.length).toBe(8);
    });

    it('preserves original samples at even indices', () => {
      const input = new Int16Array([1000, 2000, 3000]);
      const output = upsample8kTo16k(input);
      expect(output[0]).toBe(1000);
      expect(output[2]).toBe(2000);
      expect(output[4]).toBe(3000);
    });

    it('interpolates between samples at odd indices', () => {
      const input = new Int16Array([0, 1000]);
      const output = upsample8kTo16k(input);
      // output[1] should be midpoint between 0 and 1000 = 500
      expect(output[1]).toBe(500);
    });

    it('last interpolated sample equals the last original (no lookahead)', () => {
      const input = new Int16Array([500, 1000, 1500]);
      const output = upsample8kTo16k(input);
      // Last pair: input[2]=1500, no next → interpolate with itself → 1500
      expect(output[5]).toBe(1500);
    });
  });

  describe('downsample16kTo8k', () => {
    it('halves the sample count', () => {
      const input = new Int16Array(16);
      expect(downsample16kTo8k(input).length).toBe(8);
    });

    it('averages consecutive pairs', () => {
      const input = new Int16Array([0, 1000, 2000, 3000]);
      const output = downsample16kTo8k(input);
      expect(output[0]).toBe(500);  // avg(0, 1000)
      expect(output[1]).toBe(2500); // avg(2000, 3000)
    });
  });

  describe('pcm16ToFloat32', () => {
    it('normalizes 32767 to ~1.0', () => {
      const input = new Int16Array([32767]);
      const output = pcm16ToFloat32(input);
      expect(output[0]).toBeCloseTo(1.0, 3);
    });

    it('normalizes -32768 to ~-1.0', () => {
      const input = new Int16Array([-32768]);
      const output = pcm16ToFloat32(input);
      expect(output[0]).toBeCloseTo(-1.0, 3);
    });

    it('normalizes 0 to 0.0', () => {
      const input = new Int16Array([0]);
      const output = pcm16ToFloat32(input);
      expect(output[0]).toBe(0);
    });
  });

  describe('float32ToPcm16 (inverse)', () => {
    it('converts 1.0 to 32767', () => {
      const input = new Float32Array([1.0]);
      expect(float32ToPcm16(input)[0]).toBe(32767);
    });

    it('clamps values above 1.0', () => {
      const input = new Float32Array([2.5]);
      expect(float32ToPcm16(input)[0]).toBe(32767);
    });

    it('round-trips through pcm16ToFloat32', () => {
      const original = new Int16Array([1000, -500, 20000]);
      const asFloat = pcm16ToFloat32(original);
      const back = float32ToPcm16(asFloat);
      // Allow ±1 rounding error
      for (let i = 0; i < original.length; i++) {
        expect(Math.abs(back[i] - original[i])).toBeLessThanOrEqual(1);
      }
    });
  });

  describe('bufferToInt16Array / int16ArrayToBuffer', () => {
    it('round-trips correctly', () => {
      const arr = new Int16Array([0, 100, -100, 32767, -32768]);
      const buf = int16ArrayToBuffer(arr);
      const back = bufferToInt16Array(buf);
      expect(Array.from(back)).toEqual(Array.from(arr));
    });
  });

  describe('preparePcmForVad', () => {
    it('produces Float32Array at double the input sample count', () => {
      // 320 bytes = 160 samples @ 8kHz → 320 samples @ 16kHz
      const buf = Buffer.alloc(320, 0);
      const result = preparePcmForVad(buf);
      expect(result).toBeInstanceOf(Float32Array);
      expect(result.length).toBe(320); // 160 * 2
    });

    it('all values are in [-1, 1]', () => {
      const arr = new Int16Array(160);
      arr.fill(16000);
      const buf = int16ArrayToBuffer(arr);
      const result = preparePcmForVad(buf);
      for (const v of result) {
        expect(v).toBeGreaterThanOrEqual(-1);
        expect(v).toBeLessThanOrEqual(1);
      }
    });
  });

  describe('buildWavBuffer', () => {
    it('starts with RIFF header', () => {
      const pcm = Buffer.alloc(3200);
      const wav = buildWavBuffer(pcm);
      expect(wav.slice(0, 4).toString('ascii')).toBe('RIFF');
      expect(wav.slice(8, 12).toString('ascii')).toBe('WAVE');
    });

    it('has correct data chunk size', () => {
      const pcm = Buffer.alloc(3200);
      const wav = buildWavBuffer(pcm);
      // data chunk size is at offset 40
      expect(wav.readUInt32LE(40)).toBe(3200);
    });

    it('total length = 44 + pcm length', () => {
      const pcm = Buffer.alloc(6400);
      const wav = buildWavBuffer(pcm);
      expect(wav.length).toBe(44 + 6400);
    });
  });

  describe('upsampleBufferToWav', () => {
    it('returns a valid WAV for a 320-byte PCM8 input', () => {
      const pcm8k = Buffer.alloc(320, 0x10);
      const wav = upsampleBufferToWav(pcm8k);
      expect(wav.slice(0, 4).toString('ascii')).toBe('RIFF');
      // 320 bytes @ 8kHz → 640 bytes @ 16kHz → WAV = 44 + 640
      expect(wav.length).toBe(44 + 640);
    });
  });
});
