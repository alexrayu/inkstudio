import { encodeTransportFrames } from '../../services/collabTransport';
import {
  computeP2pAuthProof,
  computeRoomAuthKey,
  extractDtlsFingerprint,
  P2P_AUTH_MESSAGE_TYPE,
} from '../../services/webrtcSignaling';

// Shared P2P join-proof fixtures for tests that drive WebRtcHostHub with fake peer connections.
export const TEST_ROOM_AUTH_KEY = computeRoomAuthKey('INK-0000', 'TEST00');

const fp = (byte: string) => Array.from({ length: 32 }, () => byte).join(':');
export const OFFER_FP_LINE = `a=fingerprint:sha-256 ${fp('0A')}\r\n`;
export const ANSWER_FP_LINE = `a=fingerprint:sha-256 ${fp('0B')}\r\n`;

/** The P2P_AUTH message a guest sends when both sides use the fixture fingerprints. */
const TEST_P2P_AUTH_TEXT = JSON.stringify({
  type: P2P_AUTH_MESSAGE_TYPE,
  proof: computeP2pAuthProof(
    TEST_ROOM_AUTH_KEY,
    extractDtlsFingerprint(OFFER_FP_LINE)!,
    extractDtlsFingerprint(ANSWER_FP_LINE)!
  ),
});

/** Feeds the fixture join proof into a host-side fake DataChannel, as a guest would send it. */
export function sendTestP2pAuth(dc: {
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null;
}): void {
  for (const f of encodeTransportFrames('text', TEST_P2P_AUTH_TEXT, 0x7fff_0000)) {
    dc.onmessage?.({ data: f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer });
  }
}
