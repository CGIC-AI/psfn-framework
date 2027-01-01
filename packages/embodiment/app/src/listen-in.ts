import { parseCommand, type ActionResult, type ActionScheduler, type Command } from '@cgic/psfn-embodiment/actions';

/** The same scheduler, whose callers somebody else can hear as well: what they asked for and how it went. */
export function listenIn(scheduler: ActionScheduler, hear: (result: ActionResult, command: Command | undefined) => void): ActionScheduler {
  const connect: ActionScheduler['connect'] = (tell) => {
    const asked = new Map<string, Command>();
    const session = scheduler.connect((result) => { hear(result, asked.get(result.id)); tell(result); });
    return {
      ...session,
      submit(value) {
        const parsed = parseCommand(value);
        if (parsed.kind === 'command' && !asked.has(parsed.command.id)) asked.set(parsed.command.id, parsed.command);
        return session.submit(value);
      },
    };
  };
  return new Proxy(scheduler, {
    get(target, key) {
      if (key === 'connect') return connect;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
