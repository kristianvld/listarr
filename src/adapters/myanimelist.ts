import { ANIME_API_BASE_URL } from "../anime-provider";
import { z } from "zod";
import { fetchJsonResponse, getRetryAfterSeconds } from "../utils";
import { MyAnimeListEntrySchema, JikanAnimeSchema, type MediaEntry } from "./schemas";
import { idLookup } from "../id-lookup";
import {
  addCurrentEntry,
  addCurrentKey,
  createScrapedWatchlist,
  getKnownMalKey,
  indexMalAlias,
  type EntryIndex,
  type ScrapedWatchlist,
} from "../entry-state";

const JIKAN_BASE = ANIME_API_BASE_URL;

// Rate limiting: Jikan allows 3 requests/second, 60 requests/minute
// Be very conservative: aim for 2 requests/second to stay well under limits
let lastJikanRequest = 0;
const JIKAN_MIN_DELAY = 500; // 2 requests/second (very conservative)
let consecutive429s = 0;
const MAX_BACKOFF_MULTIPLIER = 16; // Max 16x delay (8 seconds between requests)

async function jikanRequest<T>(path: string): Promise<T> {
  // Rate limiting with adaptive delay based on 429 errors
  const now = Date.now();
  const timeSinceLastRequest = now - lastJikanRequest;

  // Increase delay if we've had recent 429s (adaptive backoff)
  const baseDelay = JIKAN_MIN_DELAY;
  const backoffMultiplier = consecutive429s > 0 ? Math.min(Math.pow(2, consecutive429s), MAX_BACKOFF_MULTIPLIER) : 1;
  const totalDelay = baseDelay * backoffMultiplier;

  if (timeSinceLastRequest < totalDelay) {
    const waitTime = totalDelay - timeSinceLastRequest;
    if (waitTime > 500 || backoffMultiplier > 1) {
      console.log(`[RATE LIMIT] Waiting ${waitTime.toFixed(0)}ms before Jikan request (backoff: ${backoffMultiplier}x, consecutive 429s: ${consecutive429s})`);
    }
    await new Promise((resolve) => setTimeout(resolve, waitTime));
  }
  lastJikanRequest = Date.now();

  const url = `${JIKAN_BASE}${path}`;
  try {
    const response = await fetchJsonResponse(url);

    // Check for rate limit headers even on successful requests
    const retryAfter = getRetryAfterSeconds(response);
    if (retryAfter !== null && retryAfter > 0) {
      console.log(`[RATE LIMIT] Jikan API returned Retry-After: ${retryAfter}s`);
      // Update our rate limiting to respect the header
      const waitMs = retryAfter * 1000;
      lastJikanRequest = Date.now() + waitMs; // Set future timestamp to enforce wait
    }

    // Reset 429 counter on successful request (reset completely to recover quickly)
    consecutive429s = 0;
    const rawData = await response.json();
    return rawData as T;
  } catch (error) {
    // Track 429 errors to adapt rate limiting
    const statusCode = (error as { response?: { status?: number; headers?: Headers } })?.response?.status;
    const responseHeaders = (error as { response?: { status?: number; headers?: Headers } })?.response?.headers;

    if (statusCode === 429) {
      consecutive429s++;

      // Check for Retry-After header
      if (responseHeaders) {
        try {
          const retryAfter = getRetryAfterSeconds(responseHeaders);
          if (retryAfter !== null && retryAfter > 0) {
            const waitMs = retryAfter * 1000;
            lastJikanRequest = Date.now() + waitMs; // Set future timestamp to enforce wait
            console.warn(`[RATE LIMIT] Jikan API rate limited. Retry-After: ${retryAfter}s (${waitMs}ms)`);
          } else {
            console.warn(`[RATE LIMIT] Jikan API rate limited. Increasing delay multiplier to ${backoffMultiplier * 2}x`);
          }
        } catch (err) {
          // Headers might not be accessible, fall back to adaptive backoff
          console.warn(`[RATE LIMIT] Jikan API rate limited. Increasing delay multiplier to ${backoffMultiplier * 2}x`);
        }
      } else {
        console.warn(`[RATE LIMIT] Jikan API rate limited. Increasing delay multiplier to ${backoffMultiplier * 2}x`);
      }
    } else if (statusCode !== undefined && statusCode < 500) {
      // Reset on non-rate-limit, non-server errors (client errors)
      consecutive429s = 0;
    }
    // Let ky's retry logic handle the actual retry
    throw error;
  }
}

async function traceToRootSeries(malId: number, originalType: string, announced: { byMalId: Set<number>; byRootMalId: Set<number> }, onIntermediaryFound: (malId: number) => void): Promise<number> {
  const visited = new Set<number>();
  let currentId = malId;
  const isOriginalMovie = originalType === "Movie";

  while (true) {
    if (visited.has(currentId)) {
      // Circular reference, return current
      return currentId;
    }
    visited.add(currentId);

    try {
      const relationsData = await jikanRequest<{ data: Array<{ relation: string; entry: Array<{ mal_id: number; type: string }> }> }>(`/anime/${currentId}/relations`);
      const relations = relationsData.data;

      // For movies, we only trace to TV series if they're part of a TV series.
      // We check for: Parent Story (points to TV), Sequel (points to TV), or Prequel (from TV).
      if (isOriginalMovie && currentId === malId) {
        // Check if this movie has a Parent Story pointing to a TV series
        const parentStoryRelation = relations.find((r) => r.relation === "Parent Story");
        let hasTVParentStory = false;
        if (parentStoryRelation && parentStoryRelation.entry.length > 0 && parentStoryRelation.entry[0]) {
          const parentId = parentStoryRelation.entry[0].mal_id;
          const parentAnime = await jikanRequest<{ data: { type: string; episodes: number | null } }>(`/anime/${parentId}`);
          if (parentAnime.data.type === "TV" && parentAnime.data.episodes && parentAnime.data.episodes > 1) {
            hasTVParentStory = true;
          }
        }

        // Check if this movie has a Sequel pointing to a TV series
        const sequelRelation = relations.find((r) => r.relation === "Sequel");
        let hasTVSequel = false;
        if (sequelRelation && sequelRelation.entry.length > 0 && sequelRelation.entry[0]) {
          const sequelId = sequelRelation.entry[0].mal_id;
          const sequelAnime = await jikanRequest<{ data: { type: string; episodes: number | null } }>(`/anime/${sequelId}`);
          if (sequelAnime.data.type === "TV" && sequelAnime.data.episodes && sequelAnime.data.episodes > 1) {
            hasTVSequel = true;
          }
        }

        // Check if this movie has a Prequel from a TV series
        const prequelRelation = relations.find((r) => r.relation === "Prequel");
        let hasTVPrequel = false;
        if (prequelRelation && prequelRelation.entry.length > 0 && prequelRelation.entry[0]) {
          const prequelId = prequelRelation.entry[0].mal_id;
          const prequelAnime = await jikanRequest<{ data: { type: string; episodes: number | null } }>(`/anime/${prequelId}`);
          if (prequelAnime.data.type === "TV" && prequelAnime.data.episodes && prequelAnime.data.episodes > 1) {
            hasTVPrequel = true;
          }
        }

        // Only trace if movie is part of a TV series (has Parent Story, Sequel to TV, or Prequel from TV)
        // Otherwise, it's a standalone movie or movie trilogy, don't trace
        if (!hasTVParentStory && !hasTVSequel && !hasTVPrequel) {
          return currentId;
        }
      }

      // Follow only one "backward" relation from the source item. Without that
      // guard, a spin-off can climb to its parent and then incorrectly walk into
      // the parent's prequel, e.g. PLUTO → Tetsuwan Atom → Atom: The Beginning.
      const parentRelation = relations.find(
        (r) =>
          r.relation === "Parent Story" ||
          r.relation === "Full Story" ||
          (currentId === malId && r.relation === "Prequel") ||
          (currentId === malId && isOriginalMovie && r.relation === "Sequel") // Only use Sequel for the source movie
      );

      if (!parentRelation || parentRelation.entry.length === 0) {
        // No parent found, this is the root
        return currentId;
      }

      // Get the parent anime details to check if it's a TV series
      const parentEntry = parentRelation.entry[0];
      if (!parentEntry) {
        return currentId;
      }
      const parentId = parentEntry.mal_id;

      // Check if parent is already processed as a root - if so, return it
      if (announced.byRootMalId.has(parentId)) {
        // Parent is already the root, return it
        return parentId;
      }

      // Mark current as intermediary (only if it's not the starting ID)
      if (currentId !== malId) {
        onIntermediaryFound(currentId);
      }

      const parentAnime = await jikanRequest<{ data: { type: string; episodes: number | null } }>(`/anime/${parentId}`);

      // If parent is TV series with multiple episodes, continue tracing to it
      // This handles movies that are part of a TV series (e.g., Re:Zero Memory Snow)
      if (parentAnime.data.type === "TV" && parentAnime.data.episodes && parentAnime.data.episodes > 1) {
        currentId = parentId;
        continue;
      }

      // Parent is not a multi-episode TV series, return current
      return currentId;
    } catch (error) {
      console.warn(`[ERROR] Failed to trace parent for MAL ID ${currentId}:`, error);
      return currentId;
    }
  }
}

function inferMediaType(anime: { type: string; episodes?: number | null }, tracedToTV: boolean): "movie" | "tv" {
  const isMovie = !tracedToTV && (anime.type === "Movie" || (anime.episodes === 1 && anime.type !== "TV"));
  return isMovie ? "movie" : "tv";
}

function hasRequiredId(ids: { tmdb?: string; tvdb?: string } | null, mediaType: "movie" | "tv"): boolean {
  return mediaType === "movie" ? Boolean(ids?.tmdb) : Boolean(ids?.tvdb);
}

export async function scrapeMyAnimeListWatchlist(username: string, index: EntryIndex): Promise<ScrapedWatchlist> {
  const snapshot = createScrapedWatchlist();
  let offset = 0;
  let hasMore = true;

  // Fetch all pages using pagination
  while (hasMore) {
    const url = `https://myanimelist.net/animelist/${username}/load.json?offset=${offset}`;
    const response = await fetchJsonResponse(url, { headers: { Accept: "application/json" } });
    const contentType = response.headers.get("content-type");
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(contentType ?? "")) {
      throw new Error(`Expected MyAnimeList JSON at offset ${offset}, received HTTP ${response.status} (${contentType ?? "no content type"})`);
    }

    const malEntries = z.array(MyAnimeListEntrySchema).parse(await response.json());

    if (malEntries.length === 0) {
      hasMore = false;
      break;
    }

    // Process entries with status=6 (Plan to Watch) one at a time
    for (const malEntry of malEntries) {
      if (malEntry.status !== 6) continue; // Only process "Plan to Watch" items

      // Check if this MAL ID is already processed
      const knownKey = getKnownMalKey(index, malEntry.anime_id);
      const knownEntry = knownKey ? index.entriesByKey.get(knownKey) : undefined;
      if (knownKey && knownEntry?.malId === malEntry.anime_id && !knownEntry.rootMalId) {
        addCurrentKey(snapshot, knownKey);
        continue;
      }

      try {
        // Get anime details from Jikan to determine type
        const animeData = await jikanRequest<{ data: z.infer<typeof JikanAnimeSchema> }>(`/anime/${malEntry.anime_id}`);
        const anime = JikanAnimeSchema.parse(animeData.data);

        let rootMalId = malEntry.anime_id;
        let rootAnime = anime;
        const intermediaries: number[] = [];
        const directIds = idLookup.getIdsFromMal(malEntry.anime_id);
        let mediaType = inferMediaType(anime, false);
        let ids = directIds;

        // Prefer a direct MAL mapping. Relation tracing is only a fallback for
        // specials/movies/OVAs that cannot be mapped to the target endpoint by themselves.
        if (!hasRequiredId(directIds, mediaType)) {
          rootMalId = await traceToRootSeries(malEntry.anime_id, anime.type, index, (malId) => {
            intermediaries.push(malId);
          });

          // Check if root is already processed
          const knownRootKey = rootMalId !== malEntry.anime_id ? getKnownMalKey(index, rootMalId) : undefined;
          if (knownRootKey) {
            addCurrentKey(snapshot, knownRootKey);
            // Mark this entry and intermediaries as processed
            indexMalAlias(index, malEntry.anime_id, knownRootKey);
            for (const interId of intermediaries) {
              indexMalAlias(index, interId, knownRootKey);
            }
            continue;
          }

          // Get root anime details if different from original
          if (rootMalId !== malEntry.anime_id) {
            const rootData = await jikanRequest<{ data: z.infer<typeof JikanAnimeSchema> }>(`/anime/${rootMalId}`);
            rootAnime = JikanAnimeSchema.parse(rootData.data);
          }

          const tracedToTV = rootMalId !== malEntry.anime_id && rootAnime.type === "TV";
          mediaType = inferMediaType(rootAnime, tracedToTV);
          ids = idLookup.getIdsFromMal(rootMalId);
        }

        // Extract year from aired date
        let year: number | undefined;
        if (rootAnime.aired?.from) {
          const date = new Date(rootAnime.aired.from);
          if (!isNaN(date.getTime())) {
            year = date.getFullYear();
          }
        }

        // Fallback to anime_start_date_string if no year from Jikan
        if (!year && malEntry.anime_start_date_string) {
          const dateRegex = /^(\d{2})-(\d{2})-(\d{2})$/;
          const match = malEntry.anime_start_date_string.match(dateRegex);
          if (match && match[3]) {
            const yearStr = match[3];
            year = parseInt(yearStr, 10);
            if (!isNaN(year)) {
              year = year < 50 ? 2000 + year : 1900 + year;
            }
          }
        }

        if (!year || isNaN(year)) {
          console.warn(`[ERROR] Skipping ${rootAnime.title} (MAL ID: ${rootMalId}): no valid year`);
          continue;
        }

        const title = rootAnime.title_english || rootAnime.title;

        let tvdbId: string | undefined;
        let tmdbId: string | undefined;

        if (ids) {
          tvdbId = ids.tvdb;
          tmdbId = ids.tmdb;
        } else {
          console.warn(`[ERROR] No ID mapping found for MAL ID ${rootMalId} (${title})`);
        }

        // Get image URL from Jikan
        const imageUrl = rootAnime.images?.jpg?.large_image_url || rootAnime.images?.jpg?.image_url || rootAnime.images?.webp?.large_image_url || rootAnime.images?.webp?.image_url || undefined;

        // Get episode count (for TV shows)
        const episodes = mediaType === "tv" ? rootAnime.episodes || undefined : undefined;

        const entry: MediaEntry = {
          tvdb: tvdbId,
          tmdb: tmdbId,
          title,
          year,
          type: mediaType,
          source: "myanimelist",
          username,
          anime: true,
          malId: malEntry.anime_id,
          rootMalId: rootMalId !== malEntry.anime_id ? rootMalId : undefined,
          imageUrl,
          episodes,
          intermediaryMalIds: intermediaries.length > 0 ? intermediaries : undefined,
        };

        const key = addCurrentEntry(snapshot, index, entry);

        // Also mark intermediaries as processed for this refresh to prevent reprocessing
        for (const interId of intermediaries) {
          indexMalAlias(index, interId, key);
        }
      } catch (error) {
        console.error(`[ERROR] Failed to process MAL entry ${malEntry.anime_id}:`, error);
      }
    }

    // Update offset for next page
    offset += malEntries.length;
  }

  return snapshot;
}
