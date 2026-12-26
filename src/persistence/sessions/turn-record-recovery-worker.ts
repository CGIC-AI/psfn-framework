import { on } from 'node:events';
import { constants, setPriority } from 'node:os';
import type { TurnRecordReadingReply, TurnRecordReadingRequest } from './turn-record-catch-up.js';
import { readTurnRecordFiles } from './turn-record-files.js';

// The companion answers people meanwhile.
setPriority(constants.priority.PRIORITY_LOW);

const requests = on(process, 'message', { close: ['disconnect'] }) as AsyncIterable<[TurnRecordReadingRequest]>;
const incoming = requests[Symbol.asyncIterator]();

async function nextRequest(): Promise<TurnRecordReadingRequest | undefined> {
  const { value, done } = await incoming.next();
  return done ? undefined : value[0];
}

function reply(message: TurnRecordReadingReply): void {
  // A companion that was killed needs no answer; the closed channel ends the loop below.
  if (process.connected) process.send!(message, () => undefined);
}

for (let request = await nextRequest(); request; request = await nextRequest()) {
  if (!('channelId' in request)) continue;
  try {
    for (const step of readTurnRecordFiles(request.sessionsDir, request.channelId, request.covered)) {
      reply({ step });
      const answer = await nextRequest();
      if (!answer || !('goOn' in answer) || !answer.goOn) break;
    }
    reply({ done: true });
  } catch (error) {
    const { message, code, stack } = error as NodeJS.ErrnoException;
    reply({ error: { message, ...(code ? { code } : {}), ...(stack ? { stack } : {}) } });
  }
}
