/** The providers OpenRouter is asked to try: the slot's own order, or the install's when the slot names none. */
export function resolveOpenRouterProviderOrder(
  slotOrder: readonly string[] | undefined,
  config: { openRouterProviderOrder?: readonly string[] },
): readonly string[] {
  return slotOrder ?? config.openRouterProviderOrder?.filter(Boolean) ?? [];
}
