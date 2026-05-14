'use strict';

/**
 * Tool definitions in OpenAI function-calling format.
 * These are sent to Ollama/qwen3 with every LLM request.
 *
 * Design principles:
 * - Short, clear descriptions (LLM uses these to decide which tool to call)
 * - Strict parameter typing — the LLM fills these in
 * - Required fields explicit — prevents missing-arg tool call errors
 */

export interface OllamaToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, {
        type: string;
        description: string;
        enum?: string[];
        default?: unknown;
      }>;
      required: string[];
    };
  };
}

export const TOOL_DEFINITIONS: OllamaToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_current_datetime',
      description:
        'Returns the current date and time. Use when the caller asks what time or date it is.',
      parameters: {
        type: 'object',
        properties: {
          timezone: {
            type: 'string',
            description: 'IANA timezone identifier, e.g. "America/Jamaica". Defaults to UTC.',
            default: 'UTC',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description:
        'Returns current weather conditions and temperature for a city. ' +
        'Use when the caller asks about weather.',
      parameters: {
        type: 'object',
        properties: {
          city: {
            type: 'string',
            description: 'City name, e.g. "Kingston" or "Kingston, Jamaica".',
          },
          units: {
            type: 'string',
            description: 'Temperature units.',
            enum: ['metric', 'imperial'],
            default: 'metric',
          },
        },
        required: ['city'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trigger_n8n_workflow',
      description:
        'Triggers a business workflow in n8n. Use to: create reservations, ' +
        'send confirmations, escalate to human agent, or log a callback request.',
      parameters: {
        type: 'object',
        properties: {
          workflow_id: {
            type: 'string',
            description:
              'Workflow identifier slug. Examples: "create-reservation", ' +
              '"send-confirmation-sms", "escalate-to-human", "log-callback".',
          },
          payload: {
            type: 'string',
            description:
              'JSON string with workflow-specific data, e.g. ' +
              '{"name":"Ana López","date":"2026-05-10","time":"19:00"}.',
          },
        },
        required: ['workflow_id', 'payload'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'transfer_call',
      description:
        'Transfers the current call to a different extension or phone number. ' +
        'Use when the caller explicitly asks to speak with a human or a specific person.',
      parameters: {
        type: 'object',
        properties: {
          destination: {
            type: 'string',
            description:
              'Extension or E.164 phone number to transfer to, e.g. "101" or "+18765550100".',
          },
          reason: {
            type: 'string',
            description: 'Short reason for the transfer, for CDR logging.',
          },
        },
        required: ['destination'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_sms',
      description:
        'Sends an SMS to the caller\'s phone number via the GSM gateway. ' +
        'Use to send confirmations, links, or follow-up information.',
      parameters: {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description: 'Recipient E.164 phone number, e.g. "+18765551234".',
          },
          message: {
            type: 'string',
            description: 'SMS body text, max 160 characters.',
          },
        },
        required: ['to', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_business_info',
      description:
        'Looks up information about the business: hours, address, services, pricing, policies. ' +
        'Use when the caller asks about business details you are not sure about.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Natural language question about the business.',
          },
          tenant_id: {
            type: 'string',
            description: 'Business tenant identifier (injected automatically).',
          },
        },
        required: ['query'],
      },
    },
  },
];

/** Map from tool name to definition for quick lookup */
export const TOOL_MAP = new Map(
  TOOL_DEFINITIONS.map(t => [t.function.name, t])
);
