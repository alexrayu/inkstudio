import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { notePenActivity, resetPenActivity } from '../../utils/penActivity';
import { LinuxWindowIntegration } from '../LinuxWindowIntegration';

const runtime = vi.hoisted(() => ({ linux: true }));

vi.mock('../../utils/interfaceScale', () => ({
  ensureLinuxDisplayScaleSync: vi.fn(),
  getActiveNativeWebviewZoom: () => 1,
  INTERFACE_SCALE_APPLIED_EVENT: 'scale',
  isMacWkWebViewRuntime: () => false,
  isWebKitGtkRuntime: () => runtime.linux,
}));
vi.mock('../../utils/nativeCanvasPointerDown', () => ({
  installNativeCanvasPointerDownBridge: () => () => {},
}));
vi.mock('../../utils/webkitTouchPointers', () => ({ installWebKitTouchPointers: () => () => {} }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));

/** Whether a native drag that starts with the pen down is stopped, mounted and after unmount. */
function dragsStopped(): boolean[] {
  const document = Object.assign(new EventTarget(), { nodeType: 9 });
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    ownerDocument: document,
  });
  const isStopped = () => !window.dispatchEvent(new Event('dragstart', { cancelable: true }));
  const root = createRoot(container as unknown as Element);
  act(() => root.render(<LinuxWindowIntegration />));
  notePenActivity('down', 'native');
  const mounted = isStopped();
  act(() => root.unmount());
  return [mounted, isStopped()];
}

describe('native drags with the pen', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetPenActivity();
  });

  it('are stopped on Linux only', () => {
    runtime.linux = true;
    expect(dragsStopped()).toEqual([true, false]);
    runtime.linux = false;
    expect(dragsStopped()).toEqual([false, false]);
  });
});
