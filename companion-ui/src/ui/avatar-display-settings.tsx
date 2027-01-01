import { useId } from 'react';
import { QUALITY_CHOICES, type QualityChoice } from '../lib/embodiment/quality.js';
import type { CompanionDisplayController, CompanionDisplayMode } from './use-companion-display.js';
import { SpritePackPicker } from './sprite-pack-picker.js';
import '../styles/avatar-display-settings.css';

export function AvatarDisplaySettings({ display }: {
  display: CompanionDisplayController;
}) {
  const pickerId = useId();
  const qualityId = useId();
  return (
    <section className="settings-section avatar-display-settings" aria-label="Companion appearance">
      <h2>Appearance</h2>
      <div className="appearance-options" role="group" aria-label="Avatar display">
        {(['none', 'sprite', 'model'] as const).map((mode: CompanionDisplayMode) => (
          <button
            type="button"
            key={mode}
            aria-pressed={display.mode === mode}
            disabled={!display.available}
            onClick={() => display.choose(mode)}
          >
            {{ none: 'No avatar', sprite: 'Animated sprite', model: '3D model' }[mode]}
          </button>
        ))}
      </div>
      {display.mode === 'sprite' && <>
        <SpritePackPicker onSelect={display.selectSpritePack}
          currentLabel={display.spritePack?.manifest.generator}
          onClear={display.removeSpritePack} disabled={!display.available} />
      </>}
      {display.mode === 'model' && (
        <div className="avatar-model-picker">
          <span className="avatar-file-label" id={qualityId}>Picture quality</span>
          <div className="appearance-options" role="group" aria-labelledby={qualityId}>
            {QUALITY_CHOICES.map((choice: QualityChoice) => (
              <button type="button" key={choice} aria-pressed={display.scene.quality === choice} onClick={() => display.setScene({ quality: choice })}>
                {{ auto: 'Auto', high: 'High', light: 'Light', ultra: 'Ultra (test)' }[choice]}
              </button>
            ))}
          </div>
          <label className="avatar-file-label" htmlFor={pickerId}>Choose a VRM or GLB model</label>
          <input
            id={pickerId}
            type="file"
            accept=".vrm,.glb"
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              if (file) display.selectFile(file);
              event.currentTarget.value = '';
            }}
          />
          {display.file && (
            <div className="avatar-model-selection">
              <span>{display.file.name}</span>
              <button type="button" onClick={display.removeFile}>Remove model</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
