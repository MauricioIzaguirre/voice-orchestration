'use strict';

import { config } from '../config';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function shouldLog(level: LogLevel): boolean {
  return LEVELS[level] >= LEVELS[config.LOG_LEVEL as LogLevel];
}

function formatMessage(
  level: LogLevel,
  message: string,
  context?: Record<string, unknown>
): string {
  const ts = new Date().toISOString();
  const base = `[${ts}] [${level.toUpperCase().padEnd(5)}] ${message}`;
  if (context && Object.keys(context).length > 0) {
    return `${base} ${JSON.stringify(context)}`;
  }
  return base;
}

export interface ILogger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  child(defaults: Record<string, unknown>): ILogger;
}

class Logger implements ILogger {
  private defaults: Record<string, unknown>;

  constructor(defaults: Record<string, unknown> = {}) {
    this.defaults = defaults;
  }

  private log(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    if (!shouldLog(level)) return;
    const merged = { ...this.defaults, ...context };
    const line = formatMessage(level, message, merged);
    if (level === 'error' || level === 'warn') {
      process.stderr.write(line + '\n');
    } else {
      process.stdout.write(line + '\n');
    }
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.log('debug', message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.log('info', message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.log('warn', message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.log('error', message, context);
  }

  child(defaults: Record<string, unknown>): ILogger {
    return new Logger({ ...this.defaults, ...defaults });
  }
}

export const logger: ILogger = new Logger();

// Convenience factory for session-scoped loggers
export function sessionLogger(sessionId: string, tenantId?: string): ILogger {
  return logger.child({ sessionId: sessionId.slice(0, 8), tenantId });
}
