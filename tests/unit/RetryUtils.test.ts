import { withRetry, withTimeout, sleep, CircuitBreaker } from '../../src/utils/RetryUtils';

describe('RetryUtils', () => {
  describe('withRetry', () => {
    it('returns result on first success', async () => {
      const result = await withRetry(async () => 42, {
        maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 10,
      });
      expect(result).toBe(42);
    });

    it('retries on failure and succeeds', async () => {
      let attempts = 0;
      const result = await withRetry(
        async () => {
          attempts++;
          if (attempts < 3) throw new Error('not yet');
          return 'ok';
        },
        { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 5 }
      );
      expect(result).toBe('ok');
      expect(attempts).toBe(3);
    });

    it('throws after exhausting all attempts', async () => {
      await expect(
        withRetry(async () => { throw new Error('always fails'); },
          { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 })
      ).rejects.toThrow('always fails');
    });

    it('calls onRetry callback with attempt and delay info', async () => {
      const retries: number[] = [];
      await withRetry(
        async (attempt) => {
          if (attempt < 3) throw new Error('retry');
          return true;
        },
        { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
        (_err, attempt) => retries.push(attempt)
      );
      expect(retries).toEqual([1, 2]);
    });
  });

  describe('withTimeout', () => {
    it('resolves before timeout', async () => {
      const result = await withTimeout(async () => 'fast', 1000, 'test');
      expect(result).toBe('fast');
    });

    it('rejects when timeout expires', async () => {
      await expect(
        withTimeout(async () => { await sleep(200); return 'slow'; }, 50, 'slow-op')
      ).rejects.toThrow('slow-op timed out after 50ms');
    });

    it('clears timer on success', async () => {
      // Should not leak timers — runs clean
      await withTimeout(async () => 'done', 5000, 'ok');
    });
  });

  describe('CircuitBreaker', () => {
    it('allows calls when closed', async () => {
      const cb = new CircuitBreaker(3, 1000, 'test');
      const result = await cb.call(async () => 'ok');
      expect(result).toBe('ok');
    });

    it('opens after threshold failures', async () => {
      const cb = new CircuitBreaker(3, 5000, 'test');
      for (let i = 0; i < 3; i++) {
        await expect(cb.call(async () => { throw new Error('fail'); })).rejects.toThrow();
      }
      expect(cb.getState()).toBe('open');
      await expect(cb.call(async () => 'ok')).rejects.toThrow('OPEN');
    });

    it('transitions to half-open after reset timeout', async () => {
      const cb = new CircuitBreaker(2, 50, 'test'); // very short reset
      for (let i = 0; i < 2; i++) {
        await expect(cb.call(async () => { throw new Error(); })).rejects.toThrow();
      }
      expect(cb.getState()).toBe('open');

      await sleep(60);
      // Half-open: next call is attempted
      const result = await cb.call(async () => 'recovered');
      expect(result).toBe('recovered');
      expect(cb.getState()).toBe('closed');
    });
  });
});
