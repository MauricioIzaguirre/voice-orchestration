'use strict';

export interface GetCurrentDatetimeArgs {
  timezone?: string;
}

export async function getCurrentDatetime(
  args: GetCurrentDatetimeArgs
): Promise<string> {
  const timezone = args.timezone ?? 'UTC';

  try {
    const now = new Date();
    const formatted = now.toLocaleString('en-US', {
      timeZone: timezone,
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });
    return formatted;
  } catch {
    // Invalid timezone — fall back to UTC
    const now = new Date();
    return now.toLocaleString('en-US', {
      timeZone: 'UTC',
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  }
}
