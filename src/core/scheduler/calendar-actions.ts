import { Type, type Static, type TObject } from '@sinclair/typebox';
import { getRequestContext } from '../../primitives/llm/request-context.js';
import { formatActiveDate, resolveActiveTimezone } from '../../shared/time/active-timezone.js';
import {
  adjacentDate, calendarDate, calendarTag, calendarViewer, localWhen, validateCalendarItem,
  CALENDAR_OWNERS, CALENDAR_STATES, type CalendarEntry, type CalendarStore,
} from './calendar.js';

export const calendarFields = {
  event_id: Type.Optional(Type.String({ description: 'Calendar entry id from calendar_list.' })),
  revision: Type.Optional(Type.Integer({ minimum: 1 })),
  starts: Type.Optional(Type.String({ description: 'YYYY-MM-DD, or ISO time with offset.' })),
  ends: Type.Optional(Type.String({ description: 'Inclusive last day or end instant. Defaults to starts.' })),
  owner: Type.Optional(Type.Union(CALENDAR_OWNERS.map(owner => Type.Literal(owner)))),
  status: Type.Optional(Type.Union(CALENDAR_STATES.map(state => Type.Literal(state)))),
  tags: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 8,
    description: 'Use routine for chores, important for priority, trip for a visit, experience for an outing.' })),
  parent_id: Type.Optional(Type.String({ description: 'Link an outing to its trip. Empty string detaches it.' })),
  from: Type.Optional(Type.String({ description: 'First local date, YYYY-MM-DD.' })),
  through: Type.Optional(Type.String({ description: 'Last local date, YYYY-MM-DD.' })),
  tag: Type.Optional(Type.String()),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
};

type CalendarParams = Static<TObject<typeof calendarFields>> & {
  title?: string;
  limit?: number;
};

function checkId(id: string): void {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
    throw new Error('Use a calendar id returned by calendar_list');
  }
}

function localEntry(entry: CalendarEntry): CalendarEntry {
  return { ...entry, starts: localWhen(entry.starts), ends: localWhen(entry.ends) };
}

export async function runCalendarAction(
  store: CalendarStore | undefined,
  action: 'calendar_list' | 'calendar_create' | 'calendar_update',
  params: CalendarParams,
  now = new Date(),
): Promise<string> {
  const viewer = calendarViewer(getRequestContext());
  if (!viewer) throw new Error('Calendar requires a verified private primary conversation');
  if (!store) throw new Error('Calendar unavailable');
  const timezone = resolveActiveTimezone();
  if (action === 'calendar_list') {
    const today = formatActiveDate(now);
    const from = calendarDate(params.from ?? adjacentDate(today, -1));
    const through = calendarDate(params.through ?? (params.from ? from : adjacentDate(today, 1)));
    if (from > through) throw new Error('Calendar range ends before it starts');
    if (params.owner !== undefined && !CALENDAR_OWNERS.includes(params.owner)) throw new Error('Invalid owner');
    const limit = params.limit ?? 32;
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Invalid calendar page');
    }
    const entries = await store.list(viewer, {
      from, through, owner: params.owner, tag: params.tag === undefined ? undefined : calendarTag(params.tag),
      limit: limit + 1, offset,
    });
    return JSON.stringify({ timezone, from, through, entries: entries.slice(0, limit).map(localEntry),
      ...(entries.length > limit ? { next_offset: offset + limit } : {}) });
  }

  let prior: CalendarEntry | undefined;
  if (action === 'calendar_update') {
    checkId(params.event_id ?? '');
    prior = await store.find(viewer, params.event_id!);
    if (!prior || prior.revision !== params.revision) throw new Error('Read the current calendar entry before updating');
    if ([params.title, params.owner, params.tags, params.starts, params.ends, params.status, params.parent_id]
      .every(value => value === undefined)) throw new Error('Supply a calendar change');
    if (params.starts !== undefined && params.ends === undefined && prior.starts !== prior.ends) {
      throw new Error('Specify both ends when moving a date range');
    }
  }
  const parent = params.parent_id ?? prior?.parent_id;
  if (parent) checkId(parent);
  const starts = params.starts ?? prior?.starts;
  const owner = params.owner ?? prior?.owner;
  if (!starts || !owner) throw new Error('Calendar requires starts and owner');
  const item = validateCalendarItem({
    starts, ends: params.ends ?? (params.starts ? starts : prior?.ends ?? starts),
    title: params.title ?? prior?.title ?? '', tags: params.tags ?? prior?.tags ?? [],
    owner, status: params.status ?? prior?.status ?? 'planned',
    ...(parent ? { parent_id: parent } : {}),
  }, now);
  const entry = prior
    ? await store.update(viewer, { ...item, event_id: prior.event_id, revision: prior.revision })
    : await store.create(viewer, item);
  return JSON.stringify({ timezone, entry: localEntry(entry) });
}
