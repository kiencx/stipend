"use client";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import type { Product } from "./products";

export interface Catalog {
  readonly payTo: Address;
  readonly chainId: number;
  readonly stipend: Address;
  readonly token: Address;
  readonly products: readonly Product[];
}

/** The demo merchant's public catalogue (address payments go to, products, list prices). */
export function useCatalog() {
  return useQuery({
    queryKey: ["catalog"],
    queryFn: async (): Promise<Catalog> => {
      const r = await fetch("/api/merchant/catalog", { cache: "no-store" });
      if (!r.ok) throw new Error(r.status === 503 ? "The demo merchant is not configured on this deployment." : `catalog: HTTP ${r.status}`);
      return (await r.json()) as Catalog;
    },
    staleTime: 5 * 60_000,
  });
}
