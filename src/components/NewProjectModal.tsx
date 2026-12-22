import React, { useEffect, useId, useState } from 'react';
import { AlertTriangle, BookOpen, Check, X } from 'lucide-react';
import { isImeComposing, useI18n } from '../i18n';
import { projectManager } from '../services/projectManager';
import type { CanvasColorMode } from '../types/editor';
import type { PageSide, PrintGuides } from '../types/project';
import { MAX_CANVAS_DIM } from '../utils/canvasResizeCrop';
import {
  guidesFitPaper,
  mmToWholePixels,
  PROJECT_PRESETS,
  ProjectPreset,
} from '../utils/projectPresets';

export interface NewProjectModalProps {
  onClose: () => void;
}

const MAX_PAGES = 500;
const DEFAULT_PAGE_COUNT = 24;
const DEFAULT_GUIDES: PrintGuides = PROJECT_PRESETS[0].guides!;
const DPI_CHOICES = [150, 300, 350, 600, 1200];
const COLOR_MODES: Array<{ id: CanvasColorMode; label: string }> = [
  { id: 'monochrome', label: 'Monochrome' },
  { id: 'grayscale', label: 'Grayscale' },
  { id: 'color', label: 'Color' },
];
const LABEL = 'text-[11px] font-medium text-ui-muted block';
const INPUT =
  'w-full px-2 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary font-ui-mono tabular-nums';

type NumberKey = 'paperWidth' | 'paperHeight' | 'pageCount' | 'tone' | keyof PrintGuides;
type Drafts = Record<NumberKey, string>;

const formatMm = (mm: number) => String(Number(mm.toFixed(1)));

function draftsOf(preset: ProjectPreset, pageCount: string): Drafts {
  const guides = preset.guides ?? DEFAULT_GUIDES;
  return {
    paperWidth: formatMm(preset.paperWidthMm),
    paperHeight: formatMm(preset.paperHeightMm),
    pageCount,
    tone: String(preset.toneFrequency),
    trimWidthMm: formatMm(guides.trimWidthMm),
    trimHeightMm: formatMm(guides.trimHeightMm),
    bleedMm: formatMm(guides.bleedMm),
    innerWidthMm: formatMm(guides.innerWidthMm),
    innerHeightMm: formatMm(guides.innerHeightMm),
  };
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({ onClose }) => {
  const { t, tc, td } = useI18n();
  const titleId = useId();
  const fieldId = useId();

  const [presetId, setPresetId] = useState(PROJECT_PRESETS[0].id);
  const [name, setName] = useState(() => t('Untitled'));
  const [drafts, setDrafts] = useState(() => draftsOf(PROJECT_PRESETS[0], String(DEFAULT_PAGE_COUNT)));
  const [dpi, setDpi] = useState(PROJECT_PRESETS[0].dpi);
  const [colorMode, setColorMode] = useState(PROJECT_PRESETS[0].colorMode);
  const [layout, setLayout] = useState(PROJECT_PRESETS[0].layout);
  const [hasGuides, setHasGuides] = useState(true);
  const [frameFolder, setFrameFolder] = useState(true);
  const [isCreating, setIsCreating] = useState(false);

  const applyPreset = (preset: ProjectPreset) => {
    setPresetId(preset.id);
    setDrafts((prev) => draftsOf(preset, prev.pageCount));
    setDpi(preset.dpi);
    setColorMode(preset.colorMode);
    setLayout(preset.layout);
    setHasGuides(preset.guides !== null);
    setFrameFolder(preset.guides !== null);
  };

  const editNumber = (key: NumberKey, value: string) => {
    setDrafts((prev) => ({ ...prev, [key]: value }));
    if (key !== 'pageCount') setPresetId('custom');
  };

  // Values used for creation, all derived from the text fields
  const num = (key: NumberKey) => Number(drafts[key].trim().replace(',', '.') || NaN);
  const guides: PrintGuides = {
    trimWidthMm: num('trimWidthMm'),
    trimHeightMm: num('trimHeightMm'),
    bleedMm: num('bleedMm'),
    innerWidthMm: num('innerWidthMm'),
    innerHeightMm: num('innerHeightMm'),
  };
  // The preset keeps its exact size: the fields show it rounded.
  const preset = PROJECT_PRESETS.find((p) => p.id === presetId);
  const width = mmToWholePixels(preset?.paperWidthMm ?? num('paperWidth'), dpi);
  const height = mmToWholePixels(preset?.paperHeightMm ?? num('paperHeight'), dpi);
  const pageCount = num('pageCount');
  const tone = num('tone');

  const problem = !name.trim()
    ? t('Enter a project name.')
    : !(num('paperWidth') > 0 && num('paperHeight') > 0)
      ? t('Enter a paper size.')
      : Math.max(width, height) > MAX_CANVAS_DIM
        ? t('The page is larger than {max} px.', { max: MAX_CANVAS_DIM })
        : !(Number.isInteger(pageCount) && pageCount >= 1 && pageCount <= MAX_PAGES)
          ? t('Enter 1 to {max} pages.', { max: MAX_PAGES })
          : !(tone >= 20 && tone <= 85)
            ? t('Enter a tone frequency from 20 to 85.')
            : hasGuides && !Object.values(guides).every((v) => v >= 0)
              ? t('Enter all print guide sizes.')
              : hasGuides && !guidesFitPaper(guides, num('paperWidth'), num('paperHeight'))
                ? t('The inner frame has to fit into the trim size, and trim plus bleed onto the paper.')
                : null;

  const handleCreate = async () => {
    if (problem || isCreating) return;
    setIsCreating(true);
    const created = await projectManager.create({
      name: name.trim(),
      layout,
      page: {
        width,
        height,
        dpi,
        colorMode,
        backgroundColor: '#ffffff',
        toneFrequency: tone,
        frameFolder,
        guides: hasGuides ? guides : null,
      },
      pageCount,
    });
    if (created) onClose();
    else setIsCreating(false);
  };

  const handlersRef = React.useRef({ handleCreate, onClose, isCreating });
  handlersRef.current = { handleCreate, onClose, isCreating };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // While creating, the save or error dialog on top owns the keyboard.
      if (isImeComposing(e) || handlersRef.current.isCreating) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        handlersRef.current.onClose();
      } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        void handlersRef.current.handleCreate();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const numberField = (key: NumberKey, label: string) => (
    <div className="flex-1 min-w-0 space-y-1">
      <label htmlFor={`${fieldId}-${key}`} className={LABEL}>
        {label}
      </label>
      <input
        id={`${fieldId}-${key}`}
        type="text"
        inputMode="decimal"
        value={drafts[key]}
        onChange={(e) => editNumber(key, e.target.value)}
        className={INPUT}
      />
    </div>
  );

  const choice = <T extends string | number>(
    label: string,
    value: T,
    options: Array<{ id: T; label: string }>,
    onChange: (next: T) => void
  ) => (
    <div className="flex-1 min-w-0 space-y-1">
      <span className={LABEL}>{label}</span>
      <div role="group" aria-label={label} className="flex bg-ui-input border border-ui-subtle p-0.5 rounded-ui-sm gap-0.5">
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            aria-pressed={value === o.id}
            onClick={() => onChange(o.id)}
            className={`flex-1 px-1.5 py-1 rounded-ui-xs text-[11px] truncate transition-colors cursor-pointer ${
              value === o.id
                ? 'bg-ui-control-active text-ui-primary font-medium'
                : 'text-ui-muted hover:text-ui-primary'
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );

  const checkbox = (label: string, checked: boolean, onChange: (next: boolean) => void) => (
    <label className="flex items-center gap-2 text-[11px] cursor-pointer">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );

  const sides: Array<{ id: PageSide; label: string }> = [
    { id: 'left', label: tc('pageSide', 'Left') },
    { id: 'right', label: tc('pageSide', 'Right') },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ui-overlay p-4 select-none"
      onClick={isCreating ? undefined : onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-ui-panel rounded-ui-lg shadow-ui-popover border border-ui-default w-full max-w-[780px] max-h-[88vh] flex flex-col overflow-hidden text-xs text-ui-primary"
      >
        <div className="h-10 px-4 flex items-center justify-between bg-ui-header border-b border-ui-subtle shrink-0">
          <div className="flex items-center gap-2">
            <BookOpen className="w-3.5 h-3.5 text-ui-accent" />
            <h2 id={titleId} className="text-xs font-medium">
              {t('New Comic Project')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isCreating}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
            title={t('Close (Esc)')}
            aria-label={t('Close (Esc)')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex flex-col md:flex-row flex-1 min-h-0 overflow-hidden">
          {/* Presets */}
          <div className="md:w-[240px] bg-ui-header md:border-r border-b md:border-b-0 border-ui-subtle shrink-0 overflow-y-auto p-2 space-y-1 max-h-[160px] md:max-h-none">
            {PROJECT_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                aria-pressed={presetId === p.id}
                onClick={() => applyPreset(p)}
                className={`w-full text-left px-2.5 py-2 rounded-ui-sm transition-colors cursor-pointer flex items-center justify-between gap-2 border ${
                  presetId === p.id
                    ? 'bg-ui-control-active border-ui-accent-border'
                    : 'bg-ui-panel/70 text-ui-secondary border-transparent hover:bg-ui-control-hover hover:text-ui-primary'
                }`}
              >
                <div className="min-w-0">
                  <div className="font-medium truncate">{td(p.name)}</div>
                  <div className="text-[10px] font-ui-mono tabular-nums text-ui-muted mt-0.5">
                    {formatMm(p.paperWidthMm)} × {formatMm(p.paperHeightMm)} mm · {p.dpi} DPI
                  </div>
                </div>
                {presetId === p.id && <Check className="w-3.5 h-3.5 text-ui-accent shrink-0" />}
              </button>
            ))}
          </div>

          {/* Settings */}
          <div className="flex-1 p-4 overflow-y-auto space-y-4 min-h-0">
            <section className="flex gap-2">
              <div className="flex-[3] min-w-0 space-y-1">
                <label htmlFor={`${fieldId}-name`} className={LABEL}>
                  {t('Project Name')}
                </label>
                <input
                  id={`${fieldId}-name`}
                  type="text"
                  autoFocus
                  value={name}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary"
                />
              </div>
              {numberField('pageCount', t('Pages'))}
            </section>

            <section className="space-y-2">
              <div className="flex gap-2">
                {numberField('paperWidth', t('Paper Width (mm)'))}
                {numberField('paperHeight', t('Paper Height (mm)'))}
                {numberField('tone', t('Tone (LPI)'))}
              </div>
              {choice(
                t('Resolution (DPI)'),
                dpi,
                DPI_CHOICES.map((d) => ({ id: d, label: String(d) })),
                setDpi
              )}
              {choice(
                t('Color Mode'),
                colorMode,
                COLOR_MODES.map((m) => ({ id: m.id, label: td(m.label) })),
                setColorMode
              )}
              {Number.isFinite(width) && Number.isFinite(height) && (
                <p className="text-[10px] font-ui-mono tabular-nums text-ui-muted">
                  {width} × {height} px
                </p>
              )}
            </section>

            <section className="space-y-2">
              {checkbox(t('Print Guides'), hasGuides, setHasGuides)}
              {hasGuides && (
                <>
                  <div className="flex gap-2">
                    {numberField('trimWidthMm', t('Trim Width (mm)'))}
                    {numberField('trimHeightMm', t('Trim Height (mm)'))}
                    {numberField('bleedMm', t('Bleed (mm)'))}
                  </div>
                  <div className="flex gap-2">
                    {numberField('innerWidthMm', t('Inner Frame Width (mm)'))}
                    {numberField('innerHeightMm', t('Inner Frame Height (mm)'))}
                  </div>
                </>
              )}
              {checkbox(t('Add a frame border folder to every page'), frameFolder, setFrameFolder)}
            </section>

            <section className="space-y-2">
              {checkbox(t('Facing Pages'), layout.facing, (facing) => setLayout({ ...layout, facing }))}
              {layout.facing && (
                <div className="flex gap-2">
                  {choice(t('Binding'), layout.binding, sides, (binding) => setLayout({ ...layout, binding }))}
                  {choice(t('First Page'), layout.startSide, sides, (startSide) =>
                    setLayout({ ...layout, startSide })
                  )}
                </div>
              )}
            </section>
          </div>
        </div>

        <div className="min-h-12 px-4 py-2 flex items-center justify-between gap-3 bg-ui-header border-t border-ui-subtle shrink-0">
          <span className="text-[11px] text-ui-muted flex items-center gap-1.5" role={problem ? 'alert' : undefined}>
            {problem && <AlertTriangle className="w-3.5 h-3.5 text-ui-danger shrink-0" />}
            {problem ?? t('You choose the location next. The project gets its own folder there.')}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={isCreating}
              className="px-3.5 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default font-medium transition-colors cursor-pointer disabled:opacity-40"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={Boolean(problem) || isCreating}
              className="px-4 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast font-medium transition-opacity hover:opacity-90 cursor-pointer disabled:opacity-40"
            >
              {t('Create Project...')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
