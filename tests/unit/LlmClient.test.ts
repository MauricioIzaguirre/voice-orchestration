import { extractCompleteSentences } from '../../src/clients/LlmClient';

describe('LlmClient', () => {
  describe('extractCompleteSentences', () => {
    it('returns empty when no sentence boundaries', () => {
      const { complete, remainder } = extractCompleteSentences('Hello there');
      expect(complete).toHaveLength(0);
      expect(remainder).toBe('Hello there');
    });

    it('extracts one complete sentence', () => {
      const { complete, remainder } = extractCompleteSentences('Hello there. How are you');
      expect(complete).toEqual(['Hello there.']);
      expect(remainder).toBe('How are you');
    });

    it('extracts multiple sentences', () => {
      const { complete, remainder } = extractCompleteSentences(
        'First sentence. Second one! Third? Still going'
      );
      expect(complete).toHaveLength(3);
      expect(complete[0]).toBe('First sentence.');
      expect(complete[1]).toBe('Second one!');
      expect(complete[2]).toBe('Third?');
      expect(remainder).toBe('Still going');
    });

    it('handles trailing punctuation with no remainder', () => {
      const { complete, remainder } = extractCompleteSentences('Done.');
      // No space after period → falls into remainder
      expect(remainder).toBe('Done.');
    });

    it('handles ellipsis', () => {
      const { complete, remainder } = extractCompleteSentences(
        'Hmm… let me check. Still here'
      );
      expect(complete.length).toBeGreaterThanOrEqual(1);
    });

    it('handles empty string', () => {
      const { complete, remainder } = extractCompleteSentences('');
      expect(complete).toHaveLength(0);
      expect(remainder).toBe('');
    });

    it('trims whitespace from sentences', () => {
      const { complete } = extractCompleteSentences('  Hello world.  Next one. ');
      expect(complete[0]).toBe('Hello world.');
    });
  });
});
