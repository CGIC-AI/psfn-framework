import type { ActionPage, ActionResult, AddressRefusal, Command } from '@cgic/psfn-embodiment/actions';
import type { SaveStatus } from './project.js';
import type { SaveFailure } from './open-project.js';

/** `quiet_joy` and `headShake` as somebody would write them. */
export const title = (word: string): string => {
  const plain = word.replaceAll(/_|-|(?<=[a-z])(?=[A-Z])/gu, ' ').trim().toLowerCase();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
/** What the person calls a world. One that was never named is called after its id, in which spaces had to go. */
export const worldTitle = (id: string, name?: string): string => name ?? id.replaceAll('-', ' ');

export const said = (error: unknown): string => (error instanceof Error && error.message ? error.message : 'Something went wrong.');

type Result = ActionResult | Parameters<NonNullable<ActionPage['onResult']>>[0];
type End = ActionResult['status'] & ('rejected' | 'succeeded' | 'failed' | 'cancelled');
type Reason = Extract<Result, { reason: string }>['reason'];

function what(command: Command): string {
  switch (command.action) {
    case 'lookAt': return command.target === 'viewer' ? 'Look at you' : 'Look there';
    case 'express': return title(command.name);
    case 'gesture': return title(command.name);
    case 'say': return 'Say a line';
    case 'reach': return `Reach with the ${command.hand} hand`;
    case 'moveTo': return 'Walk there';
    case 'sit': return 'Sit down';
    case 'stand': return 'Stand up';
    case 'pickUp': return 'Pick it up';
    case 'place': return 'Put it down';
  }
}
const WHY: Readonly<Record<Reason, string>> = {
  unsupported: 'this figure cannot do that',
  busy: 'something else is still going on there',
  missingTarget: 'the target is not there',
  audioUnavailable: 'sound is off',
  localStop: 'everything is stopped',
  blocked: 'something is in the way',
  unreachable: 'it is too far away',
  timeout: 'it took too long',
  streamError: 'the sound broke off',
  interrupted: 'something else came first',
  disconnected: 'the controller is gone',
  denied: 'you have not allowed that',
};
const ENDS: Readonly<Record<End, string>> = { succeeded: 'done', failed: 'did not work', rejected: 'not now', cancelled: 'ended early' };

/** How a request ended, or null while it has not. */
export function outcome(result: Result, command: Command | undefined): string | null {
  if (result.status === 'accepted' || result.status === 'running') return null;
  const subject = command ? what(command) : 'A request of the controller';
  return `${subject}: ${ENDS[result.status]}${'reason' in result ? `, because ${WHY[result.reason]}` : ''}.`;
}

export const STATUS: Readonly<Record<SaveStatus, string>> = {
  saved: 'Saved', dirty: 'Not saved yet', saving: 'Saving …', failed: 'Could not save', readOnly: 'Read only',
};
export const NOT_SAVED: Readonly<Record<SaveFailure, string>> = {
  conflict: 'Another tab has saved a newer version.',
  readOnly: 'Another tab is editing this world.',
  quota: 'The storage of this browser is full. Your last save is still there.',
  missing: 'A file of this world cannot be found.',
  invalid: 'Something in this world refers to something that is not there.',
  failed: 'This browser could not store the world. It will be tried again.',
};
export const NO_ADDRESS: Readonly<Record<AddressRefusal | 'token', string>> = {
  invalid: 'This is no address of a controller. It begins with wss://, or with ws:// on this computer, and has nothing after the path.',
  insecure: 'Outside this computer only encrypted addresses work: wss://.',
  unlisted: 'You have not approved this address yet.',
  page: 'A page at this address may not connect to a controller. It has to be opened from https or from this computer.',
  token: 'Enter the token that the controller shows, without spaces.',
};
