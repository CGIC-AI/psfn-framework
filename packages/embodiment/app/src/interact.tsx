import { useEffect, useState } from 'react';
import { EMBODIMENT_EXPRESSIONS } from '@cgic/psfn-embodiment';
import { Connection } from './connection.js';
import { useEngine } from './context.js';
import { speakSampleLine } from './sample-line.js';
import { title } from './words.js';

/** The feelings that one sees at once. The others are behind them. */
const FIRST_FEELINGS = ['joy', 'amusement', 'curiosity', 'surprise', 'embarrassment', 'sadness'] as const;
const OTHER_FEELINGS = EMBODIMENT_EXPRESSIONS.filter(one => one !== 'neutral' && !(FIRST_FEELINGS as readonly string[]).includes(one));
const FEEL_MS = 5000;

export function Interact() {
  const engine = useEngine();
  const { actions, stage, outcomes, shortcuts, stopped, muted, link } = engine;
  const [words, setWords] = useState('');
  const [yielding, setYielding] = useState(stage?.yielding ?? false);
  const [speaking, setSpeaking] = useState(false);
  const abilities = actions?.scheduler.abilities;
  // What she can do changes when her files are there. The page is told of little else meanwhile.
  const [, again] = useState(0);
  useEffect(() => { const timer = setInterval(() => { again(count => count + 1); }, 1000); return () => { clearInterval(timer); }; }, []);
  const feel = (name: string): void => { engine.ask({ action: 'express', name, weight: 0.9, durationMs: FEEL_MS }); };
  const speak = async (): Promise<void> => {
    setSpeaking(true);
    try { await speakSampleLine(actions!, (line) => { engine.report(line); }); } catch (error) { engine.fail(error); } finally { setSpeaking(false); }
  };
  return (
    <section className="panel" aria-label="Interact">
      <h2 className="hidden">Interact</h2>
      <div className="group">
        <h3>Ask for something</h3>
        <div className="chips">
          {shortcuts.filter(one => one !== 'Stop' && one !== 'Resume').map(one => <button key={one} type="button" disabled={stopped} onClick={() => { engine.enter(one); }}>{one}</button>)}
        </div>
        {stage?.stuck && <p className="soft">There is no way out of this place. <button type="button" disabled={stopped} onClick={() => { void engine.setFree(); }}>Set free</button></p>}
        <form className="say" onSubmit={(event) => { event.preventDefault(); if (words.trim()) engine.enter(words); setWords(''); }}>
          <label className="hidden" htmlFor="words">The exact words</label>
          <input id="words" value={words} maxLength={1000} autoComplete="off" placeholder={link === 'ready' ? 'Words, or a message to the controller' : 'In words, such as “sit”'} onChange={({ target }) => { setWords(target.value); }} />
          <button type="submit" disabled={!words.trim()}>Ask</button>
        </form>
        <div className="outcomes" role="log" aria-label="What became of it">
          {stopped ? <p>Everything is stopped. Resume lets the figure move on.</p> : outcomes.length === 0 ? <p>You see here what became of it.</p> : outcomes.map((line, index) => <p key={`${outcomes.length - index} ${line}`}>{line}</p>)}
        </div>
      </div>
      <div className="group">
        <h3>Feelings</h3>
        <div className="chips">{FIRST_FEELINGS.map(name => <button key={name} type="button" disabled={stopped} onClick={() => { feel(name); }}>{title(name)}</button>)}</div>
        <details><summary>All feelings</summary><div className="chips">{OTHER_FEELINGS.map(name => <button key={name} type="button" disabled={stopped} onClick={() => { feel(name); }}>{title(name)}</button>)}</div></details>
      </div>
      <div className="group">
        <h3>Gestures</h3>
        {abilities?.gestures.length
          ? <div className="chips">{abilities.gestures.map(({ name, hands }) => <button key={name} type="button" disabled={stopped} onClick={() => { engine.ask({ action: 'gesture', name, hand: hands[0] }); }}>{title(name)}</button>)}</div>
          : <p className="soft">{stage?.abilities?.calm ? 'The figure keeps still, because less motion is wanted here.' : 'This figure has none.'}</p>}
      </div>
      <div className="group">
        <h3>Voice and touch</h3>
        <div className="chips"><button type="button" disabled={muted || stopped || speaking} onClick={() => { void speak(); }}>Say hello aloud</button></div>
        {muted && <p className="soft">Sound is off until you turn it on with the button on the stage.</p>}
        <label className="check"><input type="checkbox" disabled={stage?.stats?.profile === 'low'} checked={yielding} onChange={({ target }) => { stage?.setYielding(target.checked); setYielding(stage?.yielding ?? false); }} /><span>The arms give way when they are pushed{stage?.stats?.profile === 'low' && ' (not in the light quality)'}</span></label>
      </div>
      <Connection />
    </section>
  );
}
