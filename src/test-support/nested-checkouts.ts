import { promiseHooks } from 'node:v8';
import pg from 'pg';

import { PostgresPoolOwner, runWithPostgresPoolOwner } from '../persistence/postgres/pool-owner.js';

/** One connection between its checkout and its release. */
interface Checkout {
  readonly pool: pg.Pool;
  readonly at: string;
  released: boolean;
}

type Checkouts = readonly Checkout[];

type AnyFunction = (...args: unknown[]) => unknown;

const NONE: Checkouts = [];

function callSite(): string {
  return (new Error().stack ?? '')
    .split('\n')
    .filter(line => line.includes('/src/') && !line.includes('nested-checkouts') && !line.includes('persistence/postgres.ts'))
    .slice(0, 3)
    .map(line => line.trim())
    .join(' ');
}

/**
 * Runs `operation` like one process of the deployment, where all stores share
 * the pools of a PostgresPoolOwner, and fails when code asks for a connection
 * while the code that waits for it already holds one of the same pool. As many
 * such callers as the pool has connections wait for one another until the
 * checkout times out, and with them everybody else who needs that pool.
 *
 * What an async function holds follows its awaits: it is known to every call
 * it makes, and to its caller when it returns without a release. Calls that
 * only run beside a holder (the other entries of a `Promise.all`) are not
 * affected. Two cases count although nothing waits: a call the holder makes
 * without awaiting it, and code that awaits a promise a holder resolved.
 *
 * Only pools created inside `operation` are watched.
 */
export async function withoutNestedCheckouts<T>(operation: () => Promise<T>): Promise<T> {
  // What the running code holds, what a promise's continuation will hold, and
  // what a settled promise hands to the code that awaits it.
  let held = NONE;
  const heldByContinuation = new WeakMap<Promise<unknown>, Checkouts>();
  const handedOver = new WeakMap<Promise<unknown>, Checkouts>();
  const awaited = new WeakMap<Promise<unknown>, Promise<unknown>>();
  const checkingOut = new WeakSet<Promise<unknown>>();
  const nested: Error[] = [];

  const stopHooks = promiseHooks.createHook({
    init(promise, parent: Promise<unknown> | undefined) {
      if (held.length > 0) heldByContinuation.set(promise, held);
      if (parent) awaited.set(promise, parent);
    },
    before(promise) {
      const parent = awaited.get(promise);
      const own = heldByContinuation.get(promise) ?? NONE;
      const received = (parent && handedOver.get(parent)) ?? NONE;
      held = [...new Set([...own, ...received])].filter(checkout => !checkout.released);
    },
    after() {
      held = NONE;
    },
    settled(promise) {
      // A checkout settles wherever a connection became free, not in the code that asked for it.
      if (!checkingOut.has(promise) && held.length > 0) handedOver.set(promise, held);
    },
  }) as unknown as () => void;

  const prototype = pg.Pool.prototype as unknown as { connect: AnyFunction };
  const { connect } = prototype;
  prototype.connect = function connectOnce(this: pg.Pool, ...args: unknown[]): unknown {
    const first = held.find(checkout => checkout.pool === this && !checkout.released);
    if (first) {
      const error = new Error(
        `Asked for a second connection of the same pool ${callSite()} while holding the one taken ${first.at}`,
      );
      nested.push(error);
      const [callback] = args;
      if (typeof callback !== 'function') return Promise.reject(error);
      callback(error);
      return undefined;
    }
    if (args.length > 0) return connect.apply(this, args);
    const checkout: Checkout = { pool: this, at: callSite(), released: false };
    const connecting = connect.call(this) as Promise<pg.PoolClient>;
    checkingOut.add(connecting);
    handedOver.set(connecting, [checkout]);
    connecting.then((client) => {
      const release = client.release.bind(client);
      client.release = (error) => {
        checkout.released = true;
        release(error);
      };
    }, () => {
      checkout.released = true;
    });
    return connecting;
  };

  const owner = new PostgresPoolOwner('test');
  try {
    const result = await runWithPostgresPoolOwner(owner, operation);
    if (nested[0]) throw nested[0];
    return result;
  } catch (error) {
    // Whatever else went wrong most likely followed from the refused connection.
    throw nested[0] ?? error;
  } finally {
    prototype.connect = connect;
    stopHooks();
    await owner.close();
  }
}
