import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const state = vi.hoisted(() => ({ instances: [] as any[], connect: vi.fn() }));
vi.mock('../../core/client.js', () => ({
  McpClientService: class {
    options: { onClose?: (reason?: string) => void };
    connect = state.connect;
    close = vi.fn().mockResolvedValue(undefined);
    listTools = vi.fn().mockResolvedValue({ tools: [{ name: 'one' }] });
    getInfo = vi.fn().mockReturnValue({ protocolVersion: '2026-07-28' });
    isClosed = vi.fn(() => false);
    constructor(options: { onClose?: (reason?: string) => void } = {}) {
      this.options = options;
      state.instances.push(this);
    }
  },
}));
vi.mock('../../core/config.js', () => ({ configManager: { getServer: vi.fn(), listServers: vi.fn() } }));
import { configManager } from '../../core/config.js';
import { ConnectionPool } from '../../core/pool.js';

describe('connection ownership, failures and races', () => {
  let pool: ConnectionPool;
  beforeEach(() => {
    pool = new ConnectionPool();
    state.instances.length = 0;
    state.connect.mockReset().mockResolvedValue(undefined);
    vi.mocked(configManager.getServer).mockReturnValue({ name: 'server', command: 'node' });
    vi.mocked(configManager.listServers).mockReturnValue([{ name: 'server', command: 'node' }]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(async () => { await pool.closeAll(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  it('deduplicates concurrent requests and clears the connection timeout', async () => {
    await Promise.all([pool.getClient('server', { timeoutMs: 1000 }), pool.getClient('server', { timeoutMs: 1000 })]);
    expect(state.instances).toHaveLength(1);
    expect(state.connect).toHaveBeenCalledTimes(1);
    expect(await pool.getActiveConnectionDetails()).toEqual([expect.objectContaining({ name: 'server', toolsCount: 1, protocolVersion: '2026-07-28' })]);
  });
  it('bounds concurrent live status probes and retries timed-out servers on the next check', async () => {
    await Promise.all(['fast', 'slow', 'stuck', 'broken'].map(name => pool.getClient(name)));
    const [, slow, stuck, broken] = state.instances;
    for (const client of [slow, stuck]) client.listTools.mockImplementationOnce(() => new Promise(() => {}));
    broken.listTools.mockRejectedValueOnce(new Error('unavailable'));

    vi.useFakeTimers();
    try {
      const check = pool.getActiveConnectionDetails();
      await vi.advanceTimersByTimeAsync(2999);
      expect(slow.listTools.mock.calls[0][0].signal.aborted).toBe(false);
      expect(stuck.listTools.mock.calls[0][0].signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(slow.listTools.mock.calls[0][0]).toMatchObject({ cacheMode: 'refresh', signal: { aborted: true } });
      expect(stuck.listTools.mock.calls[0][0].signal.aborted).toBe(true);
      expect(await check).toEqual([
        expect.objectContaining({ name: 'fast', status: 'connected', toolsCount: 1 }),
        expect.objectContaining({ name: 'slow', status: 'timeout', toolsCount: null }),
        expect.objectContaining({ name: 'stuck', status: 'timeout', toolsCount: null }),
        expect.objectContaining({ name: 'broken', status: 'error', toolsCount: null }),
      ]);
      expect(await pool.getActiveConnectionDetails()).toEqual(
        ['fast', 'slow', 'stuck', 'broken'].map(name => expect.objectContaining({ name, status: 'connected', toolsCount: 1 })),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('reports a server disconnecting during a probe once without losing other results', async () => {
    await pool.getClient('closing');
    await pool.getClient('healthy');
    const [closing] = state.instances;
    closing.listTools.mockImplementationOnce(async () => {
      closing.options.onClose('disconnected');
      closing.getInfo.mockImplementation(() => { throw new Error('Client not connected'); });
      throw new Error('connection closed');
    });
    expect(await pool.getActiveConnectionDetails()).toEqual([
      expect.objectContaining({ name: 'closing', status: 'error', toolsCount: null }),
      expect.objectContaining({ name: 'healthy', status: 'connected', toolsCount: 1 }),
    ]);
  });
  it('closes a timed-out connection and reports its failure', async () => {
    state.connect.mockImplementation(() => new Promise(() => {}));
    await expect(pool.getClient('server', { timeoutMs: 10 })).rejects.toThrow('Connection timeout');
    expect(state.instances[0].close).toHaveBeenCalled();
    expect(await pool.getActiveConnectionDetails()).toEqual([expect.objectContaining({ name: 'server', status: 'error' })]);
  });
  it('cannot resurrect a connection after a pool reset', async () => {
    let finish!: () => void;
    state.connect.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const pending = pool.getClient('server');
    await pool.closeAll();
    finish();
    await expect(pending).rejects.toThrow('reset');
    expect(await pool.getActiveConnectionDetails()).toEqual([]);
  });
  it('blocks disabled and missing servers before spawning anything', async () => {
    vi.mocked(configManager.getServer).mockReturnValue({ name: 'server', command: 'node', disabled: true });
    await expect(pool.getClient('server')).rejects.toThrow('disabled');
    vi.mocked(configManager.getServer).mockReturnValue(undefined);
    await expect(pool.getClient('missing')).rejects.toThrow('not found');
    expect(state.instances).toEqual([]);
  });
  it('initializes only enabled servers and exposes diagnostic failures', async () => {
    vi.mocked(configManager.listServers).mockReturnValue([{ name: 'server', command: 'node' }, { name: 'disabled', command: 'node', disabled: true }]);
    state.connect.mockRejectedValue(new Error('connection unavailable'));
    await pool.initializeAll();
    expect(state.connect).toHaveBeenCalledTimes(1);
    expect(pool.getInitStatus()).toEqual({ initializing: false, initialized: true });
    expect(await pool.getActiveConnectionDetails()).toEqual([expect.objectContaining({ name: 'server', error: 'connection unavailable' })]);
  });
  it('closes and recreates a selected client without reusing stale state', async () => {
    const original = await pool.getClient('server');
    expect(await pool.closeClient('server')).toBe(true);
    const next = await pool.getClient('server');
    expect(next).not.toBe(original);
    expect(await pool.closeClient('missing')).toBe(false);
  });
  it('skips lazy servers during initializeAll and connects them on demand', async () => {
    const eager = { name: 'eager', command: 'node' };
    const lazy = { name: 'lazy', command: 'node', lifecycle: 'lazy' as const };
    vi.mocked(configManager.listServers).mockReturnValue([eager, lazy]);
    vi.mocked(configManager.getServer).mockImplementation(name => (name === 'eager' ? eager : name === 'lazy' ? lazy : undefined));

    await pool.initializeAll();
    expect(state.connect).toHaveBeenCalledTimes(1);
    expect(state.connect).toHaveBeenCalledWith(eager, 'eager');
    expect(pool.getInitStatus()).toEqual({ initializing: false, initialized: true });

    await pool.getClient('lazy');
    expect(state.connect).toHaveBeenCalledTimes(2);
    expect(state.connect).toHaveBeenLastCalledWith(lazy, 'lazy');
  });
  it('connects eager servers concurrently respecting MCPS_INIT_CONCURRENCY', async () => {
    vi.stubEnv('MCPS_INIT_CONCURRENCY', '2');
    const servers = [
      { name: 'a', command: 'node' },
      { name: 'b', command: 'node' },
      { name: 'c', command: 'node' },
    ];
    vi.mocked(configManager.listServers).mockReturnValue(servers);
    vi.mocked(configManager.getServer).mockImplementation(name => servers.find(s => s.name === name));

    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers: Array<() => void> = [];
    state.connect.mockImplementation(() => new Promise<void>(resolve => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      resolvers.push(() => {
        inFlight -= 1;
        resolve();
      });
    }));

    const initPromise = pool.initializeAll();
    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 20 && !predicate(); i += 1) {
        await Promise.resolve();
      }
    };
    await waitFor(() => resolvers.length === 2);
    expect(inFlight).toBe(2);
    resolvers.shift()!();
    await waitFor(() => state.connect.mock.calls.length === 3 && resolvers.length === 2);
    expect(peakInFlight).toBe(2);
    while (resolvers.length > 0) {
      resolvers.shift()!();
      await Promise.resolve();
    }
    await initPromise;
    expect(state.connect).toHaveBeenCalledTimes(3);
  });
  it('marks initialized immediately when all enabled servers are lazy', async () => {
    vi.mocked(configManager.listServers).mockReturnValue([{ name: 'lazy-only', command: 'node', lifecycle: 'lazy' as const }]);
    await pool.initializeAll();
    expect(state.connect).not.toHaveBeenCalled();
    expect(pool.getInitStatus()).toEqual({ initializing: false, initialized: true });
  });
  it('evicts a client when onClose fires and reconnects on the next getClient', async () => {
    const first = await pool.getClient('server');
    state.instances[0].options.onClose?.('ReadBuffer exceeded maximum size');
    expect(await pool.getActiveConnectionDetails()).toEqual([
      expect.objectContaining({ name: 'server', status: 'error', error: 'ReadBuffer exceeded maximum size' }),
    ]);

    const second = await pool.getClient('server');
    expect(second).not.toBe(first);
    expect(await pool.getActiveConnectionDetails()).toEqual([
      expect.objectContaining({ name: 'server', status: 'connected', toolsCount: 1 }),
    ]);
  });
  it('does not evict a newer replacement client when a stale client triggers onClose', async () => {
    await pool.getClient('server');
    const stale = state.instances[0];
    await pool.closeClient('server');
    const fresh = await pool.getClient('server');

    stale.options.onClose?.('stale disconnect');
    expect(await pool.getClient('server')).toBe(fresh);
    expect(await pool.getActiveConnectionDetails()).toEqual([
      expect.objectContaining({ name: 'server', status: 'connected', toolsCount: 1 }),
    ]);
  });
  it('evicts a cached client whose isClosed() returns true and reconnects', async () => {
    const first = await pool.getClient('server');
    state.instances[0].isClosed.mockReturnValue(true);

    const second = await pool.getClient('server');
    expect(second).not.toBe(first);
    expect(state.connect).toHaveBeenCalledTimes(2);
  });
  it('rejects and does not cache a client that closed before registration', async () => {
    state.connect.mockImplementation(async () => {
      state.instances[0].isClosed.mockReturnValue(true);
    });

    await expect(pool.getClient('server')).rejects.toThrow('Connection closed during initialization');
    expect(state.instances[0].close).toHaveBeenCalled();
    expect(await pool.getActiveConnectionDetails()).toEqual([
      expect.objectContaining({ name: 'server', status: 'error', error: 'Connection closed during initialization' }),
    ]);
  });
});
