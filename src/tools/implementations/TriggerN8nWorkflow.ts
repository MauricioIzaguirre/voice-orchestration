'use strict';

import { config } from '../../config';
import { withTimeout } from '../../utils/RetryUtils';

export interface TriggerN8nWorkflowArgs {
  workflow_id: string;
  payload: string; // JSON string
}

interface N8nResponse {
  success?: boolean;
  message?: string;
  data?: unknown;
  error?: string;
}

/**
 * Triggers an n8n workflow via webhook.
 *
 * URL pattern: {N8N_WEBHOOK_BASE_URL}/{workflow_id}
 * Body: parsed payload + metadata (session_id, tenant_id)
 *
 * Security: n8n is internal (192.168.1.20:5678), no auth token needed for
 * webhook endpoints. For production, enable n8n webhook authentication.
 */
export async function triggerN8nWorkflow(
  args: TriggerN8nWorkflowArgs,
  sessionId: string,
  tenantId: string
): Promise<string> {
  const { workflow_id, payload } = args;

  // Validate workflow ID — only alphanumeric and hyphens to prevent path traversal
  if (!/^[a-zA-Z0-9-_]{1,64}$/.test(workflow_id)) {
    return `Invalid workflow identifier: "${workflow_id}". Cannot execute.`;
  }

  let parsedPayload: Record<string, unknown>;
  try {
    parsedPayload = JSON.parse(payload);
  } catch {
    return `The workflow payload is not valid JSON. Cannot trigger workflow "${workflow_id}".`;
  }

  const body = {
    ...parsedPayload,
    _meta: {
      session_id: sessionId,
      tenant_id: tenantId,
      triggered_at: new Date().toISOString(),
    },
  };

  const url = `${config.N8N_WEBHOOK_BASE_URL}/${workflow_id}`;

  try {
    const result = await withTimeout<N8nResponse>(
      async () => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

        if (!res.ok) {
          const text = await res.text();
          throw new Error(`n8n returned ${res.status}: ${text}`);
        }

        // n8n webhooks can return JSON or empty body
        const text = await res.text();
        return text ? (JSON.parse(text) as N8nResponse) : { success: true };
      },
      config.LLM_TOOL_TIMEOUT_MS,
      `trigger_n8n_workflow:${workflow_id}`
    );

    if (result.error) {
      return `The workflow "${workflow_id}" reported an error: ${result.error}`;
    }

    return (
      result.message ??
      `Workflow "${workflow_id}" was triggered successfully.`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Failed to trigger workflow "${workflow_id}": ${msg}`;
  }
}
