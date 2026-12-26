import React, { useState } from 'react';
import type { LayerStyles } from '../types/editor';
import { useI18n } from '../i18n';
import { DEFAULT_STROKE, MAX_STROKE_SIZE } from './LayerStylesModal';
import { ScrubSlider, SectionDisclosure, ToggleSwitch } from './ui';

export interface LayerBorderControlProps {
  styles?: LayerStyles;
  onChange: (styles: LayerStyles) => void;
}

/** Border effect of a layer or folder: the stroke of its layer styles. */
export const LayerBorderControl: React.FC<LayerBorderControlProps> = ({ styles, onChange }) => {
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const stroke = { ...DEFAULT_STROKE, color: '#ffffff', ...styles?.stroke };
  const update = (patch: Partial<typeof stroke>) =>
    onChange({ ...styles, stroke: { ...stroke, ...patch } });

  return (
    <div
      className="shrink-0 border-t border-ui-subtle bg-ui-panel"
      data-testid="layer-border-control"
    >
      <SectionDisclosure
        title={t('Border Effect')}
        dense
        open={isOpen}
        onToggle={() => setIsOpen((open) => !open)}
        summary={stroke.enabled ? `${stroke.size} px` : undefined}
        summaryTone={stroke.enabled ? 'accent' : 'muted'}
      >
        <ToggleSwitch
          size="xs"
          label={t('Border Effect')}
          checked={stroke.enabled}
          onChange={() => update({ enabled: !stroke.enabled })}
        />
        {stroke.enabled && (
          <>
            <ScrubSlider
              size="xs"
              label={t('Width')}
              value={stroke.size}
              min={0.5}
              max={MAX_STROKE_SIZE}
              step={0.5}
              fineStep={0.1}
              logarithmic
              unit="px"
              onChange={(size) => update({ size: Math.round(size * 10) / 10 })}
            />
            <label className="flex items-center justify-between text-[10px]">
              <span className="text-ui-muted">{t('Color')}</span>
              <input
                type="color"
                value={stroke.color}
                onChange={(e) => update({ color: e.target.value })}
                className="w-5 h-4 bg-transparent cursor-pointer"
              />
            </label>
          </>
        )}
      </SectionDisclosure>
    </div>
  );
};
