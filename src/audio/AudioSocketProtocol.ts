'use strict';

/**
 * Asterisk AudioSocket Protocol
 *
 * Wire format: 3-byte header + payload
 *   Byte 0:   Message type
 *   Bytes 1-2: Payload length (big-endian uint16)
 *   Bytes 3+:  Payload
 *
 * Message types:
 *   0x00 — UUID (sent once at connection start, 16-byte UUID payload)
 *   0x10 — Audio data (PCM16 8kHz mono, 20ms = 320 bytes per frame)
 *   0x01 — Hangup notification (empty payload)
 *
 * Connection sequence:
 *   1. Asterisk opens TCP connection to orchestration service
 *   2. Sends UUID message (identifies the call)
 *   3. Begins streaming 320-byte audio frames at 50fps
 *   4. Orchestration writes synthesized PCM back
 *   5. Either side closes to end the call
 */

export const MSG_UUID   = 0x00;
export const MSG_AUDIO  = 0x10;
export const MSG_HANGUP = 0x01;
export const MSG_SILENCE = 0x02; // Comfort noise / silence frame

/** Standard AudioSocket frame at 8kHz, 16-bit, 20ms */
export const FRAME_BYTES = 320; // 8000 * 0.020 * 2
export const HEADER_BYTES = 3;
export const UUID_BYTES = 16;
export const UUID_FRAME_TOTAL = HEADER_BYTES + UUID_BYTES; // 19 bytes

/**
 * Build a 3-byte header buffer.
 */
export function buildHeader(type: number, payloadLength: number): Buffer {
  const buf = Buffer.allocUnsafe(HEADER_BYTES);
  buf[0] = type;
  buf.writeUInt16BE(payloadLength, 1);
  return buf;
}

/**
 * Build a complete audio frame (header + PCM16 payload).
 * payload should be FRAME_BYTES (320) of PCM16 8kHz.
 */
export function buildAudioFrame(pcm16Frame: Buffer): Buffer {
  const header = buildHeader(MSG_AUDIO, pcm16Frame.length);
  return Buffer.concat([header, pcm16Frame]);
}

/**
 * Build a hangup notification frame.
 */
export function buildHangupFrame(): Buffer {
  return buildHeader(MSG_HANGUP, 0);
}

/**
 * Build a silence frame (320 bytes of zeros).
 */
export function buildSilenceFrame(): Buffer {
  const payload = Buffer.alloc(FRAME_BYTES, 0);
  return buildAudioFrame(payload);
}

export interface ParsedFrame {
  type: number;
  payload: Buffer;
}

/**
 * Stateful frame parser that handles TCP fragmentation.
 * Asterisk writes frames back-to-back — TCP may fragment or coalesce them.
 */
export class AudioSocketParser {
  private buffer: Buffer = Buffer.alloc(0);

  /**
   * Feed incoming TCP data. Returns all complete frames found.
   */
  feed(data: Buffer): ParsedFrame[] {
    this.buffer = Buffer.concat([this.buffer, data]);
    const frames: ParsedFrame[] = [];

    while (this.buffer.length >= HEADER_BYTES) {
      const type = this.buffer[0];
      const payloadLength = this.buffer.readUInt16BE(1);
      const totalLength = HEADER_BYTES + payloadLength;

      if (this.buffer.length < totalLength) break; // Wait for more data

      const payload = this.buffer.slice(HEADER_BYTES, totalLength);
      frames.push({ type, payload: Buffer.from(payload) });
      this.buffer = this.buffer.slice(totalLength);
    }

    return frames;
  }

  /**
   * Parse a UUID from a UUID frame payload (16 bytes → hex string).
   * Asterisk sends the UNIQUEID as raw bytes.
   */
  static parseUuid(payload: Buffer): string {
    // Asterisk UNIQUEID can be up to 150 chars, but AudioSocket sends
    // a zero-padded or raw string representation — trim null bytes.
    return payload.toString('utf8').replace(/\0/g, '').trim();
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
