import type { CorrelationMetadata } from '../../shared/contracts/runtime.js';
import { formatActiveDate, formatActiveDateTimeIso } from '../../shared/time/active-timezone.js';
import { evaluateCogSecMemoryCandidacy } from '../cogsec/memory-candidacy.js';
import { isInternalSessionId } from '../session/session-id.js';

export const CALENDAR_OWNERS = ['companion', 'partner', 'shared'] as const;
export const CALENDAR_STATES = ['tentative', 'planned', 'ongoing', 'completed', 'cancelled'] as const;

// Owner describes who is attending. Only the authenticated audience grants access.
export interface CalendarViewer {
  contactId: string;
  channelId: string;
  channels: string[];
  turnId: string;
}

export function calendarViewer(ctx?: Partial<CorrelationMetadata>): CalendarViewer | null {
  const contactId = ctx?.viewerMemorySubjectContactId?.trim();
  const channelId = ctx?.channelId?.trim();
  if (!channelId || !contactId || !ctx?.turnId || ctx.requestAudience !== 'primary_contact'
    || ctx.viewerTrustLevel !== 'primary' || ctx.requesterProvenance !== 'human'
    || ctx.viewerIsDirectMessage !== true || ctx.viewerChannelPrivacy !== 'private'
    || ctx.audienceChannelId || ctx.subagentId || ctx.shardId || isInternalSessionId(channelId)) return null;
  const channels = new Set([channelId]);
  for (const channel of ctx.ownConversation ?? []) {
    if (channel.sessionIds.length && !isInternalSessionId(channel.channelId)) channels.add(channel.channelId);
  }
  return { contactId, channelId, channels: [...channels], turnId: ctx.turnId };
}

type CalendarOwner = typeof CALENDAR_OWNERS[number];

export interface CalendarItem {
  title: string;
  owner: CalendarOwner;
  status: typeof CALENDAR_STATES[number];
  tags: string[];
  // All-day dates float on the local calendar. Timed events are stored as UTC instants.
  starts: string;
  ends: string;
  parent_id?: string | null;
}

export interface CalendarEntry extends CalendarItem {
  event_id: string;
  revision: number;
}

export interface CalendarRange {
  from: string;
  through: string;
  owner?: CalendarOwner;
  tag?: string;
  offset?: number;
  limit: number;
}

export interface CalendarStore {
  list(viewer: CalendarViewer, range: CalendarRange): Promise<CalendarEntry[]>;
  rolling(viewer: CalendarViewer, now: Date): Promise<CalendarEntry[]>;
  find(viewer: CalendarViewer, id: string): Promise<CalendarEntry | undefined>;
  create(viewer: CalendarViewer, item: CalendarItem): Promise<CalendarEntry>;
  update(viewer: CalendarViewer, entry: CalendarEntry): Promise<CalendarEntry>;
}

export function calendarDate(value: string): string {
  if (typeof value !== 'string' || value.startsWith('0000-') || !/^\d{4}-\d{2}-\d{2}$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error('Use a valid YYYY-MM-DD calendar date');
  }
  return value;
}

export function adjacentDate(day: string, delta: number): string {
  const d = new Date(calendarDate(day));
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function parseWhen(value: string): string {
  if (typeof value !== 'string') throw new Error('Calendar date required');
  calendarDate(value.slice(0, 10));
  if (value.length === 10) return value;
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) {
    throw new Error('Use a date or an ISO time with an explicit time zone offset');
  }
  const utc = new Date(value).toISOString();
  calendarDate(utc.slice(0, 10));
  return utc;
}

export function localWhen(value: string): string {
  return value.length === 10 ? value : formatActiveDateTimeIso(new Date(value));
}

export function calendarTag(raw: string): string {
  if (typeof raw !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/i.test(raw)) {
    throw new Error('Use short calendar tags such as trip, appointment, experience, or routine');
  }
  return raw.toLowerCase();
}

export function validateCalendarItem(item: CalendarItem, now: Date): CalendarItem {
  if (!CALENDAR_OWNERS.includes(item.owner) || !CALENDAR_STATES.includes(item.status)) {
    throw new Error('Invalid calendar owner or status');
  }
  if (!Array.isArray(item.tags) || !item.tags.length || item.tags.length > 8) {
    throw new Error('Provide one to eight calendar tags');
  }
  const tags = [...new Set(item.tags.map(calendarTag))].sort();
  if (typeof item.title !== 'string' || !item.title.trim() || item.title.length > 120
    || /[<>\p{Cc}\p{Cf}]/u.test(item.title)) throw new Error('Use a short plain-text calendar title');
  const title = item.title.trim().replace(/\s+/g, ' ');
  const decision = evaluateCogSecMemoryCandidacy({ text: title, tags, type: 'episodic', sourceType: 'tool_write' });
  if (decision.disposition !== 'allow') throw new Error('Calendar title rejected by memory policy');
  const starts = parseWhen(item.starts);
  const ends = parseWhen(item.ends);
  if (starts.length !== ends.length || ends < starts) throw new Error('Use ordered dates or ordered timestamps');
  const current = starts.length === 10 ? formatActiveDate(now) : now.toISOString();
  if ((item.status === 'completed' && ends > current)
    || (item.status === 'ongoing' && (starts > current || ends < current))) {
    throw new Error('Future activity cannot be recorded as lived. Check the dates and status.');
  }
  return { title, owner: item.owner, status: item.status, tags, starts, ends,
    ...(item.parent_id ? { parent_id: item.parent_id } : {}) };
}
