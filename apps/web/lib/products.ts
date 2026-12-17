// The demo merchant's catalogue. Public: list prices quoted the same to everyone are effectively public (docs/sdk-e2e.md, "Privacy of the price").

export type ProductSlug = "quote" | "report";

export interface Product {
  readonly slug: ProductSlug;
  readonly path: `/api/merchant/${ProductSlug}`;
  readonly title: string;
  readonly blurb: string;
  /** Price in tokens (cUSDCMock, 6 decimals). */
  readonly price: string;
}

export const PRODUCTS: readonly Product[] = [
  {
    slug: "quote",
    path: "/api/merchant/quote",
    title: "BNB/USD quote",
    blurb: "A live-looking price quote. Priced to fit inside the default per-payment cap.",
    price: "1.50",
  },
  {
    slug: "report",
    path: "/api/merchant/report",
    title: "Order-flow report",
    blurb: "A premium report. Priced above the default per-payment cap, so the contract moves 0.",
    price: "8.00",
  },
];

export function productBySlug(slug: string): Product | undefined {
  return PRODUCTS.find((p) => p.slug === slug);
}
