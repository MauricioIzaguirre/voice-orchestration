import { ToolExecutor, ToolExecutionContext } from '../../src/tools/ToolExecutor';
import { logger } from '../../src/utils/Logger';
import { ToolCall } from '../../src/session/SessionState';

const testCtx: ToolExecutionContext = {
  sessionId: 'test-session-id',
  tenantId: 'test_tenant',
  channelId: 'test-channel',
};

function makeCall(name: string, args: Record<string, unknown> = {}): ToolCall {
  return {
    id: `call_${name}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

describe('ToolExecutor', () => {
  it('executes get_current_datetime and returns a string', async () => {
    const executor = new ToolExecutor(testCtx, logger);
    const results = await executor.executeAll([makeCall('get_current_datetime', { timezone: 'UTC' })]);
    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(typeof results[0].result).toBe('string');
    expect(results[0].result.length).toBeGreaterThan(5);
  });

  it('returns error result for unknown tool', async () => {
    const executor = new ToolExecutor(testCtx, logger);
    const results = await executor.executeAll([makeCall('does_not_exist')]);
    expect(results[0].success).toBe(false);
    expect(results[0].result).toContain('does_not_exist');
  });

  it('handles invalid JSON arguments gracefully', async () => {
    const executor = new ToolExecutor(testCtx, logger);
    const badCall: ToolCall = {
      id: 'bad',
      type: 'function',
      function: { name: 'get_current_datetime', arguments: 'not-json{{{' },
    };
    const results = await executor.executeAll([badCall]);
    expect(results[0].success).toBe(false);
    expect(results[0].error).toBe('invalid_args');
  });

  it('executes multiple tools sequentially', async () => {
    const executor = new ToolExecutor(testCtx, logger);
    const results = await executor.executeAll([
      makeCall('get_current_datetime'),
      makeCall('search_business_info', { query: 'hours', tenant_id: 'test_tenant' }),
    ]);
    expect(results).toHaveLength(2);
    expect(results[0].success).toBe(true);
    expect(results[1].success).toBe(true);
    expect(results[1].result).toContain('24/7'); // test_tenant mock data
  });

  it('sets tool_call_id on results', async () => {
    const executor = new ToolExecutor(testCtx, logger);
    const call = makeCall('get_current_datetime');
    const results = await executor.executeAll([call]);
    expect(results[0].tool_call_id).toBe(call.id);
  });

  it('records duration in milliseconds', async () => {
    const executor = new ToolExecutor(testCtx, logger);
    const results = await executor.executeAll([makeCall('get_current_datetime')]);
    expect(results[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  describe('search_business_info', () => {
    it('returns hours for hours query', async () => {
      const executor = new ToolExecutor(testCtx, logger);
      const results = await executor.executeAll([
        makeCall('search_business_info', { query: 'what are your hours', tenant_id: 'negocio_a' }),
      ]);
      expect(results[0].result).toContain('Monday');
    });

    it('returns address for location query', async () => {
      const executor = new ToolExecutor(testCtx, logger);
      const results = await executor.executeAll([
        makeCall('search_business_info', { query: 'where are you located', tenant_id: 'negocio_a' }),
      ]);
      expect(results[0].result).toContain('Kingston');
    });

    it('uses session tenantId when tenant_id arg is absent', async () => {
      const executor = new ToolExecutor(testCtx, logger); // tenantId = test_tenant
      const results = await executor.executeAll([
        makeCall('search_business_info', { query: 'hours' }),
      ]);
      expect(results[0].result).toContain('24/7'); // test_tenant data
    });
  });
});
