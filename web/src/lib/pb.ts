import PocketBase from 'pocketbase';
import { timedFetch } from './connection.svelte';
import type { TypedPocketBase } from './types';

// The app is always served from the same origin as PocketBase
// (in dev via the Vite proxy, in production PocketBase serves the app).
export const pb = new PocketBase('/') as TypedPocketBase;

// The SDK keeps the session in localStorage, so it survives app restarts.
// Don't let the SDK cancel parallel requests to the same endpoint.
pb.autoCancellation(false);

// Every request has a time limit, so weak signal can't hang the app.
pb.beforeSend = (url, options) => ({ url, options: { ...options, fetch: timedFetch } });
