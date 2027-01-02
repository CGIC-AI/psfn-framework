import { useCallback, useEffect, useRef, useState } from 'react';
import { CLIP_SCHEMA, LONGEST_CLIP, parseClip, type Clip } from '@cgic/psfn-embodiment/worlds';
import { said, title } from '../words.js';
import {
  addClip, addKey, changeKey, copyKey, dropKey, freeClip, moveKey, openWith, putClip, removeClip, renameClip, SECOND, secondsOf, setLength, strangeTo, withoutFocus,
  type Changed,
} from './clip-steps.js';
import { readJson, saveJson, stemOf, wrongFile } from './files.js';
import { idOf } from './names.js';
import { KeyFields } from './key-fields.js';
import { FileButton, NameForm, NumberField, Problem, Question, SavedList, Switch } from './parts.js';
import { isUnsaved } from './pose-steps.js';
import type { EditorProps } from './props.js';
import { Timeline } from './timeline.js';
import { useEditing, useHeard, useWorld } from './use.js';

const CANNOT = 'This motion cannot be shown right now: the figure cannot be posed, or one of the poses does not fit it.';

export function MotionPanel({ project, stage, stopped = false }: EditorProps) {
  const { clips, poses, scene, snapshot } = useWorld(project);
  const { editing, failed } = useEditing(stage);
  const player = editing?.clips;
  useHeard(player?.onChange);
  const [problem, setProblem] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [start, setStart] = useState(0);
  const [loop, setLoop] = useState(false);
  const [asking, setAsking] = useState<{ readonly text: string; readonly go: () => void } | null>(null);

  const clip = clips.find(({ id }) => id === chosen) ?? clips[0];
  const shown = player?.state && clip && player.state.clip === clip.id ? player.state : null;
  const mark = Math.min(clip?.duration ?? 0, Math.round(shown?.tick ?? start));
  const index = Math.min(selected, (clip?.keys.length ?? 1) - 1);

  // She goes back to her own movements when the panel is left, or to the pose that she held before.
  const rest = useCallback((): void => { player?.stop(); }, [player]);
  useEffect(() => rest, [rest]);
  useEffect(() => { if (stopped) player?.pause(); }, [player, stopped]);
  /** What is on the stage follows every edit, also one that is taken back. */
  const looks = JSON.stringify(clip && [clip, clip.keys.map(({ pose }) => poses.get(pose))]);
  const before = useRef(looks);
  useEffect(() => {
    if (before.current === looks) return;
    before.current = looks;
    if (!player?.state) return;
    if (!clip || player.state.clip !== clip.id) { rest(); return; }
    const { playing, tick } = player.state;
    if (!player.seek(clip, poses, Math.min(tick, clip.duration))) setProblem(CANNOT); else if (playing) player.play(loop);
  });

  if (failed) return <section className="editor" aria-label="Motion"><Problem>{failed}</Problem></section>;
  if (!player) return <section className="editor" aria-label="Motion"><p className="editor-hint">Loading …</p></section>;

  const calm = snapshot.posture === 'standing' && snapshot.pose === undefined;
  const saved = [...poses.keys()].filter(id => !isUnsaved(id));
  const choose = (id: string): void => { rest(); setChosen(id); setSelected(0); setStart(0); setProblem(null); };
  const seek = (tick: number): boolean => {
    setStart(tick);
    const done = clip !== undefined && player.seek(clip, poses, tick);
    setProblem(done ? null : CANNOT);
    return done;
  };
  const edit = (label: string, next: Changed, then?: (next: Clip) => void): void => {
    if (typeof next === 'string') { setProblem(next); return; }
    setProblem(null);
    project.commit(label, world => putClip(world, next));
    then?.(next);
  };
  const create = (name: string): void => {
    if (!idOf(name)) { setProblem('This name cannot be used. Begin it with a letter from A to Z.'); return; }
    const id = freeClip(project.world, name);
    project.commit(`New motion ${title(id)}`, world => addClip(world, { schema: CLIP_SCHEMA, id, duration: 2 * SECOND, keys: [{ tick: 0, pose: saved[0]!, expressions: [] }] }));
    choose(id);
  };
  const rename = (from: string, name: string): void => {
    const to = idOf(name);
    if (!to) { setProblem('This name cannot be used. Begin it with a letter from A to Z.'); return; }
    if (title(to) === title(from)) return;
    if (clips.some(({ id }) => id === to)) { setProblem(`There is a motion called ${title(to)} already.`); return; }
    project.commit(`Rename ${title(from)}`, world => renameClip(world, from, to));
    choose(to);
  };
  const duplicate = (from: string): void => {
    const id = freeClip(project.world, from);
    project.commit(`Duplicate ${title(from)}`, world => addClip(world, { ...world.clips.find(one => one.id === from)!, id }));
    choose(id);
  };
  const take = (wanted: Clip): void => {
    const id = freeClip(project.world, wanted.id);
    project.commit(`Import ${title(id)}`, world => addClip(world, { ...wanted, id }));
    choose(id);
  };
  const open = async (file: File): Promise<void> => {
    try {
      const given = await readJson(file);
      const read = parseClip(given);
      if (!read) throw new Error(wrongFile(given, CLIP_SCHEMA));
      const strange = strangeTo(project.world, read);
      if (strange.poses.length > 0) throw new Error(`${stemOf(file)} needs poses that this world does not have: ${strange.poses.map(title).join(', ')}. Import them first.`);
      setProblem(null);
      if (strange.focus.length === 0) take(read);
      else setAsking({ text: `This motion looks at ${strange.focus.map(title).join(', ')}, which this room does not have. The eyes can go where they like instead.`, go: () => { take(withoutFocus(read, strange.focus)); } });
    } catch (error) { setProblem(said(error)); }
  };
  const play = (): void => {
    if (shown?.playing) { player.pause(); setStart(shown.tick); return; }
    if (seek(mark >= clip!.duration ? 0 : mark)) player.play(loop);
  };
  const stop = (): void => { rest(); setStart(0); };

  return (
    <section className="editor" aria-label="Motion">
      <Problem>{problem}</Problem>
      {asking && <Question yes="Import it" onNo={() => { setAsking(null); }} onYes={() => { setAsking(null); asking.go(); }}>{asking.text}</Question>}
      {clip && (
        <div role="group" aria-label={title(clip.id)} className="editor-stack">
          <h3>{title(clip.id)}</h3>
          <div className="editor-row" role="group" aria-label="Playback">
            <button type="button" className="editor-main" disabled={stopped} onClick={play}>{shown?.playing ? 'Pause' : 'Play'}</button>
            <button type="button" disabled={!shown} onClick={stop}>Stop</button>
            <Switch label="Loop" on={loop} onChange={(on) => { setLoop(on); if (shown?.playing) player.play(on); }} />
            <output className="editor-time">{secondsOf(mark)} of {secondsOf(clip.duration)}</output>
          </div>
          <Timeline
            clip={clip} mark={mark} selected={index} onSelect={setSelected} onMark={seek}
            onMove={(at, tick) => { edit(`Move key ${at + 1}`, moveKey(clip, at, tick)); }} onRemove={(at) => { edit(`Delete key ${at + 1}`, dropKey(clip, at), () => { setSelected(at - 1); }); }}
          />
          <div className="editor-row">
            <button
              type="button" onClick={() => { edit('Add a key', addKey(clip, poses, mark, clip.keys.filter(({ tick }) => tick <= mark).at(-1)!.pose), (next) => { setSelected(next.keys.findIndex(({ tick }) => tick === mark)); }); }}
            >Add key at {secondsOf(mark)}</button>
            <NumberField label="Length" unit="s" value={clip.duration / SECOND} step={0.5} max={LONGEST_CLIP / SECOND} onCommit={(seconds) => { edit('Change the length', setLength(clip, seconds)); }} />
          </div>
          <Switch
            label="Play it when this world is opened again" on={snapshot.activity?.clip === clip.id && !snapshot.activity.of} disabled={!calm && snapshot.activity?.clip !== clip.id}
            onChange={(on) => { project.commit(on ? `Open with ${title(clip.id)}` : 'Open without a motion', world => openWith(world, on ? clip.id : null, Date.now())); }}
          />
          <p className="editor-hint">{calm ? 'For one day, until you ask for something else.' : 'This needs a figure that stands and follows its own movements.'}</p>
          <KeyFields
            key={`${clip.id} ${index}`} name={`Key ${index + 1}`} first={index === 0} at={clip.keys[index]!} scene={scene}
            poses={saved.includes(clip.keys[index]!.pose) ? saved : [clip.keys[index]!.pose, ...saved]}
            onMove={(tick) => { edit(`Move key ${index + 1}`, moveKey(clip, index, tick)); }}
            onChange={(change) => { edit(`Change key ${index + 1}`, changeKey(clip, index, change)); }}
            onDuplicate={() => { edit(`Duplicate key ${index + 1}`, copyKey(clip, index, mark), (next) => { setSelected(next.keys.findIndex(({ tick }) => !clip.keys.some(key => key.tick === tick))); }); }}
            onRemove={() => { edit(`Delete key ${index + 1}`, dropKey(clip, index), () => { setSelected(index - 1); }); }}
          />
        </div>
      )}
      <h3>Motions</h3>
      {saved.length === 0 ? <p className="editor-hint">A motion is made of saved poses. Save one first.</p> : <NameForm label="Name" submit="New motion" onName={create} />}
      <SavedList
        label="Motions" items={clips.map(({ id, duration, keys }) => ({ id, note: `${secondsOf(duration)} · ${keys.length} ${keys.length === 1 ? 'key' : 'keys'}` }))}
        selected={clip?.id ?? null} empty="There is no motion yet." onSelect={choose} onRename={rename} onDuplicate={duplicate}
        onExport={(id) => { saveJson(`${id}.motion.json`, clips.find(one => one.id === id)); }}
        onRemove={(id) => { project.commit(`Remove ${title(id)}`, world => removeClip(world, id)); setSelected(0); setStart(0); }}
      />
      <div className="editor-row"><FileButton label="Import a motion" accept=".json,application/json" onFile={(file) => { void open(file); }} /></div>
    </section>
  );
}
