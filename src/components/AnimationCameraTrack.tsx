import React, { useEffect, useRef, useState } from 'react';
import { Diamond, Eye, EyeOff, Maximize, Video } from 'lucide-react';
import { isImeComposing, useI18n } from '../i18n';
import type { AnimationCamera, AnimationCameraKey, CameraEasing } from '../types/editor';
import { useAnimationCameraStore } from '../stores/useAnimationCameraStore';
import {
  CAMERA_EASINGS,
  MAX_CAMERA_SIZE,
  MAX_CAMERA_ZOOM,
  MIN_CAMERA_SIZE,
  MIN_CAMERA_ZOOM,
  getCameraEasing,
  getCameraKey,
  getCameraPose,
  getFitPose,
  moveCameraKey,
  removeCameraKey,
  resizeCameraPicture,
  setCameraEasing,
  setCameraKey,
} from '../utils/animationCamera';
import { AUDIO_ROW_HEIGHT } from './AnimationAudioTracks';

const PICTURE_SIZES = [
  [1920, 1080],
  [1280, 720],
  [1080, 1920],
  [1080, 1080],
] as const;

const buttonCls = (isOn: boolean) =>
  `p-1 rounded-ui-xs transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
    isOn
      ? 'bg-ui-accent-subtle text-ui-accent'
      : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
  }`;

const LookThroughButton: React.FC = () => {
  const { t } = useI18n();
  const isOn = useAnimationCameraStore((s) => s.isLookingThrough);
  const label = isOn ? t('Back to the canvas view') : t('Look through the camera');
  return (
    <button
      type="button"
      data-testid="animation-camera-look-through"
      aria-pressed={isOn}
      aria-label={label}
      title={label}
      onClick={() => useAnimationCameraStore.setState({ isLookingThrough: !isOn })}
      className={`${buttonCls(isOn)} shrink-0`}
    >
      {isOn ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
    </button>
  );
};

/** Name of the camera row, to the left of the scrolling track */
export const CameraTrackHeader: React.FC<{ isSelected: boolean; onSelect: () => void }> = ({
  isSelected,
  onSelect,
}) => {
  const { t } = useI18n();
  return (
    <div
      style={{ height: AUDIO_ROW_HEIGHT }}
      className={`flex items-center gap-1 px-1 border-t border-ui-subtle shrink-0 ${
        isSelected ? 'bg-ui-accent-subtle text-ui-accent' : 'text-ui-secondary'
      }`}
    >
      <LookThroughButton />
      <button
        type="button"
        onClick={onSelect}
        className="flex-1 min-w-0 h-full text-left text-[10px] truncate cursor-pointer"
      >
        {t('Camera')}
      </button>
    </div>
  );
};

interface CameraTrackRowProps {
  camera: AnimationCamera;
  isSelected: boolean;
  currentFrame: number;
  totalFrames: number;
  frameWidth: number;
  firstVisibleFrame: number;
  lastVisibleFrame: number;
  onSelect: () => void;
  onChange: (camera: AnimationCamera) => void;
  onSeek: (frame: number) => void;
}

const isSamePose = (a: AnimationCameraKey, b: AnimationCameraKey) =>
  a.x === b.x && a.y === b.y && a.zoom === b.zoom && a.rotation === b.rotation;

/** Keys of the camera: click one to go to its frame, drag it to another frame. */
export const CameraTrackRow: React.FC<CameraTrackRowProps> = ({
  camera: saved,
  isSelected,
  currentFrame,
  totalFrames,
  frameWidth,
  firstVisibleFrame,
  lastVisibleFrame,
  onSelect,
  onChange,
  onSeek,
}) => {
  const { t } = useI18n();
  const [preview, setPreview] = useState<AnimationCamera | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const endDragRef = useRef<(() => void) | null>(null);
  const latestRef = useRef({ onChange, onSeek, frameWidth });
  latestRef.current = { onChange, onSeek, frameWidth };

  useEffect(() => () => endDragRef.current?.(), []);

  const camera = preview ?? saved;
  const center = (frame: number) => `${((frame + 0.5) / totalFrames) * 100}%`;
  // Measured from the row itself, so scrolling during a drag counts too
  const frameAt = (clientX: number) =>
    (clientX - (rowRef.current?.getBoundingClientRect().left ?? 0)) / latestRef.current.frameWidth;

  const startDrag = (e: React.PointerEvent<HTMLDivElement>, key: AnimationCameraKey) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    endDragRef.current?.();
    onSelect();

    const startsAt = frameAt(e.clientX);
    let latest = saved;
    const finish = (save: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      endDragRef.current = null;
      setPreview(null);
      if (!save) return;
      if (latest !== saved) latestRef.current.onChange(latest);
      else latestRef.current.onSeek(key.frame);
    };
    const onMove = (ev: PointerEvent) => {
      const delta = Math.round(frameAt(ev.clientX) - startsAt);
      latest = moveCameraKey(saved, key.frame, key.frame + delta, totalFrames);
      setPreview(latest);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    endDragRef.current = onCancel;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  return (
    <div
      ref={rowRef}
      data-testid="animation-camera-row"
      style={{ height: AUDIO_ROW_HEIGHT }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        onSelect();
        onSeek(Math.floor(frameAt(e.clientX)));
      }}
      className={`relative border-t border-ui-subtle cursor-pointer ${
        isSelected ? 'bg-ui-accent-subtle/40' : ''
      }`}
    >
      {camera.keys.map((key, i) => {
        const next = camera.keys[i + 1];
        if (!next || next.frame < firstVisibleFrame || key.frame > lastVisibleFrame) return null;
        return (
          <div
            key={`move-${i}`}
            style={{ left: center(key.frame), right: `${100 - ((next.frame + 0.5) / totalFrames) * 100}%` }}
            className={`absolute top-1/2 border-t pointer-events-none ${
              isSamePose(key, next)
                ? 'border-ui-subtle'
                : `border-ui-accent ${key.easing === 'hold' ? 'border-dashed' : ''}`
            }`}
          />
        );
      })}
      {camera.keys.map((key, i) =>
        key.frame < firstVisibleFrame || key.frame > lastVisibleFrame || key.frame >= totalFrames ? null : (
          <div
            // The key under the pointer changes its frame, but not its place in the list
            key={i}
            data-testid={`animation-camera-key-${key.frame}`}
            onPointerDown={(e) => startDrag(e, saved.keys[i])}
            title={t('Camera key — drag to another frame')}
            style={{ left: center(key.frame) }}
            className="absolute inset-y-0 w-4 -translate-x-1/2 flex items-center justify-center cursor-ew-resize group"
          >
            <span
              className={`w-2.5 h-2.5 rotate-45 border border-ui-accent group-hover:bg-ui-accent ${
                key.frame === currentFrame ? 'bg-ui-accent' : 'bg-ui-input'
              }`}
            />
          </div>
        )
      )}
    </div>
  );
};

interface NumberFieldProps {
  label: string;
  testId: string;
  value: number;
  unit?: string;
  min: number;
  max: number;
  decimals?: number;
  onCommit: (value: number) => void;
}

/** Takes over a typed number on Enter or when it loses focus, so that it is one undo step. */
const NumberField: React.FC<NumberFieldProps> = ({
  label,
  testId,
  value,
  unit,
  min,
  max,
  decimals = 0,
  onCommit,
}) => {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = String(Number(value.toFixed(decimals)));
  const commit = () => {
    setDraft(null);
    const parsed = parseFloat((draft ?? '').replace(',', '.'));
    if (draft === null || draft === shown || !Number.isFinite(parsed)) return;
    onCommit(Math.max(min, Math.min(max, parsed)));
  };
  return (
    <label className="flex items-center gap-1 bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5 focus-within:border-ui-accent-border">
      <span className="text-ui-muted">{label}</span>
      <input
        type="text"
        inputMode="decimal"
        data-testid={testId}
        value={draft ?? shown}
        onFocus={(e) => e.currentTarget.select?.()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (isImeComposing(e)) return;
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') setDraft(null);
        }}
        className="w-10 bg-transparent font-ui-mono tabular-nums text-[10px] text-ui-primary text-right outline-none"
      />
      {unit && <span className="text-[9px] font-ui-mono text-ui-muted">{unit}</span>}
    </label>
  );
};

const selectCls =
  'bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5 text-[10px] text-ui-primary outline-none cursor-pointer';

interface CameraControlsProps {
  camera: AnimationCamera;
  frame: number;
  canvas: { width: number; height: number };
  onChange: (camera: AnimationCamera) => void;
}

/** Settings of the camera on the current frame, shown in place of the cel settings */
export const CameraControls: React.FC<CameraControlsProps> = ({
  camera,
  frame,
  canvas,
  onChange,
}) => {
  const { t } = useI18n();
  const [isCustomSize, setIsCustomSize] = useState(false);
  const pose = getCameraPose(camera, frame);
  const hasKey = getCameraKey(camera, frame) !== undefined;
  const isLastKey = hasKey && camera.keys.length === 1;
  const easingLabels: Record<CameraEasing, string> = {
    linear: t('Linear'),
    ease: t('Ease in and out'),
    'ease-in': t('Ease in'),
    'ease-out': t('Ease out'),
    hold: t('Hold, then jump'),
  };

  const change = (patch: Parameters<typeof setCameraKey>[2]) =>
    onChange(setCameraKey(camera, frame, patch, canvas));
  const resize = (width: number, height: number) =>
    onChange(resizeCameraPicture(camera, { width, height }, canvas));

  const sizes = [
    { width: canvas.width, height: canvas.height, label: t('Canvas') },
    ...PICTURE_SIZES.filter(([w, h]) => w !== canvas.width || h !== canvas.height).map(
      ([width, height]) => ({ width, height, label: '' })
    ),
  ];
  const sizeIndex = sizes.findIndex((s) => s.width === camera.width && s.height === camera.height);
  const showCustomSize = isCustomSize || sizeIndex < 0;
  const keyLabel = hasKey ? t('Remove Camera Key (Delete)') : t('Add a camera key on this frame');

  return (
    <>
      <span className="flex items-center gap-1 text-ui-accent font-medium">
        <Video className="w-3 h-3 shrink-0" />
        {t('Camera')}
      </span>
      <button
        type="button"
        data-testid="animation-camera-key-toggle"
        aria-pressed={hasKey}
        aria-label={keyLabel}
        title={isLastKey ? t('The camera needs at least one key') : keyLabel}
        disabled={isLastKey}
        onClick={() => (hasKey ? onChange(removeCameraKey(camera, frame)) : change({}))}
        className={buttonCls(hasKey)}
      >
        <Diamond className="w-3 h-3" fill={hasKey ? 'currentColor' : 'none'} />
      </button>
      <NumberField
        label="X"
        testId="animation-camera-x"
        value={pose.x}
        min={0}
        max={canvas.width}
        onCommit={(x) => change({ x })}
      />
      <NumberField
        label="Y"
        testId="animation-camera-y"
        value={pose.y}
        min={0}
        max={canvas.height}
        onCommit={(y) => change({ y })}
      />
      <NumberField
        label={t('Zoom')}
        testId="animation-camera-zoom"
        value={pose.zoom * 100}
        unit="%"
        min={MIN_CAMERA_ZOOM * 100}
        max={MAX_CAMERA_ZOOM * 100}
        decimals={1}
        onCommit={(percent) => change({ zoom: percent / 100 })}
      />
      <NumberField
        label={t('Rotation')}
        testId="animation-camera-rotation"
        value={pose.rotation}
        unit="°"
        min={-3600}
        max={3600}
        decimals={1}
        onCommit={(rotation) => change({ rotation })}
      />
      <button
        type="button"
        data-testid="animation-camera-fit"
        aria-label={t('Show the whole canvas')}
        title={t('Show the whole canvas')}
        onClick={() => change(getFitPose(camera, canvas))}
        className={buttonCls(false)}
      >
        <Maximize className="w-3 h-3" />
      </button>
      <select
        data-testid="animation-camera-easing"
        aria-label={t('Movement to the next key')}
        title={t('Movement to the next key')}
        value={getCameraEasing(camera, frame)}
        onChange={(e) => onChange(setCameraEasing(camera, frame, e.target.value as CameraEasing))}
        className={selectCls}
      >
        {CAMERA_EASINGS.map((easing) => (
          <option key={easing} value={easing} className="bg-ui-elevated text-ui-primary">
            {easingLabels[easing]}
          </option>
        ))}
      </select>
      <select
        data-testid="animation-camera-size"
        aria-label={t('Picture size')}
        title={t('Picture size')}
        value={showCustomSize ? 'custom' : String(sizeIndex)}
        onChange={(e) => {
          const size = sizes[Number(e.target.value)];
          setIsCustomSize(!size);
          if (size) resize(size.width, size.height);
        }}
        className={selectCls}
      >
        {sizes.map(({ width, height, label }, i) => (
          <option key={i} value={String(i)} className="bg-ui-elevated text-ui-primary">
            {`${label} ${width} × ${height}`.trim()}
          </option>
        ))}
        <option value="custom" className="bg-ui-elevated text-ui-primary">
          {t('Custom size')}
        </option>
      </select>
      {showCustomSize && (
        <>
          <NumberField
            label={t('Width')}
            testId="animation-camera-width"
            value={camera.width}
            min={MIN_CAMERA_SIZE}
            max={MAX_CAMERA_SIZE}
            onCommit={(width) => resize(width, camera.height)}
          />
          <NumberField
            label={t('Height')}
            testId="animation-camera-height"
            value={camera.height}
            min={MIN_CAMERA_SIZE}
            max={MAX_CAMERA_SIZE}
            onCommit={(height) => resize(camera.width, height)}
          />
        </>
      )}
    </>
  );
};
