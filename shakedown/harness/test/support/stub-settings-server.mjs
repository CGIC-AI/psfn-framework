// A deployment's Garden settings API for the tier-flip tests: the product's own
// settings routes and owner-file save over a throwaway data directory. Whatever
// the product refuses (PATCH {capabilityTier} -> 400 wrong_owner, the OLD flip
// path) or normalizes on a save, the harness therefore meets here as well.
//
// Every route requires `Authorization: Bearer <adminToken>`. The server records
// a request log so tests can assert which path the flip actually used.

import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

import { buildAdminSettingsRoutes } from '../../../../src/operator/garden/routes/settings-routes.js';
import { AdminSettingsDataService } from '../../../../src/operator/garden/services/settings-service.js';
import { CAPABILITY_TIER_FILE_NAME } from '../../../../src/system/config/capability-tier-config.js';
import { createOwnerFileConfigStore } from '../../../../src/system/config/config-store.js';

const SETTINGS_SEED = new URL('../../../../config/settings.seed.json', import.meta.url);

function withoutDisabledTools(body) {
  const owner = JSON.parse(new URLSearchParams(body).get('configJson'));
  return new URLSearchParams({ configJson: JSON.stringify({ ...owner, disabledTools: [] }) }).toString();
}

/**
 * Start the server. Returns { baseUrl, log, getState, close }.
 *   owner: the capability-tier.json on disk, written exactly as given
 *   log:   [{ method, path }] in arrival order
 * `losesDisabledTools` models a deployment that accepts the write but does not
 * persist the operator's disabledTools.
 */
export async function startStubSettingsServer({
  owner,
  adminToken,
  transientReadFailures = 0,
  losesDisabledTools = false,
}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'settings-owner-'));
  const ownerFile = join(dataDir, CAPABILITY_TIER_FILE_NAME);
  writeFileSync(ownerFile, JSON.stringify(owner));
  copyFileSync(SETTINGS_SEED, join(dataDir, 'settings.json'));
  const routes = buildAdminSettingsRoutes({
    settingsService: new AdminSettingsDataService({
      config: {},
      configStore: createOwnerFileConfigStore({ dataDir }),
    }),
    withBody: async (req, _res, handle) => {
      const body = await text(req);
      handle(losesDisabledTools ? withoutDisabledTools(body) : body);
    },
  });
  const log = [];
  let remainingReadFailures = transientReadFailures;

  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    log.push({ method: req.method, path: pathname });
    if (req.headers.authorization !== `Bearer ${adminToken}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && remainingReadFailures > 0) {
      remainingReadFailures -= 1;
      res.writeHead(502).end();
      return;
    }
    for (const route of routes) {
      const params = route.method === req.method ? route.match(pathname) : null;
      if (params) {
        route.handle(req, res, params);
        return;
      }
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    log,
    getState: () => JSON.parse(readFileSync(ownerFile, 'utf8')),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
