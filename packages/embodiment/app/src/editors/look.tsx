import { useMemo, useState } from 'react';
import {
  STAGE_BACKDROPS, STAGE_LIGHTS, STAGE_LOOKS, type Outfit, type QualityChoice, type SpringTuning, type StageBackdrop, type Wardrobe,
} from '@cgic/psfn-embodiment';
import { withLooks, type WorldLooks } from '@cgic/psfn-embodiment/worlds';
import { useEngine } from '../context.js';
import { said, title } from '../words.js';
import { chainsOf } from './chains.js';
import { canKeep, looksOf } from './kept-looks.js';
import { idOf } from './names.js';
import { Choice, FileButton, NameForm, PickList, Problem, Question, RangeField } from './parts.js';
import type { EditorProps } from './props.js';
import { useWorld } from './use.js';

const NOTHING = '';
/** From the least to the most. */
const QUALITIES = ['auto', 'light', 'high', 'ultra'] as const satisfies readonly QualityChoice[];
const QUALITY: Readonly<Record<QualityChoice, string>> = { auto: 'As the device can', light: 'Light', high: 'High', ultra: 'Highest' };
const percent = (share: number): string => `${Math.round(share * 100)} %`;
const TOO_MANY = 'There are as many saved looks as a world can have. Remove one first.';

export function LookPanel(props: EditorProps) {
  const { stage } = props;
  // Light and quality belong to this device and not to the world.
  const engine = useEngine();
  const { settings } = engine;
  const [problem, setProblem] = useState<string | null>(null);
  const [backdrop, setBackdrop] = useState<StageBackdrop | null>(null);
  const show = (next: StageBackdrop, own?: File): void => {
    stage.setBackdrop(next, own).then(() => { setBackdrop(next); setProblem(null); }, (error: unknown) => { setProblem(said(error)); });
  };
  return (
    <section className="editor" aria-label="Look">
      <Problem>{problem}</Problem>
      {stage.wardrobe ? <Clothes {...props} wardrobe={stage.wardrobe} onProblem={setProblem} /> : <p className="editor-hint">This figure came without a package, so it has no other clothes and no sliders.</p>}
      <h3>Picture</h3>
      <Choice legend="Light" options={STAGE_LIGHTS} value={settings.light} onChoose={(light) => { engine.change({ light }); }} />
      <Choice legend="Drawn" options={STAGE_LOOKS} value={settings.look} onChoose={(look) => { engine.change({ look }); }} />
      <Choice legend="Backdrop" options={STAGE_BACKDROPS.filter(one => one !== 'picture')} value={backdrop} onChoose={show} />
      <div className="editor-row"><FileButton label="Your own picture" accept="image/*" onFile={(file) => { show('picture', file); }} /></div>
      {stage.room && <p className="editor-hint">The figure is in a room. The backdrop shows when it is not.</p>}
      <Choice legend="Quality" options={QUALITIES} value={settings.quality} name={one => QUALITY[one]} onChoose={(quality) => { engine.change({ quality }); }} />
      <p className="editor-hint">Another quality begins when the app is opened again.</p>
    </section>
  );
}

function Clothes({ project, wardrobe, onProblem }: EditorProps & { readonly wardrobe: Wardrobe; readonly onProblem: (why: string | null) => void }) {
  const world = useWorld(project);
  const chains = useMemo(() => chainsOf(world, project.assets), [world.avatar, project]);
  const kept = looksOf(world);
  const { springs } = kept;
  const [listed, setListed] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<string | null>(null);
  /** What she is changing into. Null when she is done, or when it did not work. */
  const [wanted, setWanted] = useState<Outfit | null>(null);
  const { garments, shape } = wanted ?? world.snapshot;

  const change = async (label: string, next: Outfit, go: () => Promise<void>, looks?: WorldLooks): Promise<void> => {
    onProblem(null);
    setWanted(next);
    try {
      await go();
      const { garments: worn, shape: built } = wardrobe.outfit;
      project.commit(label, (one) => {
        const dressed = { ...one, snapshot: { ...one.snapshot, garments: worn, shape: built } };
        return looks ? withLooks(dressed, looks) : dressed;
      });
    } catch (error) {
      onProblem(`${said(error)} The clothes stay as they are.`);
    } finally {
      // Somebody may have asked for the next change meanwhile.
      setWanted(now => (now === next ? null : now));
    }
  };
  const store = (label: string, next: WorldLooks): boolean => {
    const fits = canKeep(world, next);
    onProblem(fits ? null : TOO_MANY);
    if (fits) project.commit(label, one => withLooks(one, next));
    return fits;
  };
  const tune = (label: string, next: Readonly<Record<string, SpringTuning>>): void => {
    try { wardrobe.tune(next); } catch (error) { onProblem(said(error)); return; }
    store(label, { ...kept, springs: next });
  };
  const save = (id: string): void => { if (store(`Save ${title(id).toLowerCase()}`, { ...kept, looks: { ...kept.looks, [id]: wardrobe.saved() } })) setListed(id); };
  const slide = (id: string, to: number): void => {
    const next = { ...Object.fromEntries(Object.entries(shape).filter(([one]) => one !== id)), ...(to !== 0 && { [id]: to }) };
    void change(`Change ${title(id).toLowerCase()}`, { garments, shape: next }, () => wardrobe.wear({ shape: next }));
  };

  const slots = [...new Set(wardrobe.choices.map(({ slot }) => slot))];
  return (
    <>
      <h3>Clothes</h3>
      {slots.length === 0 && <p className="editor-hint">This figure brought nothing else to wear.</p>}
      {slots.map((slot) => {
        const choices = wardrobe.choices.filter(one => one.slot === slot).map(({ id }) => id);
        const on = choices.find(id => garments.includes(id)) ?? NOTHING;
        const others = garments.filter(id => !choices.includes(id));
        return (
          <Choice
            key={slot} legend={title(slot)} options={[NOTHING, ...choices]} value={on} name={id => (id === NOTHING ? 'Nothing' : title(id))}
            onChoose={(id) => {
              if (id === NOTHING) void change(`Take off ${title(on).toLowerCase()}`, { garments: others, shape }, () => wardrobe.takeOff(on));
              else void change(`Put on ${title(id).toLowerCase()}`, { garments: [...others, id], shape }, () => wardrobe.putOn(id));
            }}
          />
        );
      })}
      <p className="editor-hint" role="status">{wanted ? 'Changing …' : ''}</p>
      {wardrobe.sliders.length > 0 && <h3>Shape</h3>}
      {wardrobe.sliders.map(({ id, min, max }) => (
        <RangeField key={id} label={title(id)} value={shape[id] ?? 0} min={min} max={max} say={percent} onCommit={(to) => { slide(id, to); }} />
      ))}
      {wardrobe.sliders.length > 0 && (
        <div className="editor-row">
          <button type="button" disabled={Object.keys(shape).length === 0} onClick={() => { void change('Reset the shape', { garments, shape: {} }, () => wardrobe.wear({ shape: {} })); }}>Reset shape</button>
        </div>
      )}
      <h3>Looks</h3>
      <div className="editor-row" role="group" aria-label="Looks that came with the figure">
        {wardrobe.presets.map(({ id, ...outfit }) => (
          <button key={id} type="button" onClick={() => { void change(`Wear ${title(id).toLowerCase()}`, outfit, () => wardrobe.wear(outfit)); }}>{title(id)}</button>
        ))}
      </div>
      <NameForm
        label="Name" submit="Save look"
        onName={(name) => {
          const id = idOf(name);
          if (!id) onProblem('This name cannot be used. Begin it with a letter from A to Z.');
          else if (Object.hasOwn(kept.looks, id)) setReplacing(id);
          else save(id);
        }}
      />
      {replacing !== null && <Question yes="Replace it" onNo={() => { setReplacing(null); }} onYes={() => { setReplacing(null); save(replacing); }}>There is a look called {title(replacing)} already.</Question>}
      <PickList label="Saved looks" items={Object.keys(kept.looks).map(id => ({ id }))} selected={listed} empty="Your saved looks will be here. They belong to this world." onSelect={setListed} />
      {listed !== null && kept.looks[listed] && (
        <div className="editor-row" role="group" aria-label={title(listed)}>
          <button
            type="button" className="editor-main"
            onClick={() => {
              const look = kept.looks[listed]!;
              void change(`Wear ${title(listed).toLowerCase()}`, { garments: look.garments, shape: look.shape }, () => wardrobe.assume(look), { ...kept, springs: look.springs });
            }}
          >Wear it</button>
          <button type="button" onClick={() => { const { [listed]: _gone, ...looks } = kept.looks; store(`Remove ${title(listed).toLowerCase()}`, { ...kept, looks }); setListed(null); }}>Remove</button>
        </div>
      )}
      {chains.length > 0 && <h3>How things swing</h3>}
      {chains.map(({ id, ...bounds }) => (
        <div key={id} className="editor-box" role="group" aria-label={title(id)}>
          <h4>{title(id)}</h4>
          {(['stiffness', 'drag', 'gravity'] as const).map(key => (
            <RangeField
              key={key} label={title(key)} value={springs[id]?.[key] ?? 1} min={bounds[key].min} max={bounds[key].max} say={factor => `× ${factor.toFixed(2)}`}
              onCommit={(factor) => { tune(`Change how ${title(id).toLowerCase()} swings`, { ...springs, [id]: { ...springs[id], [key]: factor } }); }}
            />
          ))}
          <div className="editor-row"><button type="button" disabled={!springs[id]} onClick={() => { const { [id]: _gone, ...others } = springs; tune(`Reset ${title(id).toLowerCase()}`, others); }}>Reset {title(id).toLowerCase()}</button></div>
        </div>
      ))}
    </>
  );
}
