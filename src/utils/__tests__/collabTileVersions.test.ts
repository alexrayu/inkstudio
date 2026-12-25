import { afterEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ tracked: [] as unknown[], shadow: [] as unknown[] }));
vi.mock('../nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  nativeCollabShadow: async (op: string, args: unknown) => {
    native.shadow.push([op, args]);
    return [];
  },
  nativeCollabEncodeTiles: async (...args: unknown[]) => {
    native.tracked.push(args[4]);
    // [token][base] + 14-byte tile header + solid colour
    const pkt = new Uint8Array(8 + 14 + 4);
    const v = new DataView(pkt.buffer);
    v.setUint32(0, 77, true);
    v.setUint32(4, 5, true);
    v.setUint8(16, 4);
    v.setUint8(21, 3);
    return Object.assign([pkt], { versioned: true });
  },
}));

import { WebRtcHostHub } from '../../services/webrtcHostHub';
import { multiplayerService } from '../../services/multiplayerService';
import type { ICollabTransport } from '../../services/collabTransport';
import type { MultiplayerMessage } from '../../types/multiplayer';

const TILE = 0x04;
const VERSIONED = 0x10;
const VERDICT = 0x11;

function tile(value: number, token: number, base: number): Uint8Array {
  const lid = new TextEncoder().encode('l1');
  const out = new Uint8Array(11 + 8 + 2 + lid.length + 14 + 4);
  const v = new DataView(out.buffer);
  out.set([0x49, 0x4e, VERSIONED]);
  v.setUint32(7, out.length - 11, true);
  v.setUint32(11, token, true);
  v.setUint32(15, base, true);
  v.setUint16(19, lid.length, true);
  out.set(lid, 21);
  const t = 21 + lid.length;
  v.setUint8(t + 8, 4);
  v.setUint32(t + 9, 1, true);
  v.setUint8(t + 13, 3);
  out.set([value, 0, 0, 255], t + 14);
  return out;
}

function makeRoom() {
  const signaling = {
    connect: async () => {},
    publish: () => {},
    onMessage: () => () => {},
    close: () => {},
  };
  const hub = new WebRtcHostHub({
    roomHash: 'r',
    roomAuthKey: 'k',
    hostPeerId: 'host',
    signalingClient: signaling as never,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inner = hub as any;
  inner.open = true;
  const guest = { appPeerId: 'g', signalingPeerId: 's', joined: true, role: 'editor', live: true };
  const toGuest: Uint8Array[] = [];
  const toHost: Uint8Array[] = [];
  const relayed: Uint8Array[] = [];
  inner.sendBinaryToGuest = (_g: unknown, d: Uint8Array) => toGuest.push(d);
  inner.broadcastBinary = (d: Uint8Array) => relayed.push(d.slice());
  hub.onBinaryMessage((d) => toHost.push(new Uint8Array(d)));
  return {
    hub,
    relayed,
    toHost,
    fromGuest: (p: Uint8Array) => inner.handleGuestBinaryMessage(guest, p.buffer),
    guestText: (o: object) => inner.noteStructuralChange(o, ++inner.seq, 'g') as Uint8Array | null,
    guestVerdict: () => verdict(toGuest.pop()),
    hostVerdict: () => verdict(toHost.pop()),
  };
}

function verdict(p: Uint8Array | undefined): { token: number; version: number } {
  expect(p?.[2]).toBe(VERDICT);
  const v = new DataView(p!.buffer, p!.byteOffset, p!.byteLength);
  return { token: v.getUint32(11, true), version: v.getUint32(15, true) };
}

describe('P2P host hub: versioned tiles', () => {
  it('relays a current tile as a plain one and refuses a tile built on an outdated version', () => {
    const r = makeRoom();
    r.hub.sendBinary(tile(1, 11, 0));
    const first = r.hostVerdict();
    expect(first.token).toBe(11);
    expect(first.version).toBeGreaterThan(0);
    expect(r.relayed).toHaveLength(1);
    expect(r.relayed[0][2]).toBe(TILE);

    // The guest drew without having seen the host's tile: nobody may receive it.
    r.fromGuest(tile(2, 21, 0));
    expect(r.guestVerdict()).toEqual({ token: 21, version: 0 });
    expect(r.relayed).toHaveLength(1);
    expect(r.toHost).toHaveLength(0);

    r.fromGuest(tile(3, 22, first.version));
    const second = r.guestVerdict();
    expect(second.version).toBeGreaterThan(first.version);
    expect(r.toHost.pop()?.[2]).toBe(TILE);

    r.hub.sendBinary(tile(4, 12, first.version));
    expect(r.hostVerdict()).toEqual({ token: 12, version: 0 });
    // Own tiles build on each other without waiting for verdicts.
    r.fromGuest(tile(5, 23, first.version));
    expect(r.guestVerdict().version).toBeGreaterThan(second.version);
  });

  it('a clear or resize outdates what others built before it', () => {
    const r = makeRoom();
    r.hub.sendBinary(tile(1, 1, 0));
    const v = r.hostVerdict().version;
    const cleared = verdict(r.guestText({ type: 'LAYER_CLEAR', layerId: 'l1', token: 7 })!);
    expect(cleared.token).toBe(7);
    r.hub.sendBinary(tile(2, 2, v));
    expect(r.hostVerdict().version).toBe(0);
    r.hub.sendBinary(tile(2, 3, cleared.version));
    expect(r.hostVerdict().version).toBeGreaterThan(cleared.version);
    r.guestText({ type: 'CANVAS_RESIZE' });
    r.hub.sendBinary(tile(2, 4, cleared.version + 1));
    expect(r.hostVerdict().version).toBe(0);
  });
});

describe('multiplayerService: versioned tiles', () => {
  afterEach(() => {
    multiplayerService.setTileVersioning(false);
    multiplayerService.disconnect();
  });

  it('names the version of every room tile, not of snapshot tiles, and decodes the verdict', async () => {
    const sent: Uint8Array[] = [];
    const texts: string[] = [];
    let receive: (d: ArrayBuffer) => void = () => {};
    const transport = {
      kind: 'webrtc-guest',
      isOpen: () => true,
      sendText: (t: string) => texts.push(t),
      sendBinary: (d: Uint8Array) => sent.push(new Uint8Array(d)),
      sendBinaryTo: () => {},
      getBufferedAmount: () => 0,
      onTextMessage: () => () => {},
      onBinaryMessage: (h: typeof receive) => {
        receive = h;
        return () => {};
      },
      onClose: () => () => {},
      onError: () => () => {},
      close: () => {},
    } as unknown as ICollabTransport;
    multiplayerService.attachTransport(
      transport,
      { id: 'g', name: 'G', color: '#fff', isHost: false, role: 'editor' },
      { sendJoinRequest: false }
    );
    multiplayerService.setLocalRole('editor');
    multiplayerService.setTileVersioning(true);

    multiplayerService.streamNativeLayerTiles('l1');
    await vi.waitFor(() => expect(sent.some((p) => p[2] === VERSIONED)).toBe(true));
    const p = sent.find((x) => x[2] === VERSIONED)!;
    const v = new DataView(p.buffer);
    expect([v.getUint32(11, true), v.getUint32(15, true)]).toEqual([77, 5]);
    expect(v.getUint32(7, true)).toBe(p.length - 11);
    multiplayerService.streamNativeLayerTiles('l1', { targetPeerId: 'other' });
    await vi.waitFor(() => expect(native.tracked).toEqual([true, false]));

    // A clear asks for its version, and the engine knows the token before the answer comes.
    multiplayerService.sendLayerClear('l1');
    await vi.waitFor(() => expect(texts.some((t) => t.includes('LAYER_CLEAR'))).toBe(true));
    const token = JSON.parse(texts.find((t) => t.includes('LAYER_CLEAR'))!).token;
    expect(native.shadow).toContainEqual(['clear', { layerId: 'l1', version: token }]);

    const got: MultiplayerMessage[] = [];
    const off = multiplayerService.onMessage((m) => got.push(m));
    const r = makeRoom();
    r.hub.sendBinary(tile(1, 77, 0));
    receive(r.toHost.pop()!.slice().buffer);
    off();
    expect(got).toMatchObject([
      { type: 'TILE_VERDICT', layerId: 'l1', token: 77, version: 1, tileX: 0, tileY: 0, wholeLayer: false },
    ]);
  });
});
