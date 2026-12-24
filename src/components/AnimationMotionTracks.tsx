import React from 'react';
import { Move, Pencil, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import type { LayerMotion, LayerMotionPose } from '../types/editor';
import { useLayerMotionStore } from '../stores/useLayerMotionStore';
import { removeKey } from '../utils/animationKeys';
import {
  MAX_MOTION_OFFSET,
  MAX_MOTION_SCALE,
  MIN_MOTION_SCALE,
  getMotionPose,
  setMotionKey,
} from '../utils/layerMotion';
import { AUDIO_ROW_HEIGHT } from './AnimationAudioTracks';
import {
  EasingSelect,
  KeyToggle,
  KeyTrackRow,
  NumberField,
  trackButtonCls,
  type TrackViewProps,
} from './AnimationKeyTrack';

interface MotionTrackHeadersProps {
  motions: readonly LayerMotion[];
  layerNames: ReadonlyMap<string, string>;
  /** Shown where they were drawn, because one is drawing on them */
  restingLayerIds: ReadonlySet<string>;
  selectedLayerId: string | null;
  onSelect: (layerId: string) => void;
}

/** Names of the moving layers, to the left of the scrolling tracks */
export const MotionTrackHeaders: React.FC<MotionTrackHeadersProps> = ({
  motions,
  layerNames,
  restingLayerIds,
  selectedLayerId,
  onSelect,
}) => {
  const { t } = useI18n();
  return (
    <>
      {motions.map(({ layerId }) => {
        const name = layerNames.get(layerId);
        const isResting = restingLayerIds.has(layerId);
        const Icon = isResting ? Pencil : Move;
        return (
          <button
            key={layerId}
            type="button"
            data-testid={`animation-motion-header-${layerId}`}
            aria-pressed={layerId === selectedLayerId}
            title={
              isResting
                ? `${name}\n${t('Shown where it was drawn while you draw on it. Click to see it move')}`
                : name
            }
            onClick={() => onSelect(layerId)}
            style={{ height: AUDIO_ROW_HEIGHT }}
            className={`flex items-center gap-1.5 px-2 border-t border-ui-subtle shrink-0 text-left text-[10px] cursor-pointer ${
              layerId === selectedLayerId
                ? 'bg-ui-accent-subtle text-ui-accent'
                : 'text-ui-secondary hover:text-ui-primary'
            }`}
          >
            <Icon className="w-3 h-3 shrink-0" />
            <span className="truncate">{name}</span>
          </button>
        );
      })}
    </>
  );
};

interface MotionTrackRowsProps extends TrackViewProps {
  motions: readonly LayerMotion[];
  selectedLayerId: string | null;
  onSelect: (layerId: string) => void;
  onChange: (motion: LayerMotion) => void;
}

/** A row of keys for every moving layer */
export const MotionTrackRows: React.FC<MotionTrackRowsProps> = ({
  motions,
  selectedLayerId,
  onSelect,
  onChange,
  ...view
}) => {
  const { t } = useI18n();
  return (
    <>
      {motions.map((motion) => (
        <KeyTrackRow
          key={motion.layerId}
          testId={`animation-motion-${motion.layerId}`}
          track={motion}
          keyTitle={t('Motion key — drag to another frame')}
          isSelected={motion.layerId === selectedLayerId}
          onSelect={() => onSelect(motion.layerId)}
          onChange={onChange}
          {...view}
        />
      ))}
    </>
  );
};

interface MotionControlsProps {
  motion: LayerMotion;
  layerName: string;
  frame: number;
  onChange: (motion: LayerMotion) => void;
  onDelete: () => void;
}

/** Settings of a moving layer on the current frame, shown in place of the cel settings */
export const MotionControls: React.FC<MotionControlsProps> = ({
  motion: saved,
  layerName,
  frame,
  onChange,
  onDelete,
}) => {
  const { t } = useI18n();
  const motion = useLayerMotionStore((s) => s.draft) ?? saved;
  const pose = getMotionPose(motion, frame);
  const change = (patch: Partial<LayerMotionPose>) => onChange(setMotionKey(motion, frame, patch));

  return (
    <>
      <span className="flex items-center gap-1 text-ui-accent font-medium">
        <Move className="w-3 h-3 shrink-0" />
        <span className="max-w-32 truncate">{layerName}</span>
      </span>
      <KeyToggle
        testId="animation-motion-key-toggle"
        track={motion}
        frame={frame}
        addLabel={t('Add a motion key on this frame')}
        removeLabel={t('Remove Motion Key (Delete)')}
        lastKeyLabel={t('The motion needs at least one key')}
        onAdd={() => change({})}
        onRemove={() => onChange(removeKey(motion, frame))}
      />
      <NumberField
        label="X"
        testId="animation-motion-x"
        value={pose.x}
        min={-MAX_MOTION_OFFSET}
        max={MAX_MOTION_OFFSET}
        decimals={1}
        onCommit={(x) => change({ x })}
      />
      <NumberField
        label="Y"
        testId="animation-motion-y"
        value={pose.y}
        min={-MAX_MOTION_OFFSET}
        max={MAX_MOTION_OFFSET}
        decimals={1}
        onCommit={(y) => change({ y })}
      />
      <NumberField
        label={t('Scale')}
        testId="animation-motion-scale"
        value={pose.scale * 100}
        unit="%"
        min={MIN_MOTION_SCALE * 100}
        max={MAX_MOTION_SCALE * 100}
        decimals={1}
        onCommit={(percent) => change({ scale: percent / 100 })}
      />
      <NumberField
        label={t('Rotation')}
        testId="animation-motion-rotation"
        value={pose.rotation}
        unit="°"
        min={-3600}
        max={3600}
        decimals={1}
        onCommit={(rotation) => change({ rotation })}
      />
      <EasingSelect
        testId="animation-motion-easing"
        track={motion}
        frame={frame}
        onChange={onChange}
      />
      <button
        type="button"
        data-testid="animation-motion-delete"
        aria-label={t('Remove the motion of this layer')}
        title={t('Remove the motion of this layer')}
        onClick={onDelete}
        className={trackButtonCls(false)}
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </>
  );
};
