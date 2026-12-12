import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const SCOPE = 'https://example.test/grocery-list/';
const LIST_URL = `${SCOPE}list.json`;
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

type FetchHandler = (event: { request: Request; respondWith(p: Promise<Response>): void }) => void;

// Load sw.js in a sandbox with in-memory Cache Storage and a stub fetch.
function loadWorker(fetchImpl: (req: Request) => Promise<Response>, precache: string[] = []) {
  const stores = new Map<string, Map<string, Response>>();
  // URL -> body the browser HTTP cache would still serve without revalidating.
  const httpCache = new Map<string, string>();
  const viaHttpCache = async (req: Request, cacheMode: string = req.cache) => {
    const fresh = cacheMode === 'no-store' || cacheMode === 'reload' || cacheMode === 'no-cache';
    const held = httpCache.get(req.url);
    return !fresh && held !== undefined ? new Response(held) : fetchImpl(req);
  };
  const caches = {
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name)!;
      return {
        async addAll(requests: (string | Request)[]) {
          for (const r of requests) {
            const req = typeof r === 'string' ? new Request(r) : r;
            store.set(req.url, await viaHttpCache(req));
          }
        },
        async put(key: string | { url: string }, res: Response) {
          store.set(typeof key === 'string' ? key : key.url, res);
        },
        async match(key: string | { url: string }) {
          return store.get(typeof key === 'string' ? key : key.url)?.clone();
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name: string) {
      return stores.delete(name);
    },
  };
  const listeners = new Map<string, FetchHandler>();
  const self = {
    registration: { scope: SCOPE },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener: (type: string, fn: FetchHandler) => listeners.set(type, fn),
  };
  const fetch = (req: Request, init?: RequestInit) => viaHttpCache(req, init?.cache);
  const context = createContext({ self, caches, fetch, URL, Headers, Response, Request });
  runInContext(source.replace('const PRECACHE = [];', `const PRECACHE = ${JSON.stringify(precache)};`), context);

  async function get(url: string): Promise<Response> {
    let result: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: new Request(url), respondWith: (p) => (result = p) });
    if (!result) throw new Error('sw did not respond');
    return result;
  }
  // A request-like object: the Request constructor refuses mode "navigate", which only browsers create.
  async function handle(request: { url: string; method: string; mode: string }): Promise<Response | undefined> {
    let result: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: request as unknown as Request, respondWith: (p) => (result = p) });
    return result;
  }
  async function install() {
    let done: Promise<unknown> = Promise.resolve();
    (listeners.get('install') as unknown as (e: { waitUntil(p: Promise<unknown>): void }) => void)({ waitUntil: (p) => (done = p) });
    await done;
  }
  async function activate() {
    let done: Promise<unknown> = Promise.resolve();
    (listeners.get('activate') as unknown as (e: { waitUntil(p: Promise<unknown>): void }) => void)({ waitUntil: (p) => (done = p) });
    await done;
  }
  return { get, httpCache, caches, stores, handle, install, activate };
}

const listBody = JSON.stringify({ week: '2026-W44' });

describe('sw.js list.json', () => {
  it('serves and caches the network copy when it is ok', async () => {
    const sw = loadWorker(async () => new Response(listBody, { status: 200 }));
    const res = await sw.get(LIST_URL);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grocery-Offline')).toBeNull();
    const cached = await (await sw.caches.open('grocery-list-data')).match(LIST_URL);
    expect(await cached!.text()).toBe(listBody);
  });

  it('falls back to the saved copy when fetch throws', async () => {
    let online = true;
    const sw = loadWorker(async () => {
      if (!online) throw new TypeError('Failed to fetch');
      return new Response(listBody, { status: 200 });
    });
    await sw.get(LIST_URL);
    online = false;
    const res = await sw.get(`${LIST_URL}?t=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grocery-Offline')).toBe('1');
    expect(await res.text()).toBe(listBody);
  });

  it('falls back to the saved copy on an HTTP error', async () => {
    let status = 200;
    const sw = loadWorker(async () => new Response(status === 200 ? listBody : 'Bad Gateway', { status }));
    await sw.get(LIST_URL);
    status = 502;
    const res = await sw.get(`${LIST_URL}?t=2`);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grocery-Offline')).toBe('1');
    expect(await res.text()).toBe(listBody);
    // The error response must not overwrite the saved copy.
    const cached = await (await sw.caches.open('grocery-list-data')).match(LIST_URL);
    expect(await cached!.text()).toBe(listBody);
  });

  it('does not let a stale HTTP-cached copy replace a newer list', async () => {
    const sw = loadWorker(async () => new Response('new list'));
    sw.httpCache.set(LIST_URL, 'old list'); // still within max-age
    expect(await (await sw.get(LIST_URL)).text()).toBe('new list');
  });

  it('passes the HTTP error through when nothing is saved', async () => {
    const sw = loadWorker(async () => new Response('Not Found', { status: 404 }));
    const res = await sw.get(LIST_URL);
    expect(res.status).toBe(404);
  });

  it('rethrows the network error when nothing is saved', async () => {
    const sw = loadWorker(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(sw.get(LIST_URL)).rejects.toThrow('Failed to fetch');
  });
});


describe('sw.js app shell', () => {
  const ok = () => new Response('<html>', { status: 200 });

  it('serves a cached asset without touching the network, and caches what it fetches', async () => {
    let fetches = 0;
    const sw = loadWorker(async () => (fetches++, ok()));
    expect((await sw.get(`${SCOPE}app.js`)).status).toBe(200);
    expect(fetches).toBe(1);
    await sw.get(`${SCOPE}app.js`);
    expect(fetches).toBe(1);  // the second one came from the shell cache
  });

  it('does not cache a failed asset fetch', async () => {
    let fetches = 0;
    const sw = loadWorker(async () => (fetches++, new Response('nope', { status: 404 })));
    expect((await sw.get(`${SCOPE}missing.js`)).status).toBe(404);
    await sw.get(`${SCOPE}missing.js`);
    expect(fetches).toBe(2);
  });

  it('precaches the shell from the network, not the HTTP cache', async () => {
    const sw = loadWorker(async () => new Response('new index'), ['./']);
    sw.httpCache.set(SCOPE, 'old index'); // still within max-age
    await sw.install();
    expect(await sw.stores.get('grocery-list-shell-dev')!.get(SCOPE)!.text()).toBe('new index');
  });

  it('answers navigations from the cached index page, whatever the query string', async () => {
    const sw = loadWorker(async () => ok());
    const store = (await sw.caches.open('grocery-list-shell-dev'), sw.stores.get('grocery-list-shell-dev')!);
    store.set(SCOPE, new Response('INDEX'));
    const res = await sw.handle({ url: `${SCOPE}?utm=1`, method: 'GET', mode: 'navigate' });
    expect(await (await res)!.text()).toBe('INDEX');
  });

  it('never stores a navigation response as if it were an asset', async () => {
    const sw = loadWorker(async () => ok());
    await (await sw.handle({ url: SCOPE, method: 'GET', mode: 'navigate' }));
    const store = sw.stores.get('grocery-list-shell-dev');
    expect(store?.size ?? 0).toBe(0);
  });

  it('ignores other methods, other origins and same-origin URLs outside its scope', async () => {
    const sw = loadWorker(async () => ok());
    expect(await sw.handle({ url: `${SCOPE}list.json`, method: 'POST', mode: 'cors' })).toBeUndefined();
    expect(await sw.handle({ url: 'https://elsewhere.test/grocery-list/app.js', method: 'GET', mode: 'cors' })).toBeUndefined();
    expect(await sw.handle({ url: 'https://example.test/other-app/app.js', method: 'GET', mode: 'cors' })).toBeUndefined();
  });

  it('on activation deletes old shell caches but keeps the current shell, the data cache and foreign caches', async () => {
    const sw = loadWorker(async () => ok());
    for (const name of ['grocery-list-shell-old', 'grocery-list-shell-dev', 'grocery-list-data', 'other-app-cache']) await sw.caches.open(name);
    await sw.activate();
    expect([...sw.stores.keys()].sort()).toEqual(['grocery-list-data', 'grocery-list-shell-dev', 'other-app-cache']);
  });
});
