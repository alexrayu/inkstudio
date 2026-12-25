import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Trash2 } from 'lucide-react';
import {
  scene3DBridge,
  selectHasOpenDocument,
  uiStoreActions,
  useDocumentStore,
  type Load3DModelOptions,
} from '../stores';
import {
  addModel3D,
  deleteModel3D,
  getModel3DFile,
  markLibraryFile,
  MODEL_3D_ACCEPT,
  useModel3DLibrary,
} from '../services/model3DLibrary';
import { BUILTIN_MATERIALS_3D, modelAssetUrl, type Material3DCategory } from '../utils/materials3D';
import { resolveDropZoneAtPoint } from '../utils/fileDropImport';
import type { Primitive3DType } from '../utils/primitives3D';
import { whenStageReady } from '../utils/stage3D';
import { Primitive3DIcon } from './Primitive3DIcon';
import { useI18n } from '../i18n';

interface Card {
  id: string;
  name: string;
  image: string;
  primitive?: Primitive3DType;
}

type DropPoint = NonNullable<Load3DModelOptions['dropAt']>;

/** Pointer travel that turns a press into a drag */
const DRAG_START_PX = 6;

const CardImage: React.FC<{ card: Card }> = ({ card }) =>
  card.image ? (
    <img src={card.image} alt="" draggable={false} className="w-full h-full object-contain" />
  ) : (
    <Primitive3DIcon type={card.primitive ?? 'cube'} className="w-8 h-8 text-ui-muted" />
  );

export const Materials3DPanel: React.FC = () => {
  const { t, td } = useI18n();
  const hasDocument = useDocumentStore(selectHasOpenDocument);
  const models = useModel3DLibrary();
  const [category, setCategory] = useState<Material3DCategory>('body');
  const [importing, setImporting] = useState(false);
  const [drag, setDrag] = useState<{ card: Card; x: number; y: number; canDrop: boolean } | null>(null);
  const stopDragRef = useRef<(() => void) | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => () => stopDragRef.current?.(), []);

  const categories: Array<[Material3DCategory, string]> = [
    ['body', t('Body')],
    ['hands', t('Hands')],
    ['heads', t('Heads')],
    ['primitives', t('Primitives')],
    ['mine', t('My Models')],
  ];

  const place = async (id: string, dropAt?: DropPoint) => {
    if (!hasDocument) {
      uiStoreActions.showToast(t('Open or create a canvas document to use the 3D reference stage.'));
      return;
    }
    const builtin = BUILTIN_MATERIALS_3D.find((m) => m.id === id);
    const own = models.find((m) => m.id === id);
    try {
      if (builtin?.primitive) {
        const { primitive } = builtin;
        whenStageReady(() => scene3DBridge.createPrimitive?.(primitive, { dropAt }));
      } else if (builtin?.file) {
        const res = await fetch(modelAssetUrl(builtin.file));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const fileName = builtin.file.split('/').pop() ?? builtin.file;
        const file = markLibraryFile(new File([await res.blob()], fileName));
        whenStageReady(() =>
          scene3DBridge.loadFile?.(file, { displayName: builtin.name, shape: builtin.shape, dropAt })
        );
      } else if (own) {
        const file = await getModel3DFile(own);
        whenStageReady(() => scene3DBridge.loadFile?.(file, { displayName: own.name, dropAt }));
      }
    } catch (err) {
      console.error('[3D] Could not place the model:', err);
      const name = builtin ? td(builtin.name) : (own?.name ?? '');
      uiStoreActions.showToast(t('Failed to load 3D model "{name}".', { name }));
    }
  };

  // Pointer events, not HTML5 drag and drop: the desktop window reserves that one for files on Windows
  const startDrag = (e: React.PointerEvent, card: Card) => {
    if (e.button !== 0) return;
    stopDragRef.current?.();
    const { pointerId, clientX: startX, clientY: startY } = e;
    let dragging = false;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const { clientX: x, clientY: y } = ev;
      if (!dragging && Math.hypot(x - startX, y - startY) < DRAG_START_PX) return;
      dragging = true;
      setDrag({ card, x, y, canDrop: resolveDropZoneAtPoint(x, y)?.zone === 'canvas' });
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dropAt = { clientX: ev.clientX, clientY: ev.clientY };
      const onCanvas = resolveDropZoneAtPoint(ev.clientX, ev.clientY)?.zone === 'canvas';
      stop();
      if (dragging && onCanvas) void place(card.id, dropAt);
    };
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) stop();
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !dragging) return;
      ev.stopPropagation();
      stop();
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      stopDragRef.current = null;
      setDrag(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    stopDragRef.current = stop;
  };

  const importFiles = async (files: File[]) => {
    setImporting(true);
    for (const file of files) {
      try {
        await addModel3D(file);
      } catch (err) {
        console.error('[3D] Import failed:', err);
        uiStoreActions.showToast(t('Failed to load 3D model "{name}".', { name: file.name }));
      }
    }
    setImporting(false);
  };

  const removeOwn = async (id: string, name: string) => {
    const ok = await uiStoreActions.confirmDialog({
      variant: 'danger',
      title: t('Delete 3D Model'),
      message: t('Delete "{name}" from your 3D models? This cannot be undone.', { name }),
      confirmLabel: t('Delete'),
    });
    if (!ok) return;
    try {
      await deleteModel3D(id);
    } catch (err) {
      console.error('[3D] Could not delete the model:', err);
    }
  };

  const cards: Card[] =
    category === 'mine'
      ? models.map((m) => ({ id: m.id, name: m.name, image: m.thumbnail }))
      : BUILTIN_MATERIALS_3D.filter((m) => m.category === category).map((m) => ({
          id: m.id,
          name: td(m.name),
          image: m.thumbnail ? modelAssetUrl(`thumbs/${m.thumbnail}`) : '',
          primitive: m.primitive,
        }));

  return (
    <div
      data-testid="materials-3d-panel"
      className="flex flex-col h-full min-h-0 text-ui-primary select-none"
    >
      <div className="flex flex-wrap gap-0.5 px-1 py-1 border-b border-ui-subtle shrink-0">
        {categories.map(([id, label]) => (
          <button
            key={id}
            type="button"
            data-testid={`materials-3d-category-${id}`}
            onClick={() => setCategory(id)}
            className={`px-1 py-0.5 rounded-ui-xs text-[10px] whitespace-nowrap transition-colors cursor-pointer ${
              category === id
                ? 'bg-ui-accent text-ui-accent-contrast font-medium'
                : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-1.5 space-y-1.5">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-1.5">
          {category === 'mine' && (
            <button
              type="button"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
              title={t('Import 3D Model (.glb / .obj)')}
              className="flex flex-col items-center justify-center gap-1 min-h-20 rounded-ui-sm border border-dashed border-ui-default text-[10px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-40 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              {t('Import')}
            </button>
          )}
          {cards.map((card) => (
            <div key={card.id} className="relative group min-w-0">
              <button
                type="button"
                data-testid={`materials-3d-card-${card.id}`}
                title={`${card.name}\n${t('Drag onto the canvas, or double-click')}`}
                onPointerDown={(e) => startDrag(e, card)}
                onDoubleClick={() => void place(card.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void place(card.id);
                }}
                // Sideways movement starts a drag on touch and pen, up and down still scrolls
                style={{ touchAction: 'pan-y' }}
                className="w-full flex flex-col items-center gap-1 p-1 rounded-ui-sm border border-ui-subtle bg-ui-input hover:border-ui-accent hover:bg-ui-control-hover transition-colors cursor-grab active:cursor-grabbing"
              >
                <span className="w-full aspect-square flex items-center justify-center overflow-hidden">
                  <CardImage card={card} />
                </span>
                <span className="w-full truncate text-center text-[10px] text-ui-secondary">{card.name}</span>
              </button>
              {category === 'mine' && (
                <button
                  type="button"
                  onClick={() => void removeOwn(card.id, card.name)}
                  title={t('Delete')}
                  aria-label={t('Delete')}
                  className="absolute top-0.5 right-0.5 p-1 rounded-ui-xs bg-ui-elevated text-ui-icon-muted hover:text-ui-primary opacity-0 group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          ))}
        </div>
        <p className="text-[10px] leading-snug text-ui-muted">
          {category === 'mine' && cards.length === 0
            ? t('Models you import or drop onto the canvas are kept here.')
            : t('Drag onto the canvas, or double-click')}
        </p>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={MODEL_3D_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length) void importFiles(files);
        }}
      />

      {drag &&
        createPortal(
          <div
            data-testid="materials-3d-drag"
            className={`fixed z-[9999] w-20 h-20 p-1 flex items-center justify-center rounded-ui-md border pointer-events-none -translate-x-1/2 -translate-y-1/2 ${
              drag.canDrop ? 'border-ui-accent bg-ui-accent-subtle' : 'border-ui-default bg-ui-floating opacity-60'
            }`}
            style={{ left: drag.x, top: drag.y }}
          >
            <CardImage card={drag.card} />
          </div>,
          document.body
        )}
    </div>
  );
};
