// ── Slot price resolution (lomm1) ──
// The single answer to "what does this slot cost right now, and why" for a
// models.json slot: LLM-client booking and admission, intake screener rows,
// historical budget repricing and the ICP cost breaker read it through
// model-budget.ts. Embedding rates read it once when the embedding provider is
// built. Jev decisions are priced by their own decision-backend setting.
//
// Order: a fresh catalogue price of the slot's upstream provider, then the
// owner's published-price `cost` from models.json, else unknown. The catalogue
// comes first because a hand-typed owner price goes stale silently (release
// pricing, protective placeholders), and the owner direction is that calls are
// booked at the model's current price. A stale catalogue price is not used:
// the slot falls back to its owner price or is unknown, and the refresher
// reports it.

import type {
  CanonicalProviderRegistry,
  ModelRegistryEntry,
  ModelRegistryPricingPolicy,
} from '../../../shared/contracts/runtime.js';
import type { ModelUsageCostRates } from '../../../shared/telemetry/model-usage-accounting.js';
import { resolveOpenRouterProviderOrder } from '../openrouter-provider-order.js';
import type { CatalogPricingReference, CompleteUsdRates } from './upstream-endpoint-price.js';

export type SlotPriceSource = 'catalog' | 'owner' | 'unknown';

export interface CatalogPriceQuote {
  slotKey: string;
  catalogModel: string;
  upstreamProvider: string;
  endpointTag: string;
  rates: CompleteUsdRates;
  cacheReadListed: boolean;
  cacheWriteListed: boolean;
  fetchedAtMs: number;
}

/** A cache bucket the upstream endpoint lists no price for. */
export type CacheRateBucket = 'cacheRead' | 'cacheWrite';

export interface ResolvedSlotPrice {
  source: SlotPriceSource;
  /** Absent when unknown; owner rates may be partial (an unpriced bucket stays unknown). */
  rates?: ModelUsageCostRates;
  catalog?: Pick<CatalogPriceQuote, 'catalogModel' | 'upstreamProvider' | 'endpointTag' | 'fetchedAtMs'> & {
    /**
     * Cache buckets the endpoint lists no price for, billed at its prompt
     * rate: no cache discount and no cache-write surcharge. Carried to the
     * operator's price status and to every usage row it prices.
     */
    cacheBilledAtPromptRate?: CacheRateBucket[];
  };
  /** A catalogue reference exists but its quote is missing or too old to use. */
  catalogUnavailable?: 'missing' | 'stale';
}

/** Lookup of current catalogue prices; implemented by the gateway's price book. */
export interface ModelPriceBookPort {
  resolve(entry: ModelRegistryEntry, atMs: number): ResolvedSlotPrice;
}

const OPENROUTER_PROVIDER_TYPE = 'openrouter';
const MINUTE_MS = 60_000;

function isOpenRouterProvider(
  providerId: string,
  providerRegistry: CanonicalProviderRegistry | undefined,
): boolean {
  const normalized = providerId.trim().toLowerCase();
  const configured = providerRegistry?.providers.find(provider => provider.id.trim().toLowerCase() === normalized);
  return configured ? configured.type === OPENROUTER_PROVIDER_TYPE : normalized === OPENROUTER_PROVIDER_TYPE;
}

function authorSlug(catalogModel: string): string {
  return catalogModel.split('/')[0]?.trim().toLowerCase() ?? '';
}

/** What decides, beside the slot itself, who serves it. */
export interface CatalogReferenceConfig {
  providerRegistry?: CanonicalProviderRegistry;
  openRouterProviderOrder?: string[];
}

/**
 * The catalogue model and upstream endpoint a slot is priced from, or none
 * when the slot has no catalogue identity (a local or private endpoint).
 */
export function resolveCatalogReference(
  entry: ModelRegistryEntry,
  config: CatalogReferenceConfig,
): CatalogPricingReference | undefined {
  const onOpenRouter = isOpenRouterProvider(entry.identity.provider, config.providerRegistry);
  const catalogModel = entry.pricing?.catalogModel
    ?? (onOpenRouter
      ? entry.identity.model.trim().replace(/^openrouter\//u, '')
      : undefined);
  if (!catalogModel || !catalogModel.includes('/')) return undefined;
  if (entry.pricing?.upstreamProvider) return { catalogModel, upstreamProviders: [entry.pricing.upstreamProvider] };
  // Without the owner's explicit choice, the providers OpenRouter is asked to
  // try, in that order, then the model vendor. It may fall back to another one,
  // and then reports what the call really cost.
  const order = resolveOpenRouterProviderOrder(entry.routing?.providerOrder, onOpenRouter ? config : {});
  return {
    catalogModel,
    upstreamProviders: [
      ...order.map(provider => provider.trim().toLowerCase()).filter(Boolean),
      authorSlug(catalogModel),
    ],
  };
}

/** An explicit zero rate is known pricing (a free route); only an absent or invalid rate is unknown. */
function toNonNegativeRate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/** The owner's published-price `cost`, bucket by bucket; undefined when nothing usable is set. */
export function resolveOwnerCostRates(entry: ModelRegistryEntry): ModelUsageCostRates | undefined {
  if (!entry.cost) return undefined;
  const currency = typeof entry.cost.currency === 'string'
    ? entry.cost.currency.trim().toUpperCase()
    : 'USD';
  if (currency !== 'USD') return undefined;
  const rates: ModelUsageCostRates = { currency };
  const input = toNonNegativeRate(entry.cost.inputPer1MUsd);
  const output = toNonNegativeRate(entry.cost.outputPer1MUsd);
  const cacheRead = toNonNegativeRate(entry.cost.cacheReadPer1MUsd);
  const cacheWrite = toNonNegativeRate(entry.cost.cacheWritePer1MUsd);
  if (input !== undefined) rates.inputPer1MUsd = input;
  if (output !== undefined) rates.outputPer1MUsd = output;
  if (cacheRead !== undefined) rates.cacheReadPer1MUsd = cacheRead;
  if (cacheWrite !== undefined) rates.cacheWritePer1MUsd = cacheWrite;
  return Object.keys(rates).length > 1 ? rates : undefined;
}

function cacheBilledAtPromptRate(quote: CatalogPriceQuote): CacheRateBucket[] {
  return [
    ...(quote.cacheReadListed ? [] : ['cacheRead' as const]),
    ...(quote.cacheWriteListed ? [] : ['cacheWrite' as const]),
  ];
}

function sameReference(quote: CatalogPriceQuote, reference: CatalogPricingReference): boolean {
  return quote.catalogModel === reference.catalogModel
    && reference.upstreamProviders.includes(quote.upstreamProvider);
}

/** Pure resolution over one slot's quote; `atMs` is when the priced attempt started. */
export function resolveSlotPrice(input: {
  entry: ModelRegistryEntry;
  config: CatalogReferenceConfig;
  policy: ModelRegistryPricingPolicy | undefined;
  quote: CatalogPriceQuote | undefined;
  atMs: number;
}): ResolvedSlotPrice {
  const reference = input.policy?.catalogRefresh.enabled
    ? resolveCatalogReference(input.entry, input.config)
    : undefined;
  let catalogUnavailable: ResolvedSlotPrice['catalogUnavailable'];
  if (reference && input.policy) {
    const quote = input.quote && sameReference(input.quote, reference) ? input.quote : undefined;
    const maxAgeMs = input.policy.catalogRefresh.maxAgeMinutes * MINUTE_MS;
    if (quote && input.atMs - quote.fetchedAtMs <= maxAgeMs) {
      const atPromptRate = cacheBilledAtPromptRate(quote);
      return {
        source: 'catalog',
        rates: { ...quote.rates },
        catalog: {
          catalogModel: quote.catalogModel,
          upstreamProvider: quote.upstreamProvider,
          endpointTag: quote.endpointTag,
          fetchedAtMs: quote.fetchedAtMs,
          ...(atPromptRate.length > 0 ? { cacheBilledAtPromptRate: atPromptRate } : {}),
        },
      };
    }
    catalogUnavailable = quote ? 'stale' : 'missing';
  }
  const owner = resolveOwnerCostRates(input.entry);
  if (owner) return { source: 'owner', rates: owner, ...(catalogUnavailable ? { catalogUnavailable } : {}) };
  return { source: 'unknown', ...(catalogUnavailable ? { catalogUnavailable } : {}) };
}
