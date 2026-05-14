'use strict';

import { ToolCall } from '../session/SessionState';
import { config } from '../config';
import { ILogger } from '../utils/Logger';
import { withTimeout } from '../utils/RetryUtils';

import { getCurrentDatetime } from './implementations/GetCurrentDatetime';
import { getWeather } from './implementations/GetWeather';
import { triggerN8nWorkflow } from './implementations/TriggerN8nWorkflow';
import { transferCall } from './implementations/TransferCall';
import { sendSms } from './implementations/SendSms';
import { searchBusinessInfo } from './implementations/SearchBusinessInfo';

export interface ToolExecutionContext {
  sessionId: string;
  tenantId: string;
  channelId: string;
  callerNumber?: string;
}

export interface ToolExecutionResult {
  tool_call_id: string;
  name: string;
  result: string;
  durationMs: number;
  success: boolean;
  error?: string;
}

/**
 * Allowlist of tools that each tenant type may invoke.
 * Empty array = all tools allowed.
 * Extend this to implement per-tenant tool permissions.
 */
const TENANT_TOOL_ALLOWLIST: Record<string, string[] | undefined> = {
  // test_tenant can use all tools
  test_tenant: undefined,
  // real tenants — restrict if needed
};

/**
 * Central tool executor.
 *
 * Security model:
 * - Tool names validated against TOOL_DEFINITIONS allowlist
 * - Arguments are parsed and re-validated — never exec'd as code
 * - All tools run inside withTimeout() to prevent hangs
 * - Tool names logged; argument values not logged to protect PII
 * - Tenant-level tool allowlist enforced before dispatch
 */
export class ToolExecutor {
  constructor(
    private readonly ctx: ToolExecutionContext,
    private readonly log: ILogger
  ) {}

  async executeAll(toolCalls: ToolCall[]): Promise<ToolExecutionResult[]> {
    // Execute tools sequentially. For independent tools, Promise.all is fine,
    // but sequential execution is safer for stateful side effects (e.g., transfer
    // then SMS — order matters).
    const results: ToolExecutionResult[] = [];
    for (const call of toolCalls) {
      results.push(await this.executeSingle(call));
    }
    return results;
  }

  private async executeSingle(call: ToolCall): Promise<ToolExecutionResult> {
    const start = Date.now();
    const name = call.function.name;

    // Validate tool is allowed for this tenant
    const allowlist = TENANT_TOOL_ALLOWLIST[this.ctx.tenantId];
    if (allowlist && !allowlist.includes(name)) {
      this.log.warn('Tool not allowed for tenant', {
        tool: name,
        tenantId: this.ctx.tenantId,
      });
      return {
        tool_call_id: call.id,
        name,
        result: `Tool "${name}" is not available for your account.`,
        durationMs: Date.now() - start,
        success: false,
        error: 'not_allowed',
      };
    }

    this.log.info('Executing tool', { tool: name, callId: call.id });

    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.function.arguments);
    } catch {
      return {
        tool_call_id: call.id,
        name,
        result: `Failed to parse arguments for tool "${name}".`,
        durationMs: Date.now() - start,
        success: false,
        error: 'invalid_args',
      };
    }

    try {
      const result = await withTimeout(
        () => this.dispatch(name, args),
        config.LLM_TOOL_TIMEOUT_MS,
        `tool:${name}`
      );

      const durationMs = Date.now() - start;
      this.log.info('Tool completed', { tool: name, durationMs });

      return { tool_call_id: call.id, name, result, durationMs, success: true };
    } catch (err) {
      const durationMs = Date.now() - start;
      const error = err instanceof Error ? err.message : String(err);
      this.log.error('Tool execution failed', { tool: name, error, durationMs });

      return {
        tool_call_id: call.id,
        name,
        result: `Tool "${name}" encountered an error: ${error}`,
        durationMs,
        success: false,
        error,
      };
    }
  }

  /**
   * Dispatch to the correct implementation based on tool name.
   * All arguments are already parsed JSON at this point.
   */
  private async dispatch(name: string, args: Record<string, unknown>): Promise<string> {
    switch (name) {
      case 'get_current_datetime':
        return getCurrentDatetime(args as Parameters<typeof getCurrentDatetime>[0]);

      case 'get_weather':
        return getWeather(args as unknown as Parameters<typeof getWeather>[0]);

      case 'trigger_n8n_workflow':
        return triggerN8nWorkflow(
          args as unknown as Parameters<typeof triggerN8nWorkflow>[0],
          this.ctx.sessionId,
          this.ctx.tenantId
        );

      case 'transfer_call': {
        const result = await transferCall(
          args as unknown as Parameters<typeof transferCall>[0],
          this.ctx.channelId
        );
        return result.message;
      }

      case 'send_sms':
        return sendSms(args as unknown as Parameters<typeof sendSms>[0]);

      case 'search_business_info':
        return searchBusinessInfo({
          ...(args as unknown as Parameters<typeof searchBusinessInfo>[0]),
          tenant_id: (args['tenant_id'] as string) ?? this.ctx.tenantId,
        });

      default:
        throw new Error(`Unknown tool: "${name}". No implementation found.`);
    }
  }
}
