import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixture, freePort, runCli, waitForDaemonExit } from './helpers.js';

const server = (env: Record<string, string> = {}) => ({ command: process.execPath, args: [fixture], env });

describe('daemon readiness and tool schema discovery', () => {
  let directory: string;
  let port: number;
  let env: Record<string, string>;
  const run = (...args: string[]) => runCli(args, env);
  const configure = (mcpServers: Record<string, ReturnType<typeof server>>): void => {
    fs.writeFileSync(path.join(directory, 'mcp.json'), JSON.stringify({ mcpServers }));
  };

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcps-readiness-'));
    port = await freePort();
    env = { MCPS_CONFIG_DIR: directory, MCPS_PORT: String(port), MCPS_DAEMON_TIMEOUT: '5', TMPDIR: directory };
  });
  afterEach(async () => {
    await run('stop');
    await waitForDaemonExit(port);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('validates outputSchema on a cold call without an explicit status or tools command', async () => {
    configure({ invalid: server({ FIXTURE_INVALID_OUTPUT: '1' }) });
    const result = await run('call', 'invalid', 'echo', 'text=wrong-type', '--output-json');
    expect(result.code, result.stdout).toBe(1);
    expect(result.stderr + result.stdout).toMatch(/does not match the tool's output schema/i);
  });

  it('starts and calls a healthy server without probing a slow TTL sibling', async () => {
    const log = path.join(directory, 'lists');
    configure({ healthy: server(), slow: server({ FIXTURE_LIST_MODE: 'slow-ttl', FIXTURE_LIST_LOG: log }) });
    const start = await run('start', '--timeout', '5');
    expect(start.code, start.stderr).toBe(0);
    const call = await run('call', 'healthy', 'echo', 'text=ok', '--output-json');
    expect(call.code, call.stderr).toBe(0);
    expect(JSON.parse(call.stdout).structuredContent.text).toBe('ok');
    expect(fs.existsSync(log)).toBe(false);

    const first = await run('status', '--timeout', '5', '--json');
    expect(JSON.parse(first.stdout).connections).toContainEqual(expect.objectContaining({ name: 'slow', status: 'connected' }));
    const live = await run('status', '-t', '0.5', '--json');
    expect(JSON.parse(live.stdout).connections).toContainEqual(expect.objectContaining({ name: 'slow', status: 'timeout' }));
    expect(fs.readFileSync(log, 'utf8')).toBe('list\nlist\n');
  }, 20000);

  it('still calls a known tool if the target rejects or stalls tools/list', async () => {
    const delayFile = path.join(directory, 'delay-list');
    fs.writeFileSync(delayFile, '');
    configure({ broken: server({ FIXTURE_LIST_MODE: 'error' }), stalled: server({ FIXTURE_DELAY_LIST: delayFile }) });
    for (const target of ['broken', 'stalled']) {
      const call = await run('call', target, 'echo', 'text=ok', '--timeout', '1', '--output-json');
      expect(call.code, call.stderr).toBe(0);
      expect(JSON.parse(call.stdout).structuredContent.text).toBe('ok');
    }
  }, 15000);
});
