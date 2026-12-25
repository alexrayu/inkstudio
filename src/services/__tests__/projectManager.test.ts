import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentTab } from '../../types/editor';
import type { ComicProject, NewProjectOptions } from '../../types/project';
import { documentStoreActions, uiStoreActions, useDocumentStore, useUiStore } from '../../stores';
import { useProjectStore } from '../../stores/useProjectStore';
import { projectManager } from '../projectManager';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../../utils/recentDocumentsManager', () => ({ saveRecentDocument: vi.fn(async () => {}) }));

const page = {
  width: 100,
  height: 200,
  dpi: 72,
  colorMode: 'color',
  backgroundColor: '#ffffff',
  toneFrequency: 60,
  frameFolder: false,
  guides: null,
} as const;
const layout = { facing: true, binding: 'left', startSide: 'right' } as const;
const project = (...ids: string[]): ComicProject => ({
  path: '/art/M/M.inkproj',
  title: 'M',
  layout,
  page,
  pages: ids.map((id) => ({ id, path: `/art/M/pages/${id}.ink`, missing: false })),
});
const tab = (id: string, pageId: string, isDirty = false) =>
  ({ id, name: pageId, isDirty, sourcePath: `/art/M/pages/${pageId}.ink`, layers: [] }) as unknown as DocumentTab;

/** Backend answers by command. Previews are always available. */
let answers: Record<string, unknown>;
const host = {
  openFilePaths: vi.fn(async () => {}),
  forceCloseDocument: vi.fn(),
  saveDocument: vi.fn(async (): Promise<'saved' | 'canceled' | 'error'> => 'saved'),
};
const commands = () => invoke.mock.calls.map(([name]) => name as string);
let unbind: () => void;

beforeEach(() => {
  answers = {};
  invoke.mockImplementation(async (name: string, args: { ids: string[] }) => {
    if (name === 'project_page_previews') return args.ids.map((id) => ({ id, dataUrl: `data:${id}` }));
    const answer = answers[name];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  unbind = projectManager.bindHost(host);
});

afterEach(() => {
  unbind();
  vi.clearAllMocks();
  useProjectStore.reset();
  useDocumentStore.reset();
  useUiStore.reset();
});

describe('projectManager', () => {
  const options: NewProjectOptions = { name: 'M', layout, page, pageCount: 2 };

  it('creates a project at the chosen place and opens page 1', async () => {
    answers.native_pick_save_path = { canceled: false, path: '/art/M.inkproj', directory: '/art' };
    answers.project_create = project('a', 'b');
    expect(await projectManager.create(options)).toBe(true);
    expect(invoke).toHaveBeenCalledWith('project_create', {
      path: '/art/M.inkproj',
      layout,
      page,
      pageCount: 2,
    });
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/a.ink']);
    expect(useUiStore.getState().isLoadingFile).toBe(false);
  });

  it('creates nothing when the save dialog is canceled', async () => {
    answers.native_pick_save_path = { canceled: true };
    expect(await projectManager.create(options)).toBe(false);
    expect(commands()).not.toContain('project_create');
    expect(useProjectStore.getState().project).toBeNull();
  });

  it('opens a project without changing the open documents', async () => {
    documentStoreActions.setDocuments([tab('d', 'other')]);
    answers.project_open = project('a', 'b');
    await projectManager.open('/art/M/M.inkproj');
    expect(host.openFilePaths).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(useProjectStore.getState().previews).toEqual({ a: 'data:a', b: 'data:b' })
    );
  });

  it('steps through the pages and stops at both ends', async () => {
    answers.project_open = project('a', 'b');
    documentStoreActions.commitDocumentState({ documents: [tab('d', 'a')], activeDocumentId: 'd' });
    await projectManager.open('/art/M/M.inkproj');
    await projectManager.stepPage(-1);
    expect(host.openFilePaths).not.toHaveBeenCalled();
    await projectManager.stepPage(1);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/b.ink']);
  });

  it('steps over pages whose file is missing', async () => {
    const book = project('a', 'b', 'c');
    book.pages[1].missing = true;
    answers.project_open = book;
    documentStoreActions.commitDocumentState({ documents: [tab('d', 'a')], activeDocumentId: 'd' });
    await projectManager.open('/art/M/M.inkproj');
    await projectManager.stepPage(1);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/c.ink']);
  });

  it('saves unsaved pages before duplicating and stops if that fails', async () => {
    useProjectStore.setState({ project: project('a', 'b') });
    documentStoreActions.setDocuments([tab('d', 'a', true)]);
    host.saveDocument.mockResolvedValueOnce('canceled');
    await projectManager.duplicatePages(['a']);
    expect(commands()).not.toContain('project_duplicate_pages');

    answers.project_duplicate_pages = project('a', 'c', 'b');
    await projectManager.duplicatePages(['a']);
    expect(host.saveDocument).toHaveBeenCalledWith('d');
    expect(useProjectStore.getState().project?.pages).toHaveLength(3);
  });

  it('closes tabs of removed pages only after the removal worked', async () => {
    useProjectStore.setState({ project: project('a', 'b'), selectedPageIds: ['a'] });
    documentStoreActions.setDocuments([tab('d', 'a'), tab('e', 'b')]);
    const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(true);

    answers.project_remove_pages = new Error('disk full');
    expect(await projectManager.removePages(['a'])).toBe(false);
    expect(host.forceCloseDocument).not.toHaveBeenCalled();

    answers.project_remove_pages = project('b');
    expect(await projectManager.removePages(['a'])).toBe(true);
    expect(host.forceCloseDocument.mock.calls).toEqual([['d']]);
    expect(useProjectStore.getState().selectedPageIds).toEqual([]);
    confirm.mockRestore();
  });

  it('does not remove every page', async () => {
    useProjectStore.setState({ project: project('a', 'b') });
    expect(await projectManager.removePages(['a', 'b'])).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('reloads the preview when a page is saved', async () => {
    useProjectStore.setState({ project: project('a', 'b'), previews: { a: 'old', b: 'old' } });
    documentStoreActions.setDocuments([tab('d', 'a', true)]);
    documentStoreActions.setDocuments([tab('d', 'a', false)]);
    await vi.waitFor(() =>
      expect(useProjectStore.getState().previews).toEqual({ a: 'data:a', b: 'old' })
    );
  });

  it('combines two pages, closes their tabs and opens the spread', async () => {
    const before = project('a', 'b', 'c');
    useProjectStore.setState({ project: before });
    documentStoreActions.commitDocumentState({
      documents: [tab('d', 'a', true), tab('e', 'c')],
      activeDocumentId: 'd',
    });
    const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(true);
    const pair = [before.pages[0], before.pages[1]] as const;

    host.saveDocument.mockResolvedValueOnce('canceled');
    expect(await projectManager.combinePages(pair)).toBe(false);
    expect(commands()).not.toContain('project_combine_pages');

    answers.project_combine_pages = new Error('disk full');
    expect(await projectManager.combinePages(pair)).toBe(false);
    expect(host.forceCloseDocument).not.toHaveBeenCalled();
    expect(host.openFilePaths).not.toHaveBeenCalled();

    answers.project_combine_pages = project('s', 'c');
    expect(await projectManager.combinePages(pair)).toBe(true);
    expect(invoke).toHaveBeenCalledWith('project_combine_pages', { path: before.path, firstId: 'a' });
    expect(host.forceCloseDocument.mock.calls).toEqual([['d']]);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/s.ink']);
    expect(useUiStore.getState().isLoadingFile).toBe(false);
    confirm.mockRestore();
  });

  it('opens only the changed pages again after new settings', async () => {
    useProjectStore.setState({
      project: project('a', 'b'),
      previews: { a: 'old', b: 'old' },
    });
    documentStoreActions.commitDocumentState({
      documents: [tab('d', 'a'), tab('e', 'b')],
      activeDocumentId: 'd',
    });
    const after = project('a', 'b');
    after.pages[0].path = '/art/M/pages/new.ink';
    answers.project_set_settings = after;
    expect(await projectManager.setSettings(layout, page)).toBe(true);
    expect(host.forceCloseDocument.mock.calls).toEqual([['d']]);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/new.ink']);
    await vi.waitFor(() =>
      expect(useProjectStore.getState().previews).toEqual({ a: 'data:a', b: 'old' })
    );
  });
});
