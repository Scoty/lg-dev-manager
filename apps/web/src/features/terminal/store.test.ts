import { describe, expect, it, vi } from 'vitest';
import type { DeviceTarget } from '@lgdm/protocol';
import { BridgeError, type BridgeClient } from '../../bridge/client';
import { terminals } from './store';

// These tabs have no PTY, so no xterm is drawn (jsdom has no canvas).
vi.mock('@xterm/xterm', () => ({ Terminal: class {} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));

const device: DeviceTarget = { host: '192.0.2.10', port: 22, username: 'root', auth: { kind: 'password', password: 'alpine' } };

/** A bridge connection whose shell.open answers when the test says. */
function fakeClient() {
  const opens: { resolve: (r: unknown) => void; reject: (e: Error) => void }[] = [];
  let shells = 0;
  const client = {
    on: () => () => {},
    call: (method: string) => {
      if (method !== 'shell.open') return Promise.resolve({});
      return new Promise((resolve, reject) => opens.push({ resolve, reject }));
    },
  } as unknown as BridgeClient;
  const answer = () => opens.shift()!.resolve({ shellId: `shell-${++shells}`, pty: false, title: 'root@tv' });
  const drop = () => {
    for (const o of opens.splice(0)) o.reject(new BridgeError('disconnected', 'Connection to the bridge was lost.'));
  };
  return { client, opens, answer, drop };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('terminal tabs and a lost bridge connection', () => {
  it('starts a tab that was still connecting again when the bridge is back', async () => {
    const first = fakeClient();
    terminals.connectionChanged(first.client);
    const opening = terminals.open(first.client, { deviceId: 'tv', deviceName: 'TV', device, rows: 24, cols: 80, pty: false });
    await settle();
    const tab = terminals.list.at(-1)!;
    expect(tab.state).toBe('connecting');

    // The connection drops: its pending call fails before the page hears about the new connection.
    first.drop();
    await opening;
    expect(tab.state).toBe('disconnected');
    expect(tab.bridgeLost).toBe(true);
    terminals.connectionChanged(null);

    const second = fakeClient();
    terminals.connectionChanged(second.client);
    await settle();
    expect(second.opens).toHaveLength(1);
    second.answer();
    await settle();
    expect(tab.state).toBe('open');
    expect(tab.shellId).toBe('shell-1');
    terminals.close(tab.key);
  });

  it('keeps the new shell when the old connection’s answer comes in late', async () => {
    const first = fakeClient();
    terminals.connectionChanged(first.client);
    const opening = terminals.open(first.client, { deviceId: 'tv', deviceName: 'TV', device, rows: 24, cols: 80, pty: false });
    await settle();
    const tab = terminals.list.at(-1)!;

    // The page hears of the drop and of a new connection before the old call has failed.
    terminals.connectionChanged(null);
    const second = fakeClient();
    terminals.connectionChanged(second.client);
    await settle();
    second.answer();
    await settle();
    expect(tab.state).toBe('open');
    first.drop();
    await opening;
    expect(tab.state).toBe('open');
    expect(tab.shellId).toBe('shell-1');
    terminals.close(tab.key);
  });
});
