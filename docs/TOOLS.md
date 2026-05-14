# Tool Development Guide

## Adding a New Tool

### Step 1 — Define the schema in `src/tools/definitions.ts`

```typescript
{
  type: 'function',
  function: {
    name: 'my_new_tool',
    description: 'One clear sentence describing when the LLM should call this.',
    parameters: {
      type: 'object',
      properties: {
        param1: {
          type: 'string',
          description: 'What this parameter represents.',
        },
      },
      required: ['param1'],
    },
  },
},
```

### Step 2 — Implement in `src/tools/implementations/MyNewTool.ts`

```typescript
export interface MyNewToolArgs {
  param1: string;
}

export async function myNewTool(args: MyNewToolArgs): Promise<string> {
  // Always return a human-readable string.
  // The LLM reads this and incorporates it into its response.
  return `Result for ${args.param1}.`;
}
```

### Step 3 — Register in `src/tools/ToolExecutor.ts`

Add to the imports:
```typescript
import { myNewTool } from './implementations/MyNewTool';
```

Add to the `dispatch()` switch:
```typescript
case 'my_new_tool':
  return myNewTool(args as unknown as MyNewToolArgs);
```

### Step 4 — Write tests in `tests/unit/ToolExecutor.test.ts`

```typescript
it('executes my_new_tool', async () => {
  const executor = new ToolExecutor(testCtx, logger);
  const results = await executor.executeAll([
    makeCall('my_new_tool', { param1: 'test' }),
  ]);
  expect(results[0].success).toBe(true);
  expect(results[0].result).toContain('test');
});
```

## Security Checklist for New Tools

- [ ] Validate all user-controlled input (regex, length limits, type checks)
- [ ] Use `withTimeout()` — never let a tool block indefinitely
- [ ] Return human-readable error strings (not exceptions to the LLM)
- [ ] Do not log argument values that contain PII (names, phone numbers, etc.)
- [ ] For HTTP calls: use `AbortSignal.timeout()` or `withTimeout()` wrapper
- [ ] For file/path operations: validate path before any I/O
- [ ] For external services: add to circuit breaker if needed

## Tool Timeout Configuration

All tools run inside `withTimeout(fn, config.LLM_TOOL_TIMEOUT_MS)`.
Default: **15 seconds**.

If a tool needs a longer timeout (e.g., a slow external API), you can override
inside the implementation:

```typescript
return withTimeout(() => slowApiCall(args), 30000, 'slow_api');
```

## Tenant-Level Tool Allowlist

In `src/tools/ToolExecutor.ts`:

```typescript
const TENANT_TOOL_ALLOWLIST: Record<string, string[] | undefined> = {
  // Restrict negocio_b to only booking-related tools
  negocio_b: ['trigger_n8n_workflow', 'search_business_info', 'send_sms'],
};
```

`undefined` means all tools are allowed (default for `test_tenant`).

## Multi-Tool Calls

qwen3:4b can request multiple tools in one response. `executeAll()` runs them
**sequentially** by design — this prevents race conditions when tools have
side effects (e.g., transfer_call followed by send_sms).

If your tools are truly independent and latency is critical, you can change
`executeAll()` to use `Promise.all()`, but only after verifying no ordering
dependencies exist.

## Tool Response Best Practices

The LLM reads the tool result string verbatim and incorporates it into its
voice response. Format accordingly:

| ❌ Bad | ✅ Good |
|--------|--------|
| `{"temp":25,"unit":"C"}` | `It's 25°C in Kingston with light rain.` |
| `null` | `The requested information is not available.` |
| Stack trace | `I encountered an error retrieving that. Please try again.` |
| Empty string | `No results found for your query.` |
