// Support custom port via environment variable
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/client';

export const DAEMON_PORT = parseInt(process.env.MCPS_PORT || '4100');
export const DAEMON_BASE_URL = `http://localhost:${DAEMON_PORT}`;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 20000;
export const DEFAULT_STATUS_TIMEOUT_MS = 3000;
export const DEFAULT_INIT_CONCURRENCY = 8;
export const DEFAULT_CALL_TIMEOUT_MS = 300000;

/** call 前读取工具定义的时限：不超过本次调用时限，上限沿用 SDK 的默认请求超时。 */
export function schemaListTimeout(callTimeoutMs?: number): number {
  return Math.min(callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MSEC);
}
