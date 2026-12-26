// Whether the server can be reached, judged by the app's own requests:
// `navigator.onLine` says "online" for a phone with one bar and no data.

/** Reading the lists may take a while on weak signal: the stored copy is on screen meanwhile. */
const READ_MS = 20_000;
const WRITE_MS = 10_000;
/** Photo uploads. */
const UPLOAD_MS = 60_000;

/** nginx answers these when PocketBase is down or restarting. */
const GATEWAY = [502, 503, 504];

class Connection {
  /** false once a request got no answer; true again with the next answer. */
  up = $state(true);
}

export const connection = new Connection();

/** fetch with a time limit; also keeps `connection.up` current. */
export async function timedFetch(url: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const read = !init.method || init.method === 'GET';
  const ms = init.body instanceof FormData ? UPLOAD_MS : read ? READ_MS : WRITE_MS;
  try {
    // The limit covers reading the body too, not only the first byte.
    const response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(ms) });
    connection.up = !GATEWAY.includes(response.status);
    return response;
  } catch (err) {
    connection.up = false;
    throw err;
  }
}

/** Did this request fail because the server couldn't be reached? */
export function isOffline(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 0 || GATEWAY.includes(status ?? -1);
}
