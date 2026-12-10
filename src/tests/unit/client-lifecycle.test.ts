import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpClientService } from '../../core/client.js';
import { configManager } from '../../core/config.js';
import { ConnectionPool } from '../../core/pool.js';
import { StdioServerConfigSchema } from '../../types/config.js';

const FIXTURE_SERVER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/mcp-server.mjs',
);

describe('McpClientService lifecycle and stdio maxBufferSize', () => {
  let pool: ConnectionPool;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    pool = new ConnectionPool();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await pool.closeAll();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('evicts a crashed stdio client after ReadBuffer overflow and automatically reconnects on next call', async () => {
    vi.spyOn(configManager, 'getServer').mockReturnValue({
      name: 'fixture',
      command: process.execPath,
      args: [FIXTURE_SERVER, 'stdio'],
      maxBufferSize: 1024,
    });

    const firstClient = await pool.getClient('fixture');
    const firstEcho = await firstClient.callTool('echo', { text: 'ok' }) as any;
    const firstPid = firstEcho.structuredContent.pid;

    await expect(
      firstClient.callTool('echo', { text: 'x'.repeat(2048) }),
    ).rejects.toThrow();

    expect(firstClient.isClosed()).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('ReadBuffer exceeded maximum size of 1024 bytes'),
    );

    const degraded = await pool.getActiveConnectionDetails(false);
    expect(degraded).toEqual([
      expect.objectContaining({
        name: 'fixture',
        status: 'error',
        error: expect.stringContaining('ReadBuffer exceeded maximum size of 1024 bytes'),
      }),
    ]);

    const secondClient = await pool.getClient('fixture');
    expect(secondClient).not.toBe(firstClient);
    const secondEcho = await secondClient.callTool('echo', { text: 'recovered' }) as any;
    expect(secondEcho.structuredContent.text).toBe('recovered');
    expect(secondEcho.structuredContent.pid).not.toBe(firstPid);

    const recovered = await pool.getActiveConnectionDetails(false);
    expect(recovered).toEqual([
      expect.objectContaining({
        name: 'fixture',
        status: 'connected',
      }),
    ]);
  });

  it('does not invoke onClose on intentional close()', async () => {
    const onClose = vi.fn();
    const service = new McpClientService({ onClose });
    await service.connect({
      command: process.execPath,
      args: [FIXTURE_SERVER, 'stdio'],
    }, 'fixture');

    expect(service.isClosed()).toBe(false);
    await service.close();
    expect(service.isClosed()).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('prefers server maxBufferSize over MCPS_STDIO_MAX_BUFFER_SIZE and ignores invalid env values', async () => {
    expect(StdioServerConfigSchema.safeParse({ command: 'node', maxBufferSize: 4096 }).success).toBe(true);
    expect(StdioServerConfigSchema.safeParse({ command: 'node', maxBufferSize: 0 }).success).toBe(false);
    expect(StdioServerConfigSchema.safeParse({ command: 'node', maxBufferSize: -1 }).success).toBe(false);

    vi.stubEnv('MCPS_STDIO_MAX_BUFFER_SIZE', '1024');
    const overridden = new McpClientService();
    try {
      await overridden.connect({
        command: process.execPath,
        args: [FIXTURE_SERVER, 'stdio'],
        maxBufferSize: 65536,
      }, 'override');
      const res = await overridden.callTool('echo', { text: 'x'.repeat(2048) }) as any;
      expect(res.structuredContent.text).toHaveLength(2048);
    } finally {
      await overridden.close();
    }

    vi.stubEnv('MCPS_STDIO_MAX_BUFFER_SIZE', 'not-a-positive-int');
    const fallback = new McpClientService();
    try {
      await fallback.connect({
        command: process.execPath,
        args: [FIXTURE_SERVER, 'stdio'],
      }, 'fallback');
      const res = await fallback.callTool('echo', { text: 'x'.repeat(2048) }) as any;
      expect(res.structuredContent.text).toHaveLength(2048);
    } finally {
      await fallback.close();
    }
  });
});
