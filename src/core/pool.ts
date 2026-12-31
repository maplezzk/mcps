import { McpClientService } from './client.js';
import { configManager } from './config.js';
import { DEFAULT_CONNECTION_TIMEOUT_MS, DEFAULT_INIT_CONCURRENCY, DEFAULT_STATUS_TIMEOUT_MS } from './constants.js';

export async function probeTools(client: McpClientService, timeoutMs: number, cacheMode: 'refresh' | 'use'): Promise<{
  status: 'connected' | 'timeout' | 'error';
  toolsCount: number | null;
}> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 所有分页共用一次探测时限；即使传输层未及时取消，也不能阻塞其他服务的状态。
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, timeoutMs);
    });
    const result = await Promise.race([
      client.listTools({ cacheMode, signal: controller.signal, timeout: timeoutMs }),
      deadline,
    ]);
    return result === null
      ? { status: 'timeout', toolsCount: null }
      : { status: 'connected', toolsCount: result.tools.length };
  } catch {
    return { status: 'error', toolsCount: null };
  } finally {
    clearTimeout(timer);
  }
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let index = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (index < items.length) {
        const current = items[index++];
        await worker(current);
      }
    }),
  );
}

export class ConnectionPool {
  private clients: Map<string, McpClientService> = new Map();
  private pending = new Map<string, Promise<McpClientService>>();
  private connectingClients = new Map<string, McpClientService>();
  private failures = new Map<string, string>();
  private initializing = false;
  private initialized = false;

  async getClient(serverName: string, options?: { timeoutMs?: number }): Promise<McpClientService> {
    const serverConfig = configManager.getServer(serverName);
    if (!serverConfig) {
      throw new Error(`Server "${serverName}" not found in config.`);
    }
    if (serverConfig.disabled) throw new Error(`Server "${serverName}" is disabled.`);
    const existing = this.clients.get(serverName);
    if (existing) {
      if (!existing.isClosed?.()) return existing;
      this.clients.delete(serverName);
    }
    if (this.pending.has(serverName)) return this.pending.get(serverName)!;

    const client = new McpClientService({
      onClose: (reason) => {
        if (this.clients.get(serverName) === client) {
          this.clients.delete(serverName);
          if (reason) {
            this.failures.set(serverName, reason);
          }
        }
      },
    });
    this.connectingClients.set(serverName, client);
    const connecting = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const connection = client.connect(serverConfig, serverName);
        if (options?.timeoutMs) {
          await Promise.race([connection, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Connection timeout after ${options.timeoutMs}ms`)), options.timeoutMs);
          })]);
        } else await connection;
        if (this.connectingClients.get(serverName) !== client) throw new Error('Connection was reset while connecting');
        if (client.isClosed?.()) throw new Error('Connection closed during initialization');
        this.clients.set(serverName, client);
        this.failures.delete(serverName);
        return client;
      } catch (error) {
        if (this.connectingClients.get(serverName) === client) this.failures.set(serverName, error instanceof Error ? error.message : String(error));
        await client.close();
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        if (this.connectingClients.get(serverName) === client) {
          this.pending.delete(serverName);
          this.connectingClients.delete(serverName);
        }
      }
    })();
    this.pending.set(serverName, connecting);
    return connecting;
  }

  async closeClient(serverName: string) {
    const client = this.clients.get(serverName) ?? this.connectingClients.get(serverName);
    this.clients.delete(serverName);
    this.connectingClients.delete(serverName);
    this.pending.delete(serverName);
    this.failures.delete(serverName);
    if (client) {
      console.log(`[Daemon] Closing connection to ${serverName}...`);
      try {
        await client.close();
      } catch (e) {
        console.error(`[Daemon] Error closing ${serverName}:`, e);
      }
      return true;
    }
    return false;
  }

  async closeAll() {
    const verbose = process.env.MCPS_VERBOSE === 'true';
    if (verbose) {
      console.log('closeAll() called');
    }
    const closing = [...new Map([...this.connectingClients, ...this.clients]).entries()];
    this.clients.clear();
    this.connectingClients.clear();
    this.pending.clear();
    this.failures.clear();
    await Promise.allSettled(
      closing.map(async ([name, client]) => {
        console.log(`Closing connection to ${name}...`);
        try {
          await client.close();
        } catch (e) {
          console.error(`Error closing ${name}:`, e);
        }
      }),
    );
    if (verbose) {
      console.log('Connection pools cleared');
    }
  }

  async initializeAll() {
    const servers = configManager.listServers();
    this.initializing = true;
    this.initialized = false;

    const verbose = process.env.MCPS_VERBOSE === 'true';

    // 获取连接超时时间（从环境变量或默认值）
    const configuredTimeout = Number(process.env.MCPS_CONNECTION_TIMEOUT ?? DEFAULT_CONNECTION_TIMEOUT_MS);
    const connectionTimeout = Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : DEFAULT_CONNECTION_TIMEOUT_MS;
    const initConcurrency = parsePositiveIntEnv(process.env.MCPS_INIT_CONCURRENCY, DEFAULT_INIT_CONCURRENCY);

    // 过滤掉 disabled 的服务器
    const enabledServers = servers.filter(server => {
      const disabled = (server as any).disabled === true;
      if (verbose && disabled) {
        console.log(`Skipping disabled server: ${server.name}`);
      }
      return !disabled;
    });

    const eagerServers = enabledServers.filter(server => {
      const lazy = server.lifecycle === 'lazy';
      if (verbose && lazy) {
        console.log(`Deferring lazy server: ${server.name}`);
      }
      return !lazy;
    });
    const lazyCount = enabledServers.length - eagerServers.length;

    if (eagerServers.length === 0) {
      console.log(
        lazyCount > 0
          ? `Deferred ${lazyCount} lazy server(s); no eager servers to initialize.`
          : 'No enabled servers to initialize.',
      );
      this.initializing = false;
      this.initialized = true;
      return;
    }

    console.log(
      lazyCount > 0
        ? `Connecting to ${eagerServers.length} eager server(s) (${lazyCount} lazy deferred, concurrency=${Math.min(initConcurrency, eagerServers.length)})...`
        : `Connecting to ${eagerServers.length} server(s) (concurrency=${Math.min(initConcurrency, eagerServers.length)})...`,
    );
    const results: { name: string; success: boolean; error?: string }[] = [];

    await runWithConcurrency(eagerServers, initConcurrency, async server => {
      try {
        await this.getClient(server.name, { timeoutMs: connectionTimeout });
        results.push({ name: server.name, success: true });
        console.log(`- ${server.name}... Connected ✓`);
      } catch (error: any) {
        let errorMsg = 'Unknown error';
        if (error?.message) {
          errorMsg = error.message;
        } else if (typeof error === 'string') {
          errorMsg = error;
        } else if (error) {
          errorMsg = String(error);
        }

        results.push({ name: server.name, success: false, error: errorMsg });
        console.log(`- ${server.name}... Failed ✗`);
        if (verbose) {
          console.error(`Error (${server.name}): ${errorMsg}`);
        }
      }
    });

    // Print summary
    const successCount = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success);
    console.log(`Connected: ${successCount}/${eagerServers.length}`);

    if (failed.length > 0) {
      console.log('Failed connections:');
      failed.forEach(f => {
        console.log(`  ✗ ${f.name}: ${f.error}`);
      });
    }

    this.initializing = false;
    this.initialized = true;
  }

  getInitStatus() {
    return { initializing: this.initializing, initialized: this.initialized };
  }

  async getActiveConnectionDetails(includeTools = true, timeoutMs = DEFAULT_STATUS_TIMEOUT_MS) {
    const failed = [...this.failures.entries()].map(([name, error]) => ({
      name,
      toolsCount: null,
      status: 'error',
      error,
    }));
    const active = await Promise.all(
      [...this.clients.entries()].map(async ([name, client]) => {
        // 探测期间连接可能关闭，在等待前读取连接信息。
        const info = client.getInfo();
        const probe = includeTools ? await probeTools(client, timeoutMs, 'refresh') : { status: 'connected', toolsCount: null };
        return { name, ...info, ...probe };
      }),
    );
    return [...active, ...failed];
  }
}

export const connectionPool = new ConnectionPool();
