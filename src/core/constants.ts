// Support custom port via environment variable
export const DAEMON_PORT = parseInt(process.env.MCPS_PORT || '4100');
export const DAEMON_BASE_URL = `http://localhost:${DAEMON_PORT}`;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 20000;
export const DEFAULT_STATUS_TIMEOUT_MS = 3000;
export const DEFAULT_INIT_CONCURRENCY = 8;
