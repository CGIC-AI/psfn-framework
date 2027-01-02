import { QUALITY_CHOICES, STAGE_LIGHTS, STAGE_LOOKS, STAGE_SHOTS } from '@cgic/psfn-embodiment';
import { useState } from 'react';
import { useEngine } from './context.js';
import { THEMES, type Settings } from './settings.js';
import { title } from './words.js';

const KEYS = [
  ['Ctrl Z', 'Undo'], ['Ctrl Shift Z', 'Redo'], ['Ctrl S', 'Save now'], ['Arrow keys', 'Turn the view, while the picture has the focus'], ['+ and -', 'Zoom, likewise'],
] as const;

export function SettingsPanel() {
  const engine = useEngine();
  const { settings } = engine;
  const [quality] = useState(settings.quality);
  const choice = <Key extends 'theme' | 'shot' | 'light' | 'look' | 'quality'>(key: Key, legend: string, options: readonly Settings[Key][]) => (
    <label className="field inline"><span>{legend}</span>
      <select value={settings[key]} onChange={({ target }) => { engine.change({ [key]: target.value }); }}>{options.map(one => <option key={one} value={one}>{title(one)}</option>)}</select>
    </label>
  );
  const check = (key: 'still' | 'captions', label: string) => (
    <label className="check"><input type="checkbox" checked={settings[key]} onChange={({ target }) => { engine.change({ [key]: target.checked }); }} /><span>{label}</span></label>
  );
  return (
    <section>
      <h2>Settings</h2>
      <h3>This app</h3>
      {choice('theme', 'Colours', THEMES)}
      {check('captions', 'Show what is said as text')}
      {check('still', 'Less motion: the figure keeps one pose')}
      <h3>The picture</h3>
      {choice('shot', 'How much of the figure', STAGE_SHOTS)}
      {choice('light', 'Time of day', STAGE_LIGHTS)}
      {choice('look', 'Drawn as', STAGE_LOOKS)}
      {choice('quality', 'Quality', QUALITY_CHOICES)}
      {settings.quality !== quality && <p className="soft">The quality changes when the app is opened the next time.</p>}
      {settings.approved.length > 0 && (
        <>
          <h3>Approved controllers</h3>
          <ul className="worlds">{settings.approved.map(one => <li key={one}><code className="name">{one}</code><button type="button" aria-label={`Withdraw ${one}`} onClick={() => { engine.withdraw(one); }}>Withdraw</button></li>)}</ul>
        </>
      )}
      <h3>Keys</h3>
      <dl className="keys">{KEYS.map(([key, what]) => <div key={key}><dt><kbd>{key}</kbd></dt><dd>{what}</dd></div>)}</dl>
    </section>
  );
}
