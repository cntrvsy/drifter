import { MiddlewareHandler } from 'hono';

export interface DrifterGuardService {
  isBlocked(scriptName?: string): Promise<boolean>;
}

function getBinding(env: unknown, bindingName: string): DrifterGuardService | null {
  if (!env || typeof env !== 'object') return null;
  const candidate = (env as Record<string, unknown>)[bindingName] as DrifterGuardService | undefined;
  if (!candidate || typeof candidate.isBlocked !== 'function') return null;
  return candidate;
}

async function safeIsBlocked(env: unknown, bindingName: string, scriptName: string): Promise<boolean> {
  const guard = getBinding(env, bindingName);
  if (!guard) return false;
  try {
    return await guard.isBlocked(scriptName);
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'warn',
        message: 'DrifterGuard RPC call failed; failing open',
        scriptName,
        error: error instanceof Error ? error.message : String(error),
      })
    );
    return false;
  }
}

export function drifterMiddleware(
  scriptName: string,
  options: {
    bindingName?: string;
    status?: number;
    retryAfterSeconds?: number;
  } = {}
): MiddlewareHandler {
  const bindingName = options.bindingName ?? 'DRIFTER';
  const status = options.status ?? 503;
  const retryAfterSeconds = options.retryAfterSeconds ?? 3600;

  return async (c, next) => {
    if (await safeIsBlocked(c.env, bindingName, scriptName)) {
      return c.text('Service Temporarily Unavailable (Circuit Breaker Active)', status as 503, {
        'Retry-After': String(retryAfterSeconds),
      });
    }
    await next();
  };
}

export function withDrifterQueue<E, M = unknown>(
  scriptName: string,
  handler: (batch: MessageBatch<M>, env: E, ctx: ExecutionContext) => Promise<void> | void,
  bindingName: string = 'DRIFTER'
): (batch: MessageBatch<M>, env: E, ctx: ExecutionContext) => Promise<void> {
  return async (batch, env, ctx) => {
    if (await safeIsBlocked(env, bindingName, scriptName)) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          message: 'Queue batch acked & skipped: Drifter circuit breaker active',
          scriptName,
          count: batch.messages.length,
        })
      );
      batch.ackAll();
      return;
    }
    await handler(batch, env, ctx);
  };
}

export function withDrifterScheduled<E>(
  scriptName: string,
  handler: (controller: ScheduledController, env: E, ctx: ExecutionContext) => Promise<void> | void,
  bindingName: string = 'DRIFTER'
): (controller: ScheduledController, env: E, ctx: ExecutionContext) => Promise<void> {
  return async (controller, env, ctx) => {
    if (await safeIsBlocked(env, bindingName, scriptName)) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          message: 'Scheduled run skipped: Drifter circuit breaker active',
          scriptName,
          cron: controller.cron,
        })
      );
      return;
    }
    await handler(controller, env, ctx);
  };
}
