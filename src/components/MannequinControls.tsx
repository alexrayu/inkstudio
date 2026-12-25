import React, { useState } from 'react';
import {
  BodyShape,
  createDefaultMannequinState,
  HandCurls,
  HandSide,
} from '../utils/mannequinBody';
import { JOINT_HANDLE_PREFIX } from '../utils/jointHandles3D';
import { scene3DBridge, store3DActions, use3DStore } from '../stores';
import { useI18n } from '../i18n';

const BUTTON =
  'py-1 px-1.5 rounded-ui-xs border text-[10px] transition-colors cursor-pointer truncate disabled:opacity-40 disabled:cursor-default';
const IDLE =
  'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover';
const ACTIVE = 'bg-ui-accent text-ui-accent-contrast border-transparent font-medium';
const HEADING = 'text-[10px] uppercase tracking-wider text-ui-muted';

/** How the figure is posed on the canvas: dragging limbs or rotating single joints. */
export const PoseControls: React.FC = () => {
  const { t } = useI18n();
  const poseMode = use3DStore((s) => s.poseMode);
  const hasLimbHandles = use3DStore((s) => s.hasLimbHandles);
  const activeHandle = use3DStore((s) => s.activeIKHandle);
  const jointSelected = Boolean(activeHandle?.startsWith(JOINT_HANDLE_PREFIX));

  return (
    <div className="space-y-1">
      <span className={HEADING}>{t('Pose')}</span>
      {hasLimbHandles && (
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            data-testid="pose-mode-limbs"
            onClick={() => store3DActions.setPoseMode('limbs')}
            className={`${BUTTON} ${poseMode === 'limbs' ? ACTIVE : IDLE}`}
          >
            {t('Drag Limbs')}
          </button>
          <button
            type="button"
            data-testid="pose-mode-joints"
            onClick={() => store3DActions.setPoseMode('joints')}
            className={`${BUTTON} ${poseMode === 'joints' ? ACTIVE : IDLE}`}
          >
            {t('Rotate Joints')}
          </button>
        </div>
      )}
      <p className="text-[10px] text-ui-muted leading-snug">
        {poseMode === 'joints'
          ? t('Click a dot on the figure, then turn the rings. Zoom in to see the finger joints.')
          : t('Click a colored sphere on the figure, then drag the arrows.')}
      </p>
      <div className="grid grid-cols-2 gap-1">
        <button
          type="button"
          disabled={!jointSelected}
          onClick={() => scene3DBridge.resetPose?.('joint')}
          className={`${BUTTON} ${IDLE}`}
        >
          {t('Reset Joint')}
        </button>
        <button
          type="button"
          data-testid="pose-reset"
          onClick={() => scene3DBridge.resetPose?.('all')}
          className={`${BUTTON} ${IDLE}`}
        >
          {t('Reset Pose')}
        </button>
      </div>
    </div>
  );
};

const PercentSlider: React.FC<{
  id: string;
  label: string;
  value: number;
  onChange: (value: number) => void;
}> = ({ id, label, value, onChange }) => (
  <label className="flex items-center gap-2 text-[10px] text-ui-secondary">
    <span className="w-14 shrink-0 truncate" title={label}>
      {label}
    </span>
    <input
      type="range"
      min={0}
      max={100}
      value={Math.round(value * 100)}
      data-testid={`mannequin-${id}`}
      onChange={(e) => onChange(Number(e.target.value) / 100)}
      onPointerUp={() => scene3DBridge.commitHistoryNow?.()}
      onKeyUp={() => scene3DBridge.commitHistoryNow?.()}
      className="flex-1 min-w-0 cursor-pointer"
    />
    <span className="w-6 text-right font-ui-mono tabular-nums text-ui-muted">
      {Math.round(value * 100)}
    </span>
  </label>
);

/** Body sliders and finger controls of the built-in mannequin and hands. */
export const MannequinBodyControls: React.FC = () => {
  const { t } = useI18n();
  const mannequin = use3DStore((s) => s.mannequin);
  const handSides = use3DStore((s) => s.mannequinHands);
  const [chosen, setChosen] = useState<HandSide | 'both'>('both');
  if (!mannequin) return null;

  // A separate hand has only its own side to control
  const hand = handSides.length === 1 ? handSides[0] : chosen;
  const setShape = (patch: Partial<BodyShape>) =>
    scene3DBridge.updateMannequin?.({ ...mannequin, shape: { ...mannequin.shape, ...patch } });
  const curls = mannequin.hands[hand === 'right' ? 'right' : 'left'];
  const bend = (side: HandSide, finger: number, value: number) =>
    mannequin.hands[side].map((c, i) =>
      i === finger && (hand === 'both' || hand === side) ? value : c
    ) as HandCurls;
  const setFinger = (finger: number, value: number) =>
    scene3DBridge.updateMannequin?.({
      ...mannequin,
      hands: { left: bend('left', finger, value), right: bend('right', finger, value) },
    });

  const bodySliders: Array<[keyof BodyShape, string, string]> = [
    ['gender', t('Gender'), t('Left: female, right: male')],
    ['age', t('Age'), t('Left: child, middle: adult, right: elderly')],
    ['muscle', t('Muscle'), ''],
    ['weight', t('Body Weight'), ''],
  ];
  const fingers = [t('Thumb'), t('Index'), t('Middle Finger'), t('Ring Finger'), t('Pinky')];
  const sides: Array<[HandSide | 'both', string]> = [
    ['both', t('Both Hands')],
    ['left', t('L-Hand')],
    ['right', t('R-Hand')],
  ];

  return (
    <>
      <div className="space-y-1 pt-1.5 border-t border-ui-subtle">
        <div className="flex items-center justify-between">
          <span className={HEADING}>{t('Body Shape')}</span>
          <button
            type="button"
            onClick={() => {
              setShape(createDefaultMannequinState().shape);
              scene3DBridge.commitHistoryNow?.();
            }}
            className="text-[10px] text-ui-muted hover:text-ui-primary cursor-pointer"
          >
            {t('Reset')}
          </button>
        </div>
        {bodySliders.map(([axis, label, hint]) => (
          <div key={axis} title={hint || undefined}>
            <PercentSlider
              id={axis}
              label={label}
              value={mannequin.shape[axis]}
              onChange={(v) => setShape({ [axis]: v })}
            />
          </div>
        ))}
      </div>

      <div className="space-y-1 pt-1.5 border-t border-ui-subtle">
        <span className={HEADING}>{t('Bend Fingers')}</span>
        {handSides.length > 1 && (
          <div className="grid grid-cols-3 gap-1">
            {sides.map(([side, label]) => (
              <button
                key={side}
                type="button"
                onClick={() => setChosen(side)}
                className={`${BUTTON} ${hand === side ? ACTIVE : IDLE}`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {fingers.map((label, f) => (
          <PercentSlider
            key={label}
            id={`finger-${f}`}
            label={label}
            value={curls[f]}
            onChange={(v) => setFinger(f, v)}
          />
        ))}
      </div>
    </>
  );
};
