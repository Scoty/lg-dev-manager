import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockTv, type MockTv } from '@lgdm/mock-tv';
import type { CmdLog, DeviceTarget } from '@lgdm/protocol';
import { RpcError } from './rpc/errors.js';
import { LoggedSsh } from './ssh/logged.js';
import { SshPool } from './ssh/pool.js';

const pool = new SshPool(1000);
let tv: MockTv;
const rooted = (): DeviceTarget => ({ host: tv.host, port: tv.sshPort, username: 'root', auth: { kind: 'password', password: 'alpine' } });

beforeAll(async () => {
  tv = await startMockTv({ username: 'root', password: 'alpine', hbchannel: true });
});
afterAll(async () => {
  pool.close();
  await tv.close();
});

describe('commands the TV turns away before they start', () => {
  it('sends a command again when the TV refuses its channel', async () => {
    tv.state.refuse.sessions = 2;
    const res = await pool.exec(rooted(), 'echo hello');
    expect(res).toMatchObject({ stdout: 'hello\n', exitCode: 0 });
    expect(tv.state.refuse.sessions).toBe(0);
  });

  it('sends a command again when the TV refuses to run it on an open channel', async () => {
    tv.state.refuse.execs = 1;
    const res = await pool.exec(rooted(), 'echo again');
    expect(res).toMatchObject({ stdout: 'again\n', exitCode: 0 });
    expect(tv.state.refuse.execs).toBe(0);
  });

  it('retires the connection a refused exec request left a session open on, once the command is done', async () => {
    await pool.exec(rooted(), 'true'); // a pooled connection to start from
    const entries = (pool as unknown as { entries: Map<string, { client: import('ssh2').Client }> }).entries;
    const before = [...entries.values()].find(Boolean)!.client;
    const ended = new Promise<void>((resolve) => before.once('close', () => resolve()));
    tv.state.refuse.execs = 2;
    expect(await pool.exec(rooted(), 'echo retired')).toMatchObject({ stdout: 'retired\n', exitCode: 0 });
    // The command still ran (on that connection), which is out of the pool straight away (not after the idle time)…
    expect([...entries.values()].some((e) => e.client === before)).toBe(false);
    // … and ends, taking the sessions ssh2 left open.
    await ended;
    // The next command gets a new connection.
    expect(await pool.exec(rooted(), 'echo fresh')).toMatchObject({ stdout: 'fresh\n' });
  });

  it('gives up after a few tries, and says why', async () => {
    tv.state.refuse.sessions = 10;
    const err = await pool.exec(rooted(), 'echo never').catch((e: unknown) => e);
    tv.state.refuse.sessions = 0;
    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({ code: 'command_failed', message: 'The TV did not accept the command.' });
    expect((err as RpcError).detail).toMatch(/^\(SSH\) Channel open failure/);
  });

  it('gives up sooner when the command would time out first', async () => {
    tv.state.refuse.sessions = 10;
    const started = Date.now();
    const err = await pool.exec(rooted(), 'echo late', { timeoutMs: 1_000 }).catch((e: unknown) => e);
    tv.state.refuse.sessions = 0;
    expect(err).toMatchObject({ code: 'command_failed' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('starts long-lived commands again too', async () => {
    tv.state.refuse.sessions = 1;
    const ch = await pool.open(rooted(), 'echo stream');
    const out = await new Promise<string>((resolve) => {
      let text = '';
      ch.stream.on('data', (c: Buffer) => (text += c.toString()));
      ch.stream.on('close', () => resolve(text));
    });
    ch.close();
    expect(out).toBe('stream\n');
  });

  it("puts ssh2's reason in the console line of a refused command", async () => {
    const logs: CmdLog[] = [];
    const logged = new LoggedSsh(pool, (e) => logs.push(e));
    tv.state.refuse.sessions = 10;
    await logged.exec(rooted(), 'echo logged', { timeoutMs: 500 }).catch(() => {});
    tv.state.refuse.sessions = 0;
    const end = logs.find((l) => l.phase === 'end');
    expect(end?.error).toMatch(/^The TV did not accept the command\. \(\(SSH\) Channel open failure/);
  });
});
