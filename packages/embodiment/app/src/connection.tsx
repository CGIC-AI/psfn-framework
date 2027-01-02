import { useRef, useState, type FormEvent } from 'react';
import type { Permissions } from '@cgic/psfn-embodiment/actions';
import { useEngine } from './context.js';

const PHASES = { off: 'Not connected', opening: 'Connecting …', greeting: 'Connected, saying hello …', ready: 'Connected' } as const;
const CONSENTS = [
  ['commands', 'It may direct the figure'],
  ['text', 'It gets what I write to it'],
  ['contact', 'It hears where I touch the figure'],
] as const satisfies readonly (readonly [keyof Permissions, string])[];

/** A program elsewhere that directs her. Nothing connects by itself, and the token stays in its field until it is sent. */
export function Connection() {
  const engine = useEngine();
  const { link, actions } = engine;
  const token = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState('');
  const [allows, setAllows] = useState<Permissions>({ commands: true, text: false, contact: false });
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const connect = (): void => {
    setAsking(false);
    setProblem(engine.connect({ address, token: token.current!.value, allows }));
    // It works only once, so there is no reason to keep it in the page.
    token.current!.value = '';
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    setProblem(null);
    if (engine.needsApproval(address)) setAsking(true); else connect();
  };
  const consents = (
    <fieldset className="consents">
      <legend>What you allow</legend>
      {CONSENTS.map(([what, label]) => (
        <label className="check" key={what}>
          <input type="checkbox" checked={allows[what]} onChange={({ target: { checked } }) => { setAllows({ ...allows, [what]: checked }); actions?.link.allow(what, checked); }} /><span>{label}</span>
        </label>
      ))}
    </fieldset>
  );
  const on = link !== 'off';
  return (
    <details className="group connection" open={on || undefined}>
      <summary><h3>Controller</h3><span className="soft" role="status" aria-label="Controller status">{PHASES[link]}</span></summary>
      {on && <p>At <code>{actions?.link.destination}</code></p>}
      {on && <p className="soft">It is the only one that decides by itself what the figure does. Another controller would take its place. What you press here is done as well, and Stop ends everything.</p>}
      {on ? consents : (
        <form onSubmit={submit} autoComplete="off">
          <p className="soft">A program of yours can direct the figure. It runs where you say, and nothing is sent anywhere before you connect. There is one at a time, and without one the figure only stands there, breathes and looks around.</p>
          <label className="field"><span>Address</span><input type="text" inputMode="url" required placeholder="ws://127.0.0.1:18431/" value={address} onChange={({ target }) => { setAddress(target.value.trim()); setAsking(false); }} /></label>
          <label className="field"><span>Token that it shows</span><input type="password" required autoComplete="off" ref={token} /></label>
          {consents}
          {asking ? (
            <div className="question" role="group" aria-label="Approve this address">
              <p>Connect to <strong>{URL.parse(address)?.host}</strong>, which is not this computer? It gets everything that you have allowed above.</p>
              <div className="row">
                <button type="button" className="main" onClick={() => { engine.approve(address); connect(); }}>Approve and connect</button>
                <button type="button" onClick={() => { setAsking(false); }}>Cancel</button>
              </div>
            </div>
          ) : <button type="submit">Connect</button>}
          {problem && <p className="problem" role="alert">{problem}</p>}
        </form>
      )}
      {on && <button type="button" onClick={() => { engine.disconnect(); }}>Disconnect</button>}
    </details>
  );
}
