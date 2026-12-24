import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ToneSettingsPanel } from '../tone/ToneSettingsPanel';

vi.mock('../tone/ToneSwatch', () => ({ ToneSwatch: () => null }));

it.each([
  [60, 5, 85],
  [120.4, 5, 121],
  [2, 2, 85],
])('shows a frequency of %d within %d to %d', (toneFrequency, min, max) => {
  const html = renderToStaticMarkup(<ToneSettingsPanel value={{ toneFrequency }} onChange={() => {}} />);
  const slider = html.match(/<[^>]*aria-label="Frequency"[^>]*>/)?.[0];
  expect(slider).toContain(`aria-valuemin="${min}"`);
  expect(slider).toContain(`aria-valuemax="${max}"`);
  expect(slider).toContain(`aria-valuenow="${toneFrequency}"`);
});
