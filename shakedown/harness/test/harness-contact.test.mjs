#!/usr/bin/env node

// The harness talks to the product as one contact. It must know which one that
// is, and must not start while the product still withholds personal reads from it.

import assert from 'node:assert/strict';
import test from 'node:test';

import { viewerAdmitsSensitivity } from '../../../src/core/session/session-viewer-access.js';
import { TRUST_LEVELS } from '../../../src/system/trust/types.js';
import { requireHarnessContact } from '../lib/harness-contact.mjs';

/** A deployment that holds this contact, or creates it on the first turn. */
function deployment({ existing = null, createdByFirstTurn = null }) {
  let contact = existing;
  const turns = [];
  return {
    turns,
    resolve: () => requireHarnessContact({
      principalId: 'testing-harness',
      contactsUrl: 'https://garden.example.test/api/admin/contacts',
      pgAll: async (_sql, params) => {
        assert.deepEqual(params, ['testing-harness']);
        return contact ? [contact] : [];
      },
      sendFirstTurn: async () => {
        turns.push('first turn');
        contact = createdByFirstTurn;
      },
    }),
  };
}

test('a run starts only for a contact the product lets read personal material', async () => {
  for (const trustLevel of TRUST_LEVELS) {
    const { resolve, turns } = deployment({ existing: { id: 'contact-7', trust_level: trustLevel } });
    // Every smoke case that reads personal material does so in a private room.
    if (viewerAdmitsSensitivity('personal', { trustLevel, channelVisibility: 'private' })) {
      assert.equal(await resolve(), 'contact-7', trustLevel);
    } else {
      await assert.rejects(resolve(), /contact-7/u, trustLevel);
    }
    assert.deepEqual(turns, [], 'an existing contact needs no extra turn');
  }
});

test('a fresh deployment gets its first turn and then the exact command that raises trust', async () => {
  const { resolve, turns } = deployment({
    createdByFirstTurn: { id: 'contact-8', trust_level: 'public' },
  });
  await assert.rejects(resolve(), (error) => {
    assert.match(error.message, /trust "public"/u);
    assert.match(error.message, /-X PATCH/u);
    assert.ok(error.message.includes('{"trustLevel":"regular"}'));
    assert.ok(error.message.includes('https://garden.example.test/api/admin/contacts/contact-8'));
    return true;
  });
  assert.deepEqual(turns, ['first turn']);
});

test('a first turn that creates no contact stops the run', async () => {
  await assert.rejects(deployment({}).resolve(), /no contact/u);
});
