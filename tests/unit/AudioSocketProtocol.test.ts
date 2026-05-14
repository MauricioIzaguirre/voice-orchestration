import {
  AudioSocketParser,
  buildHeader,
  buildAudioFrame,
  buildSilenceFrame,
  buildHangupFrame,
  MSG_UUID,
  MSG_AUDIO,
  MSG_HANGUP,
  FRAME_BYTES,
} from '../../src/audio/AudioSocketProtocol';

describe('AudioSocketProtocol', () => {
  describe('buildHeader', () => {
    it('encodes type and payload length correctly', () => {
      const buf = buildHeader(0x10, 320);
      expect(buf[0]).toBe(0x10);
      expect(buf.readUInt16BE(1)).toBe(320);
    });
  });

  describe('buildAudioFrame', () => {
    it('prepends 3-byte header to payload', () => {
      const payload = Buffer.alloc(FRAME_BYTES, 0x42);
      const frame = buildAudioFrame(payload);
      expect(frame.length).toBe(FRAME_BYTES + 3);
      expect(frame[0]).toBe(MSG_AUDIO);
      expect(frame.readUInt16BE(1)).toBe(FRAME_BYTES);
      expect(frame[3]).toBe(0x42);
    });
  });

  describe('buildSilenceFrame', () => {
    it('builds a zero-filled audio frame', () => {
      const frame = buildSilenceFrame();
      expect(frame.length).toBe(FRAME_BYTES + 3);
      expect(frame.slice(3).every(b => b === 0)).toBe(true);
    });
  });

  describe('buildHangupFrame', () => {
    it('is a 3-byte frame with zero payload length', () => {
      const frame = buildHangupFrame();
      expect(frame.length).toBe(3);
      expect(frame[0]).toBe(MSG_HANGUP);
      expect(frame.readUInt16BE(1)).toBe(0);
    });
  });

  describe('AudioSocketParser', () => {
    it('parses a complete UUID frame', () => {
      const uuid = Buffer.from('1776111294.2\0\0\0\0', 'utf8'); // 16 bytes
      const header = buildHeader(MSG_UUID, uuid.length);
      const raw = Buffer.concat([header, uuid]);

      const parser = new AudioSocketParser();
      const frames = parser.feed(raw);

      expect(frames).toHaveLength(1);
      expect(frames[0].type).toBe(MSG_UUID);
      expect(frames[0].payload.length).toBe(uuid.length);
    });

    it('parses a complete audio frame', () => {
      const payload = Buffer.alloc(FRAME_BYTES, 0xAB);
      const frame = buildAudioFrame(payload);

      const parser = new AudioSocketParser();
      const frames = parser.feed(frame);

      expect(frames).toHaveLength(1);
      expect(frames[0].type).toBe(MSG_AUDIO);
      expect(frames[0].payload.length).toBe(FRAME_BYTES);
    });

    it('handles TCP fragmentation — partial header', () => {
      const payload = Buffer.alloc(FRAME_BYTES, 0x01);
      const frame = buildAudioFrame(payload);

      const parser = new AudioSocketParser();

      // Feed only 2 bytes (less than the 3-byte header)
      let frames = parser.feed(frame.slice(0, 2));
      expect(frames).toHaveLength(0);

      // Feed the rest
      frames = parser.feed(frame.slice(2));
      expect(frames).toHaveLength(1);
      expect(frames[0].type).toBe(MSG_AUDIO);
    });

    it('handles TCP fragmentation — header complete but payload split', () => {
      const payload = Buffer.alloc(FRAME_BYTES, 0x02);
      const frame = buildAudioFrame(payload);

      const parser = new AudioSocketParser();
      let frames = parser.feed(frame.slice(0, 10)); // header + 7 bytes of payload
      expect(frames).toHaveLength(0);

      frames = parser.feed(frame.slice(10));
      expect(frames).toHaveLength(1);
    });

    it('handles TCP coalescing — two frames in one read', () => {
      const f1 = buildAudioFrame(Buffer.alloc(FRAME_BYTES, 0xAA));
      const f2 = buildAudioFrame(Buffer.alloc(FRAME_BYTES, 0xBB));
      const combined = Buffer.concat([f1, f2]);

      const parser = new AudioSocketParser();
      const frames = parser.feed(combined);

      expect(frames).toHaveLength(2);
      expect(frames[0].payload[0]).toBe(0xAA);
      expect(frames[1].payload[0]).toBe(0xBB);
    });

    it('parses UUID string from payload bytes', () => {
      const uuidStr = '1776111294.3';
      const padded = Buffer.alloc(16, 0);
      padded.write(uuidStr, 0, 'utf8');

      const parsed = AudioSocketParser.parseUuid(padded);
      expect(parsed).toBe(uuidStr);
    });

    it('resets internal buffer on reset()', () => {
      const partial = buildAudioFrame(Buffer.alloc(FRAME_BYTES)).slice(0, 5);
      const parser = new AudioSocketParser();
      parser.feed(partial);
      parser.reset();

      const full = buildAudioFrame(Buffer.alloc(FRAME_BYTES, 0x11));
      const frames = parser.feed(full);
      expect(frames).toHaveLength(1);
    });
  });
});
