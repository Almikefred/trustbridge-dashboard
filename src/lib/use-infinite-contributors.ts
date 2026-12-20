"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import type { ContributorRow } from "@/types";

export interface PaginatedContributorsResponse {
  contributors: ContributorRow[];
  total: number;
  hasMore: boolean;
  nextCursor?: string;
}

const ITEMS_PER_PAGE = 25;

/**
 * React Query hook for infinite scroll pagination of contributors.
 * Uses cursor-based pagination to efficiently fetch large contributor lists.
 */
export function useInfiniteContributors(orgId?: string) {
  return useInfiniteQuery<PaginatedContributorsResponse>({
    queryKey: ["contributors", "infinite", orgId ?? null],
    queryFn: async ({ pageParam = null }) => {
      const params = new URLSearchParams({
        limit: String(ITEMS_PER_PAGE),
      });

      if (typeof pageParam === "string" && pageParam) {
        params.append("cursor", pageParam);
      }

      const response = await fetch(
        `/api/contributors/paginated?${params.toString()}`
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          code?: string;
          message?: string;
          remediation?: string;
        } | null;
        if (body?.code === "INVALID_CURSOR") {
          // Stable invalid-cursor contract — do not silently restart at page 0.
          throw new Error(
            body.remediation
              ? `${body.message} ${body.remediation}`
              : body.message ?? "Invalid cursor"
          );
        }
        throw new Error("Failed to load contributors");
      }

      return (await response.json()) as PaginatedContributorsResponse;
    },
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.nextCursor ? lastPage.nextCursor : undefined,
    initialPageParam: null,
  });
}

/**
 * Flatten infinite query pages into a single array of contributors.
 * Deduplicates contributors that appear across page boundaries while
 * preserving first-seen order.
 */
export function flattenContributorPages(
  data: ReturnType<typeof useInfiniteContributors>["data"]
): ContributorRow[] {
  if (!data?.pages) return [];
  const seen = new Set<string>();
  const result: ContributorRow[] = [];
  for (const page of data.pages) {
    for (const contributor of page.contributors) {
      const key = String(contributor.id);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(contributor);
    }
  }
  return result;
}
