"use client";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { apiErrorMessage } from "./http";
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
      const r = await fetch("/api/merchant/catalog");
      if (!r.ok) throw new Error(apiErrorMessage("The merchant catalogue", r.status, await r.json().catch(() => undefined)));
      return (await r.json()) as Catalog;
    },
    staleTime: 5 * 60_000,
  });
}
