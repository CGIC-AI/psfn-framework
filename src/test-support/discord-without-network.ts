import { fromAny } from '@total-typescript/shoehorn';

/**
 * discord.js with a client that never connects, for `vi.mock('discord.js', …)`. The adapter under
 * test starts as in production; the test hands it the messages.
 */
export async function discordWithoutNetwork(
  importOriginal: () => Promise<unknown>,
): Promise<typeof import('discord.js')> {
  return {
    ...await importOriginal() as typeof import('discord.js'),
    Client: fromAny(class {
      user = { id: '900000000000000009', username: 'companion', displayName: 'Companion' };
      channels = { fetch: async () => null, cache: { get: () => undefined } };
      isReady = () => false;
      on = () => undefined;
      once = () => undefined;
    }),
  };
}
