import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from 'vitest';
import { useAppMenuSections, UseAppMenuSectionsParams } from '../../hooks/useAppMenuSections';
import { projectManager } from '../../services/projectManager';
import { documentStoreActions, useDocumentStore, useUiStore } from '../../stores';
import { selectIsAnyModalOpen, uiStoreActions } from '../../stores/useUiStore';
import { useProjectStore } from '../../stores/useProjectStore';
import type { DocumentTab } from '../../types/editor';
import type { ComicProject } from '../../types/project';
import { ExportPagesModal } from '../ExportPagesModal';
import { ModalHost, ModalHostProps } from '../ModalHost';
import { NewProjectModal } from '../NewProjectModal';
import { PagesPanel } from '../PagesPanel';
import { PrintGuidesOverlay } from '../PrintGuidesOverlay';

// Minimal DOM shim matching the repo's node-environment React test setup
class El extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: El | null = null;
  childNodes: Array<El | Text> = [];
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  value = '';
  checked = false;
  selected = false;

  constructor(
    tag: string,
    public ownerDocument: Doc
  ) {
    super();
    this.nodeName = this.tagName = tag.toUpperCase();
  }
  get options() {
    return this.all((e) => e.nodeName === 'OPTION');
  }
  get dataset() {
    return { pageIndex: this.getAttribute('data-page-index') };
  }
  appendChild<T extends El | Text>(child: T): T {
    return this.insertBefore(child, null);
  }
  insertBefore<T extends El | Text>(child: T, ref: El | Text | null): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, child);
    return child;
  }
  removeChild<T extends El | Text>(child: T): T {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  focus() {}
  select() {}
  closest() {
    return this;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 100, height: 100 };
  }
  get textContent(): string {
    return this.childNodes.map((c) => (c instanceof El ? c.textContent : c.nodeValue)).join('');
  }
  set textContent(text: string) {
    this.childNodes = text ? [new Text(text, this.ownerDocument)] : [];
  }
  all(match: (el: El) => boolean): El[] {
    return this.childNodes.flatMap((c) =>
      c instanceof El ? [...(match(c) ? [c] : []), ...c.all(match)] : []
    );
  }
  override dispatchEvent(event: Event): boolean {
    Object.defineProperty(event, 'target', { value: this, configurable: true });
    const path: EventTarget[] = [];
    for (let el: El | null = this; el; el = el.parentNode) path.push(el);
    for (const node of [...path, this.ownerDocument.defaultView]) {
      Object.defineProperty(event, 'currentTarget', { value: node, configurable: true });
      EventTarget.prototype.dispatchEvent.call(node, event);
      if (event.cancelBubble) break;
    }
    return !event.defaultPrevented;
  }
}

class Text {
  nodeType = 3;
  nodeName = '#text';
  parentNode: El | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: Doc
  ) {}
}

class Doc extends EventTarget {
  nodeType = 9;
  activeElement = null;
  body = new El('body', this);
  documentElement = this.body;
  elementFromPoint = (_x: number, _y: number): El | null => null;
  constructor(public defaultView: EventTarget) {
    super();
  }
  createElement(tag: string) {
    return new El(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new El(tag, this);
  }
  createTextNode(text: string) {
    return new Text(text, this);
  }
}

const GLOBALS = ['window', 'document', 'HTMLElement', 'HTMLButtonElement', 'HTMLIFrameElement'];
const globals = globalThis as unknown as Record<string, unknown>;
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const guides = { trimWidthMm: 127, trimHeightMm: 254, bleedMm: 2.54, innerWidthMm: 100, innerHeightMm: 200 };
const project = (count: number, patch: Partial<ComicProject> = {}): ComicProject => ({
  path: '/art/M/M.inkproj',
  title: 'M',
  layout: { facing: true, binding: 'right', startSide: 'right' },
  page: {
    width: 600,
    height: 1200,
    dpi: 100,
    colorMode: 'color',
    backgroundColor: '#ffffff',
    toneFrequency: 60,
    frameFolder: false,
    guides,
  },
  pages: Array.from({ length: count }, (_, i) => ({
    id: `p${i + 1}`,
    path: `/art/M/pages/p${i + 1}.ink`,
    missing: false,
  })),
  ...patch,
});
const tab = (pageId: string, isDirty = false) =>
  ({ id: `tab-${pageId}`, name: pageId, isDirty, sourcePath: `/art/M/pages/${pageId}.ink`, layers: [] }) as unknown as DocumentTab;

let saved: Record<string, unknown>;
let win: EventTarget;
let doc: Doc;
let container: El;
let root: Root;

beforeEach(() => {
  saved = Object.fromEntries(GLOBALS.map((name) => [name, globals[name]]));
  win = new EventTarget();
  doc = new Doc(win);
  class Button extends El {}
  Object.assign(win, { document: doc, HTMLIFrameElement: Button, navigator: {} });
  Object.assign(globals, {
    window: win,
    document: doc,
    HTMLElement: El,
    HTMLButtonElement: Button,
    HTMLIFrameElement: Button,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  container = doc.body.appendChild(doc.createElement('div'));
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  Object.assign(globals, saved);
  vi.restoreAllMocks();
  invoke.mockReset();
  useProjectStore.reset();
  useDocumentStore.reset();
  useUiStore.reset();
});

const render = (node: React.ReactNode) => act(async () => root.render(node));
const fire = (target: EventTarget, type: string, props: object = {}) =>
  act(async () => {
    target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), props));
  });
/** Finds a control by its label, title or text. */
const control = (name: string): El => {
  const found = container.all(
    (el) =>
      ['BUTTON', 'SELECT', 'DIV'].includes(el.nodeName) &&
      (el.getAttribute('title') === name ||
        el.getAttribute('aria-label') === name ||
        (el.nodeName === 'BUTTON' && el.textContent === name))
  );
  expect(found.length, name).toBeGreaterThan(0);
  return found[0];
};
const isDisabled = (name: string) => control(name).attributes.has('disabled');
const click = (name: string, props?: object) => fire(control(name), 'click', props);
const input = (label: string): El => {
  const id = container.all((el) => el.nodeName === 'LABEL' && el.textContent === label)[0].getAttribute('for');
  return container.all((el) => el.getAttribute('id') === id)[0];
};
const type = (el: El, value: string) => {
  el.value = value;
  // React loads without a window here and does not listen to text input, so its handler is called.
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
  const props = (el as unknown as Record<string, { onChange: (e: object) => void }>)[key];
  return act(async () => props.onChange({ target: el }));
};

describe('ExportPagesModal', () => {
  const onClose = vi.fn();
  let exportPages: MockInstance<typeof projectManager.exportPages>;

  const open = async (state: Parameters<typeof useProjectStore.setState>[0]) => {
    useProjectStore.setState(state);
    onClose.mockClear();
    exportPages = vi.spyOn(projectManager, 'exportPages').mockResolvedValue(true);
    await render(<ExportPagesModal onClose={onClose} />);
  };

  it('exports all pages as PNG files unless told otherwise', async () => {
    await open({ project: project(3), selectedPageIds: ['p2'] });
    await click('Export...');
    expect(exportPages).toHaveBeenCalledWith(['p1', 'p2', 'p3'], {
      container: 'images',
      image: 'png',
      quality: 0.9,
      crop: 'paper',
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('starts with a selection of several pages, in reading order', async () => {
    await open({ project: project(3), selectedPageIds: ['p3', 'p1'] });
    await click('PDF');
    await click('JPEG');
    await click('Trim and Bleed');
    await click('Export...');
    expect(exportPages).toHaveBeenCalledWith(['p1', 'p3'], {
      container: 'pdf',
      image: 'jpeg',
      quality: 0.9,
      crop: 'bleed',
    });
  });

  it('exports a typed page range and refuses a wrong one', async () => {
    await open({ project: project(5) });
    expect(isDisabled('Selected (0)')).toBe(true);
    await click('Range');
    const range = input('Page Range');
    expect(range.value).toBe('1-5');
    await type(range, '4-9');
    expect(isDisabled('Export...')).toBe(true);
    expect(container.textContent).toContain('Enter pages from 1 to 5');
    await fire(win, 'keydown', { key: 'Enter' });
    expect(exportPages).not.toHaveBeenCalled();

    await type(range, '2, 4-5');
    await fire(win, 'keydown', { key: 'Enter' });
    expect(exportPages.mock.calls[0][0]).toEqual(['p2', 'p4', 'p5']);
  });

  it('leaves the keyboard to the message after a failed export', async () => {
    await open({ project: project(2) });
    await act(async () => void uiStoreActions.alertDialog({ title: 'Failed', message: 'disk full' }));
    await fire(win, 'keydown', { key: 'Enter' });
    await fire(win, 'keydown', { key: 'Escape' });
    expect(exportPages).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => uiStoreActions.resolveAppDialog(true));
    await fire(win, 'keydown', { key: 'Enter' });
    expect(exportPages).toHaveBeenCalledOnce();
  });

  it('names a missing page before the export starts', async () => {
    const withMissing = project(3);
    withMissing.pages[1].missing = true;
    await open({ project: withMissing });
    expect(container.textContent).toContain('The file of page 2 is missing.');
    expect(isDisabled('Export...')).toBe(true);
  });

  it('offers a crop only when the project has print guides', async () => {
    const base = project(1);
    await open({ project: { ...base, page: { ...base.page, guides: null } } });
    expect(container.textContent).not.toContain('Trim Size');
  });

  it('shows progress, stays open while exporting and can cancel', async () => {
    await open({ project: project(4) });
    let finish: (ok: boolean) => void = () => {};
    exportPages.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const cancelExport = vi.spyOn(projectManager, 'cancelExport').mockImplementation(() => {});
    await click('Export...');
    // The save dialog is open: nothing to cancel yet.
    expect(isDisabled('Cancel')).toBe(true);

    await act(async () => useProjectStore.setState({ exportProgress: { done: 1, total: 4 } }));
    expect(container.textContent).toContain('Exported 1 of 4 pages');
    await fire(win, 'keydown', { key: 'Escape' });
    await fire(container.all((el) => el.getAttribute('role') === 'dialog')[0], 'click');
    expect(onClose).not.toHaveBeenCalled();

    await click('Cancel');
    expect(cancelExport).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Canceling...');
    expect(isDisabled('Cancel')).toBe(true);

    await act(async () => {
      useProjectStore.setState({ exportProgress: null });
      finish(false);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(isDisabled('Export...')).toBe(false);
    await fire(win, 'keydown', { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('export entry points', () => {
  it('opens the dialog from the File menu when a project is open', async () => {
    const entry = () => {
      const file = sections.find((s) => s.items.some((i) => i.id === 'file-export-pages'))!;
      return file.items.find((i) => i.id === 'file-export-pages')!;
    };
    let sections: ReturnType<typeof useAppMenuSections> = [];
    const Probe = () => {
      sections = useAppMenuSections({
        selectedLayerIds: [],
        layers: [],
        softProofSettings: {},
      } as unknown as UseAppMenuSectionsParams);
      return null;
    };
    await render(<Probe />);
    expect(entry().disabled).toBe(true);
    await act(async () => useProjectStore.setState({ project: project(1) }));
    expect(entry().disabled).toBe(false);
    await act(async () => entry().onClick?.());
    expect(useUiStore.getState().isExportPagesModalOpen).toBe(true);
    // The canvas has to make room for the dialog.
    expect(selectIsAnyModalOpen(useUiStore.getState(), false, false)).toBe(true);
  });

  it('shows the dialog from the Pages panel button and closes it again', async () => {
    useProjectStore.setState({ project: project(2) });
    await render(
      <>
        <PagesPanel onOpenFile={() => {}} />
        <ModalHost {...({ layers: [] } as unknown as ModalHostProps)} />
      </>
    );
    await click('Export Pages...');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain('Whole Paper');
    });
    await click('Cancel');
    expect(useUiStore.getState().isExportPagesModalOpen).toBe(false);
    expect(container.textContent).not.toContain('Whole Paper');
  });
});

describe('NewProjectModal', () => {
  it('creates a project with the edited settings', async () => {
    const create = vi.spyOn(projectManager, 'create').mockResolvedValue(true);
    const onClose = vi.fn();
    await render(<NewProjectModal onClose={onClose} />);
    await type(input('Project Name'), ' Neko ');
    await type(input('Pages'), '8');
    await click('300');
    await click('Grayscale');
    await click('Create Project...');
    expect(create).toHaveBeenCalledWith({
      name: 'Neko',
      layout: { facing: true, binding: 'right', startSide: 'left' },
      page: expect.objectContaining({ width: 3035, height: 4299, dpi: 300, colorMode: 'grayscale' }),
      pageCount: 8,
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('refuses values that do not work and says why', async () => {
    const create = vi.spyOn(projectManager, 'create');
    await render(<NewProjectModal onClose={() => {}} />);
    const attempts: Array<[string, string, string]> = [
      ['Pages', '0', 'Enter 1 to 500 pages.'],
      ['Tone (LPI)', '5', 'Enter a tone frequency'],
      ['Trim Width (mm)', '900', 'The inner frame has to fit'],
      ['Project Name', ' ', 'Enter a project name.'],
    ];
    for (const [label, value, message] of attempts) {
      const before = input(label).value;
      await type(input(label), value);
      expect(container.textContent).toContain(message);
      await fire(win, 'keydown', { key: 'Enter' });
      await type(input(label), before);
    }
    expect(create).not.toHaveBeenCalled();
  });
});

describe('PagesPanel', () => {
  const show = async (count = 4) => {
    useProjectStore.setState({ project: project(count), previews: { p1: 'data:p1' } });
    await render(<PagesPanel onOpenFile={() => {}} />);
  };
  const selected = () => useProjectStore.getState().selectedPageIds;

  it('lays out pairs for right binding and marks open and unsaved pages', async () => {
    documentStoreActions.commitDocumentState({
      documents: [tab('p1'), tab('p2', true)],
      activeDocumentId: 'tab-p1',
    });
    await show();
    const cells = container.all((el) => el.getAttribute('role') === 'option');
    expect(cells.map((el) => el.getAttribute('aria-label'))).toEqual(['Page 2', 'Page 1', 'Page 4', 'Page 3']);
    expect(cells.map((el) => el.textContent)).toEqual(['2 *', '1', '4', '3']);
    expect(isDisabled('Previous Page')).toBe(true);
    expect(isDisabled('Next Page')).toBe(false);
  });

  it('selects with click, Ctrl and Shift, and opens with a double click', async () => {
    const openPage = vi.spyOn(projectManager, 'openPage').mockResolvedValue();
    await show();
    await click('Page 2');
    await click('Page 4', { ctrlKey: true });
    expect(selected()).toEqual(['p2', 'p4']);
    await click('Page 2');
    await click('Page 4', { shiftKey: true });
    expect(selected()).toEqual(['p2', 'p3', 'p4']);
    await fire(control('Page 3'), 'dblclick');
    expect(openPage).toHaveBeenCalledWith('p3');
  });

  it('adds behind the selection and removes or duplicates it', async () => {
    const add = vi.spyOn(projectManager, 'addPages').mockResolvedValue(true);
    const duplicate = vi.spyOn(projectManager, 'duplicatePages').mockResolvedValue(true);
    const remove = vi.spyOn(projectManager, 'removePages').mockResolvedValue(true);
    await show();
    expect(isDisabled('Remove Pages')).toBe(true);
    await click('Page 2');
    await click('Add Page');
    await click('Duplicate Pages');
    await click('Remove Pages');
    expect(add).toHaveBeenCalledWith(1, 2);
    expect(duplicate).toHaveBeenCalledWith(['p2']);
    expect(remove).toHaveBeenCalledWith(['p2']);
  });

  it('moves a page by dragging and does not select it by the way', async () => {
    const reorder = vi.spyOn(projectManager, 'reorderPages').mockResolvedValue(true);
    await show();
    await fire(control('Page 1'), 'pointerdown', { button: 0, clientX: 50, clientY: 50 });
    doc.elementFromPoint = () => control('Page 3');
    // The left half of a cell is its far side when pages run right to left.
    await fire(win, 'pointermove', { clientX: 10, clientY: 50 });
    await fire(win, 'pointerup');
    expect(reorder).toHaveBeenCalledWith(['p2', 'p3', 'p1', 'p4']);
    await click('Page 1');
    expect(selected()).toEqual([]);
  });

  it('changes the binding', async () => {
    const setLayout = vi.spyOn(projectManager, 'setLayout').mockResolvedValue(true);
    await show();
    const binding = control('Binding');
    binding.value = 'left';
    await fire(binding, 'change');
    expect(setLayout).toHaveBeenCalledWith({ facing: true, binding: 'left', startSide: 'right' });
  });
});

describe('PrintGuidesOverlay', () => {
  const overlay = (
    <PrintGuidesOverlay
      dimensions={{ width: 600, height: 1200, dpi: 100 }}
      livePan={{ x: 0, y: 0 }}
      liveZoom={1}
      liveRotation={0}
      liveFlipX={false}
      liveFlipY={false}
    />
  );
  const boxes = () =>
    container
      .all((el) => el.nodeName === 'RECT')
      .map((el) => ['x', 'y', 'width', 'height'].map((k) => Math.round(Number(el.getAttribute(k)))));

  it('draws bleed, trim and inner frame around the center of a project page', async () => {
    useProjectStore.setState({ project: project(1) });
    documentStoreActions.commitDocumentState({ documents: [tab('p1')], activeDocumentId: 'tab-p1' });
    await render(overlay);
    expect(boxes().slice(0, 2)).toEqual([
      [40, 90, 520, 1020],
      [50, 100, 500, 1000],
    ]);
    expect(boxes()).toHaveLength(3);
    await act(async () => useProjectStore.setState({ showPrintGuides: false }));
    expect(boxes()).toEqual([]);
  });

  it('stays away from documents outside the project', async () => {
    useProjectStore.setState({ project: project(1) });
    documentStoreActions.commitDocumentState({ documents: [tab('other')], activeDocumentId: 'tab-other' });
    await render(overlay);
    expect(boxes()).toEqual([]);
  });
});
