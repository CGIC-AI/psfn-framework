# Private calendar and rolling context

The companion needs to know what is happening this week even when the latest message has no useful search terms. The calendar holds dated entries. A small view of those entries accompanies the existing orientation and memory context on each eligible turn.

## One place for dates

Use the existing `schedule` tool for dates. A calendar entry is silent. A reminder is a separate request for an alert. Keep detailed itineraries in the wiki and personal recollections in episodic memory. The calendar can hold a short record of an outing even if no one planned it beforehand.

| Field | Meaning |
| --- | --- |
| `owner` | `companion`, `partner` or `shared`. Describes whose date it is. The authenticated viewer determines access. |
| `starts`, `ends` | A local date or a timestamp with an explicit offset. Use the same precision for both ends. All-day ranges include the last day. A single entry defaults to its start. |
| `status` | `tentative`, `planned` (default), `ongoing`, `completed` or `cancelled`. |
| `tags` | One to eight short labels. Use `trip` and `experience` for visits and outings. `important` raises priority. `routine`, `chore`, `chores`, `housekeeping`, `background` and `mundane` always suppress automatic display, including alongside `important`. |
| `parent_id` | Optional link to a larger event. A visit can have several outings. Use an empty string to detach an outing. |
| `event_id`, `revision` | Read these from the current entry before editing. A stale update fails. Read again before retrying. |

## A visit across several days

1. Once the dates are agreed, check for an existing entry with `calendar_list`. Create the shared plan with `calendar_create`.

   ```json
   {"action":"calendar_create","owner":"shared","title":"Coastal visit","starts":"2027-07-01","ends":"2027-07-08","tags":["trip"]}
   ```

2. On confirmed arrival, use `calendar_update` with the returned id and revision to set `status` to `ongoing`. A date on its own never changes attendance.
3. After a ferry ride, record a shared `completed` experience on the day it happened, linked to the visit. If there was a booking, update that entry. The known ride establishes familiarity with the ferry. It tells us nothing about familiarity with a particular landing.
4. If tomorrow's booking moves, update the dates on that entry. If it falls through, mark it `cancelled`. A past plan with no follow-up has an unknown outcome. Close the trip on departure and correct its dates if necessary.
5. Look up a specific date, including chores, with `calendar_list`. The default range covers yesterday through tomorrow. An explicit `from` alone selects one day. Use `through`, `tag`, `owner`, `limit` and the returned `next_offset` as needed.

## What reaches a reply

The runtime reads the scheduler's tenant database alongside normal memory retrieval. Each turn recomputes local days in the configured active timezone, including the weekday and progress through a confirmed visit such as “day 3 of 7”. All-day dates stay on their calendar day. Timed entries are stored as UTC instants. The read uses the foreground memory wait budget. A failed or late read is reported and omitted.

The view has up to two entries each for active events, confirmed recent experiences, yesterday's other entries, today's other entries, tomorrow and earlier experiences linked to an active event. Quiet tags are filtered before these slots are assigned. Upcoming items get space ahead of elapsed appointments. Closing or expiring a visit removes its extended window. Entries remain searchable after leaving the view.

Only a verified human primary contact in a private direct conversation can use the calendar. The current channel and any reverified channels in that person's conversation scope limit reads and edits. Calendar entries contribute confidential source references to the turn. Group, broadcast, delegated and unverified requests receive no private calendar. The rolling view is rebuilt for the turn and stays out of the reusable prompt prefix and chat messages.

The prompt asks the companion to record supported changes as they arise. New entries still depend on successful tool calls. There is no independent transcript extractor, automatic import of old notes or external calendar connection.

## Future sync

Start with a read-only, explicitly authorized calendar selection. Match provider, calendar and event identifiers to one internal entry. Carry source revision, time zone, occurrence and cancellation information through updates. Default imports to quiet until a tag or calendar is selected for automatic display. Imported bookings supply plans only. Preserve separately confirmed attendance and remove access to imported details when permission is withdrawn.
