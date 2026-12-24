import { describe, expect, it } from 'vitest';
import { validateGardenRequestMetadata } from '../../../../src/boundary/fleet-auth/request-capability-target.js';
import { MODEL_USAGE_GROUP_DIMENSIONS } from '../../../../src/shared/telemetry/model-usage-attribution.js';
import { resolveWikiDeepLink } from '../../routes/wiki/wiki-navigation';
import { accountingPageSearch, createDefaultAccountingState } from '../accounting/query-state';
import { buildDashboardAccountingPath } from '../dashboard/cost-window';
import { buildFleetCompanionCostPath, fleetCostPageSearch } from '../fleet/fleet-costs';
import { canonicalGardenDestination, canonicalMemoryPath, memoryDetailPath } from './canonical-routes';

const searchText = "Reader's notes + (draft)! ~ café";
const accounting = createDefaultAccountingState();
const everyFilter = {
  ...accounting,
  range: 'custom' as const,
  timezone: 'America/New_York',
  groupBy: ['provider', 'model'] as const,
  filters: Object.fromEntries(MODEL_USAGE_GROUP_DIMENSIONS.map(dimension => [dimension, searchText])),
};
const costPeriod = { ...accounting, range: 'custom' as const, timezone: 'America/New_York' };

/** What the server receives when somebody reloads the page, or opens it from a bookmark or in another tab. */
function reload(address: string): string {
  const url = new URL(new Request(`https://garden.example.test${address}`).url);
  return `${url.pathname}${url.search}`;
}

describe('addresses the Garden pages write themselves', () => {
  it.each([
    ['the token usage page as it opens', `/models${accountingPageSearch(accounting)}`],
    ['the token usage page with every filter', `/models${accountingPageSearch({ ...everyFilter, groupBy: [...everyFilter.groupBy] })}`],
    ['the dashboard link to it', buildDashboardAccountingPath('week')],
    ['the fleet link to it', buildFleetCompanionCostPath('unused', costPeriod, 'single')],
    ['its older address, rewritten', canonicalGardenDestination(
      '/charge-budget', accountingPageSearch({ ...everyFilter, groupBy: [...everyFilter.groupBy] }), '',
    )!],
    ['the fleet cost tab', `/models${fleetCostPageSearch(costPeriod, '?tab=fleet-costs')}`],
    ['the personal wiki', `/wiki${resolveWikiDeepLink('', []).canonicalSearch}`],
    ['a shared wiki', `/wiki${resolveWikiDeepLink('?scope=shared&site=garden', ['garden']).canonicalSearch}`],
    ['an older tools link', '/tools?surface=toolsets'],
    ['another view of the memories', canonicalMemoryPath('episodes')],
    ['the link from a contact to one memory', memoryDetailPath('mem 1/a&b')],
  ])('can be reloaded: %s', (_name, address) => {
    expect(() => validateGardenRequestMetadata({ rawTarget: reload(address), method: 'GET' })).not.toThrow();
  });

  it('still refuses a name no page writes', () => {
    expect(() => validateGardenRequestMetadata({ rawTarget: '/models?tab=models&undeclared=1', method: 'GET' }))
      .toThrow('query field undeclared is not declared');
  });

  it('keeps the tab or view a cost table stands on', () => {
    expect(new URLSearchParams(fleetCostPageSearch(costPeriod, '?tab=fleet-costs&range=day')).get('tab')).toBe('fleet-costs');
    const onTheFleetPage = new URLSearchParams(fleetCostPageSearch(costPeriod, '?view=costs'));
    expect([...onTheFleetPage.keys()]).toEqual(['view', 'range', 'timezone', 'bucket', 'since', 'until']);
  });
});
