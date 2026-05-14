'use strict';

/**
 * Audio resampling utilities.
 *
 * IMPORTANT: avr-vad's Resampler only downsamples. For upsampling (8kHz→16kHz)
 * we MUST use manual linear interpolation — passing an upsample ratio to the
 * Resampler returns zero frames silently, breaking the entire VAD→STT pipeline.
 *
 * STT (faster-whisper) and VAD (Silero) both require 16kHz input.
 */

/**
 * Upsample PCM16 from 8kHz → 16kHz using linear interpolation.
 * Input:  Int16Array at 8kHz
 * Output: Int16Array at 16kHz (double length)
 */
export function upsample8kTo16k(input: Int16Array): Int16Array {
  const output = new Int16Array(input.length * 2);
  for (let i = 0; i < input.length; i++) {
    output[i * 2] = input[i];
    // Interpolate between current and next sample
    const next = i + 1 < input.length ? input[i + 1] : input[i];
    output[i * 2 + 1] = Math.round((input[i] + next) / 2);
  }
  return output;
}

/**
 * Downsample PCM16 from 8kHz → 8kHz (no-op, kept for symmetry).
 * Use avr-vad Resampler for 16kHz→8kHz downsampling if needed.
 */
export function downsample16kTo8k(input: Int16Array): Int16Array {
  const output = new Int16Array(Math.floor(input.length / 2));
  for (let i = 0; i < output.length; i++) {
    output[i] = Math.round((input[i * 2] + input[i * 2 + 1]) / 2);
  }
  return output;
}

/**
 * Convert PCM16 Int16Array → Float32Array normalized to [-1, 1].
 * Required by Silero VAD (avr-vad).
 */
export function pcm16ToFloat32(input: Int16Array): Float32Array {
  const output = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    output[i] = input[i] / 32768.0;
  }
  return output;
}

/**
 * Convert Float32Array [-1, 1] → PCM16 Int16Array.
 */
export function float32ToPcm16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const clamped = Math.max(-1, Math.min(1, input[i]));
    output[i] = Math.round(clamped * 32767);
  }
  return output;
}

/**
 * Convert a raw Buffer of PCM16 LE bytes → Int16Array.
 */
export function bufferToInt16Array(buf: Buffer): Int16Array {
  const arr = new Int16Array(buf.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = buf.readInt16LE(i * 2);
  }
  return arr;
}

/**
 * Convert Int16Array → Buffer (PCM16 LE bytes).
 */
export function int16ArrayToBuffer(arr: Int16Array): Buffer {
  const buf = Buffer.allocUnsafe(arr.length * 2);
  for (let i = 0; i < arr.length; i++) {
    buf.writeInt16LE(arr[i], i * 2);
  }
  return buf;
}

/**
 * Full pipeline: raw PCM16 8kHz Buffer → Float32Array at 16kHz.
 * This is the exact input Silero VAD needs.
 */
export function preparePcmForVad(pcm8kBuffer: Buffer): Float32Array {
  const int16at8k  = bufferToInt16Array(pcm8kBuffer);
  const int16at16k = upsample8kTo16k(int16at8k);
  return pcm16ToFloat32(int16at16k);
}

/**
 * Full pipeline: raw PCM16 8kHz Buffer → 16kHz WAV Buffer for STT.
 * faster-whisper expects WAV format with 16kHz sample rate.
 */
export function buildWavBuffer(pcm16kBuffer: Buffer): Buffer {
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const dataSize = pcm16kBuffer.length;
  const headerSize = 44;
  const fileSize = headerSize + dataSize;

  const header = Buffer.allocUnsafe(headerSize);
  let offset = 0;

  // RIFF chunk
  header.write('RIFF', offset); offset += 4;
  header.writeUInt32LE(fileSize - 8, offset); offset += 4;
  header.write('WAVE', offset); offset += 4;

  // fmt sub-chunk
  header.write('fmt ', offset); offset += 4;
  header.writeUInt32LE(16, offset); offset += 4;       // PCM
  header.writeUInt16LE(1, offset); offset += 2;        // PCM format
  header.writeUInt16LE(numChannels, offset); offset += 2;
  header.writeUInt32LE(sampleRate, offset); offset += 4;
  header.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), offset); offset += 4;
  header.writeUInt16LE(numChannels * (bitsPerSample / 8), offset); offset += 2;
  header.writeUInt16LE(bitsPerSample, offset); offset += 2;

  // data sub-chunk
  header.write('data', offset); offset += 4;
  header.writeUInt32LE(dataSize, offset);

  return Buffer.concat([header, pcm16kBuffer]);
}

/**
 * Upsample a raw PCM16 8kHz Buffer and return a 16kHz Buffer + WAV.
 */
export function upsampleBufferToWav(pcm8kBuffer: Buffer): Buffer {
  const int16at8k  = bufferToInt16Array(pcm8kBuffer);
  const int16at16k = upsample8kTo16k(int16at8k);
  const buf16k     = int16ArrayToBuffer(int16at16k);
  return buildWavBuffer(buf16k);
}
