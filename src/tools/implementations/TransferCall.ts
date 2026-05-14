'use strict';

import { config } from '../../config';
import { withTimeout } from '../../utils/RetryUtils';

export interface TransferCallArgs {
  destination: string;
  reason?: string;
}

/**
 * Transfers the current call to a destination via Asterisk ARI.
 *
 * Uses the ARI /channels/{channelId}/redirect endpoint which performs
 * a blind transfer (sends the call to the destination dialplan context).
 *
 * After a successful transfer, the orchestration service should terminate
 * the session immediately — Asterisk takes over the call from this point.
 */
export async function transferCall(
  args: TransferCallArgs,
  channelId: string
): Promise<{ success: boolean; message: string }> {
  const { destination, reason = 'caller_request' } = args;

  // Sanitize destination — E.164 or extension
  if (!/^\+?[\d]{1,15}$|^\d{1,5}$/.test(destination.replace(/[-()\s]/g, ''))) {
    return {
      success: false,
      message: `Invalid transfer destination: "${destination}".`,
    };
  }

  const ariBase = config.ASTERISK_ARI_URL;
  const creds = Buffer.from(`${config.ASTERISK_ARI_USER}:${config.ASTERISK_ARI_PASS}`).toString('base64');

  try {
    const result = await withTimeout(
      async () => {
        const res = await fetch(`${ariBase}/channels/${channelId}/redirect`, {
          method: 'POST',
          headers: {
            'Authorization': `Basic ${creds}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            endpoint: `PJSIP/${destination}@gsm-gateway`,
            context: 'outbound-calls',
            extension: destination,
            priority: 1,
            extraVariable: `TRANSFER_REASON=${reason}`,
          }),
        });

        if (res.status === 204) return { success: true };
        const body = await res.text();
        throw new Error(`ARI returned ${res.status}: ${body}`);
      },
      8000,
      'transfer_call'
    );

    return {
      success: true,
      message: `Call transferred to ${destination}.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: `Transfer failed: ${msg}`,
    };
  }
}
