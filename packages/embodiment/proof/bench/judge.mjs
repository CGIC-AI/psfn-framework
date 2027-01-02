// What a run of the bench says, against what it has to hold. Everything in milliseconds unless it says something else.

/** A run that qualifies a profile: two minutes to warm up and fifteen to measure, without hurry. */
export const FULL = { warm: 120, soak: 900 };
/** The first and the last five minutes, or a third of a shorter run. */
const WINDOW = 300;
const SHARE = 0.95;
const P95 = 1.25;

export function quantiles(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = share => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)] * 100) / 100;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), most: at(1) };
}

/** Pictures of a page that was in front all the time. The first one after a pause has waited through it. */
export function inFront(pictures, hidden) {
  return pictures.filter(({ at, interval }) => !hidden.some(({ from, to }) => at >= from && at - interval / 1000 < to));
}
const hiddenWithin = (hidden, from, to) => hidden.reduce((sum, one) => sum + Math.max(0, Math.min(one.to, to) - Math.max(one.from, from)), 0);

/** The pictures between two moments, in seconds since the measuring began. */
function stretch(pictures, hidden, from, to, budget) {
  const mine = pictures.filter(({ at }) => at >= from && at < to);
  const seconds = to - from - hiddenWithin(hidden, from, to);
  const scheduled = seconds * 1000 / budget;
  return {
    pictures: mine.length, scheduled: Math.round(scheduled), share: Math.round(Math.min(1, mine.length / scheduled) * 1e4) / 1e4, interval: quantiles(mine.map(one => one.interval)), called: quantiles(mine.map(one => one.called).filter(Number.isFinite)),
    simulation: quantiles(mine.map(one => one.simulationMs)), draw: quantiles(mine.map(one => one.drawMs)), gpu: quantiles(mine.map(one => one.gpuMs).filter(ms => ms >= 0)) ?? 'unavailable',
    steps: mine.reduce((sum, { steps }) => sum + steps, 0), leftOut: mine.reduce((sum, { dropped }) => sum + dropped, 0),
  };
}

/** The most there ever was of each number that was counted, and where it began and ended. */
function resources({ start, end, counted }) {
  const flat = (value, name = '') => (typeof value === 'number' ? [[name, value]] : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, one]) => flat(one, name ? `${name}.${key}` : key)) : []);
  const [first, last, all] = [new Map(flat(start)), new Map(flat(end)), counted.map(one => new Map(flat(one)))];
  return Object.fromEntries([...first].map(([name, value]) => [name, { start: value, end: last.get(name) ?? null, most: Math.max(value, last.get(name) ?? -Infinity, ...all.map(one => one.get(name) ?? -Infinity)) }]));
}

/**
 * `paced` are the intervals of an empty page in the same browser. Where these are not of the rate that is asked for, nothing
 * that follows says anything about the stage.
 */
export function judge(run, { hz = 60, paced, crashed = null, reopened = undefined }) {
  const budget = 1000 / hz;
  const pictures = inFront(run.pictures.map(row => Object.fromEntries(run.columns.map((name, at) => [name, row[at]]))), run.hidden);
  const whole = stretch(pictures, run.hidden, 0, run.soak, budget);
  const length = Math.min(WINDOW, run.soak / 3);
  const calm = quantiles(paced);
  const fits = calm !== null && Math.abs(calm.p50 - budget) < budget * 0.03 && calm.p95 < budget * P95;
  const lost = run.saves.filter(({ revision, found }) => found !== revision);
  const unfinished = run.played.filter(({ done, at, seconds }) => !done && at + seconds < run.soak);
  const criterion = (name, holds, found) => ({ name, outcome: holds ? 'passed' : 'failed', found });
  const criteria = [
    { name: `an empty page gets a picture every ${budget.toFixed(2)} ms`, outcome: fits ? 'passed' : 'blocked', found: calm },
    ...[criterion(`at least ${SHARE * 100} of 100 pictures that were due were drawn`, whole.share >= SHARE, whole.share),
      criterion(`95 of 100 pictures come within ${(budget * P95).toFixed(2)} ms`, whole.interval !== null && whole.interval.p95 <= budget * P95, whole.interval?.p95 ?? null),
    // A browser that does not keep the rate itself cannot show that the stage does.
    ].map(one => (fits ? one : { ...one, outcome: 'blocked' })),
    criterion('nothing crashed', crashed === null && run.errors.length === 0 && run.broken === null, [crashed, run.broken, ...run.errors].filter(Boolean)),
    criterion('nothing stays held', run.stuckAt.length === 0, run.stuckAt),
    criterion('everything she was asked for came to its end', unfinished.length === 0 && run.played.length > 0, unfinished.map(({ what, at }) => `${what} at ${Math.round(at)} s`)),
    criterion('no save is lost', run.saves.length > 0 && lost.length === 0 && (reopened === undefined || reopened?.revision === run.revision), { saves: run.saves.length, lost: lost.length, ...reopened !== undefined && { afterReload: reopened?.revision ?? null, last: run.revision } }),
  ];
  const long = run.warm >= FULL.warm && run.soak >= FULL.soak && !run.hurried;
  return {
    hz, budget, long, criteria,
    whole, first: stretch(pictures, run.hidden, 0, length, budget), last: stretch(pictures, run.hidden, run.soak - length, run.soak, budget), window: length,
    excluded: run.hidden.map(({ from, to }) => ({ from: Math.round(from * 10) / 10, seconds: Math.round((to - from) * 10) / 10 })),
    changes: run.level.changes, lowestSustained: run.level.lowestSustained, resources: resources(run), compositor: 'unavailable',
  };
}
