// The contact the product keeps for the harness's own API principal.

const HARNESS_CONTACT_SQL = `
  select c.id, c.trust_level
  from contacts c
  join contact_channel_ids i on i.contact_id = c.id
  where i.channel = 'api' and i.channel_user_id = $1
`;

/**
 * Resolve the harness's contact id, or stop the run. A deployment creates the
 * contact on the harness's first turn, with trust `public`, and withholds
 * personal reads from it: the cases that order such a read would then fail for
 * the missing setup, not for the product. Raising trust is the operator's
 * decision, so the harness only names the command.
 */
export async function requireHarnessContact({ pgAll, principalId, contactsUrl, sendFirstTurn }) {
  const readContact = async () => (await pgAll(HARNESS_CONTACT_SQL, [principalId]))[0];
  let contact = await readContact();
  if (!contact) {
    await sendFirstTurn();
    contact = await readContact();
  }
  if (!contact) {
    throw new Error(`the first harness turn left no contact for api:${principalId}; does the chat API answer it?`);
  }
  if (contact.trust_level === 'public') {
    throw new Error(
      `the harness contact ${contact.id} (api:${principalId}) has trust "public", so the product withholds personal `
      + 'reads from it. Raise it once with the operator credential, then run again: '
      + `curl -fsS -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' `
      + `-d '{"trustLevel":"regular"}' '${contactsUrl}/${encodeURIComponent(contact.id)}'`,
    );
  }
  return contact.id;
}
