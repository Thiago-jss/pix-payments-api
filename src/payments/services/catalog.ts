export interface CatalogItem {
  productId: string;
  amountCents: number;
  currency: 'BRL';
}

/** Server-owned catalog: the client chooses a product, never a price. */
const CATALOG: ReadonlyMap<string, CatalogItem> = new Map([
  ['digital-guide', { productId: 'digital-guide', amountCents: 3990, currency: 'BRL' }],
]);

export function findCatalogItem(productId: string): CatalogItem | undefined {
  return CATALOG.get(productId);
}
