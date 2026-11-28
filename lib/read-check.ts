import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Telling "the query failed" apart from "the query found nothing".
 *
 * Almost every loader in lib/ answers a failed query with its empty value
 * (`if (error) return []`), which is right for a list screen and wrong for a
 * dashboard: on Home, "0 overdue" must never be what a broken read looks like.
 *
 * Rather than change what dozens of loaders return, the failure is noticed
 * where it happens — the HTTP call. `checkedFetch` is the fetch the server
 * Supabase client uses (lib/supabase/server.ts). Inside `strictRead(...)` it
 * records any request that throws or comes back not-ok; when the read
 * finishes, `strictRead` THROWS if anything was recorded, even though the
 * loader itself returned an empty list. Outside `strictRead` it is plain
 * fetch and nothing changes for any other screen.
 *
 * AsyncLocalStorage scopes the record to the one read, so concurrent reads on
 * the same request do not blame each other.
 */
const reads = new AsyncLocalStorage<{ failures: string[] }>();

function describe(input: RequestInfo | URL): string {
  try {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    // The path only: never the query string, which carries filters and ids.
    return url.pathname;
  } catch {
    return "request";
  }
}

export async function checkedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const store = reads.getStore();
  try {
    const response = await fetch(input, init);
    if (store && !response.ok) store.failures.push(`${response.status} ${describe(input)}`);
    return response;
  } catch (error) {
    store?.failures.push(`unreachable ${describe(input)}`);
    throw error;
  }
}

/** Run a read; throw if any of its queries failed, whatever the loader returned. */
export async function strictRead<T>(read: () => Promise<T>): Promise<T> {
  const store = { failures: [] as string[] };
  const value = await reads.run(store, read);
  if (store.failures.length > 0) {
    throw new Error(`${store.failures.length} query failure(s), first: ${store.failures[0]}`);
  }
  return value;
}
