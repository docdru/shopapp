<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { pb } from '#lib/pb.js';
  import { auth } from '#lib/auth.svelte.js';
  import { connection, isOffline } from '#lib/connection.svelte.js';
  import { data, eventTime } from '#lib/data.svelte.js';
  import type { AppEvent } from '#lib/types.js';

  // Newest-first activity: who did what, when. Live while the tab is open.
  let events = $state<AppEvent[]>([]);
  let loading = $state(true);
  let error = $state('');

  const verbs: Record<AppEvent['type'], string> = {
    added: 'added',
    bought: 'bought',
    not_needed: 'removed (not needed)',
    used_up: 'used up',
    stock_changed: 'set stock of',
    created: 'created',
    edited: 'edited'
  };

  // The log isn't stored on the phone: load it when the tab opens and after
  // every full load (back online, back in the foreground).
  const NEEDS_CONNECTION = 'The log needs a connection. It loads as soon as there is one.';

  async function load() {
    try {
      const page = await pb.collection('events').getList(1, 100, { sort: '-created' });
      events = page.items;
      error = '';
    } catch (err) {
      error = isOffline(err) ? NEEDS_CONNECTION : (err as Error).message;
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void data.loadedAt;
    untrack(() => {
      if (connection.up && !auth.expired) return void load();
      error = auth.expired ? 'Sign in again to see the log.' : NEEDS_CONNECTION;
      loading = false;
    });
  });

  onMount(() =>
    data.onEvent((e) => (events = [e, ...events.filter((x) => x.id !== e.id)].slice(0, 200)))
  );

  // By when it happened: a change made offline arrives later.
  const sorted = $derived([...events].sort((a, b) => eventTime(b) - eventTime(a)));

  function when(ms: number): string {
    const d = new Date(ms);
    return (
      d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) +
      ' ' +
      d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    );
  }

  function who(e: AppEvent): string {
    const u = data.userById.get(e.user);
    return u?.name || u?.email || 'Someone';
  }

  function details(e: AppEvent): string {
    const bits: string[] = [];
    if (e.type === 'stock_changed' || e.type === 'used_up') bits.push(`stock ${e.detail}`);
    else if (e.detail) bits.push(e.detail);
    const product = data.productById.get(e.product);
    if (product) bits.push(product.name);
    if (e.qty && (e.type === 'added' || e.type === 'bought')) bits.push(data.quantity(e));
    const store = data.storeById.get(e.store);
    if (store) bits.push(`at ${store.name}`);
    return bits.join(' · ');
  }
</script>

{#if loading}
  <p class="empty">Loading…</p>
{:else if error && !events.length}
  <p class="error" role="alert">{error}</p>
{:else}
  <section class="group">
    {#each sorted as e (e.id)}
      <div class="row" data-testid="event">
        <span class="when">{when(eventTime(e))}</span>
        <div class="rowmain">
          <div>
            <b>{who(e)}</b>
            {verbs[e.type] ?? e.type}
            <b>{e.label || '…'}</b>
            {#if !e.item && e.label && e.type !== 'edited'}<span class="badge plain">one-off</span>{/if}
          </div>
          {#if details(e)}<div class="meta">{details(e)}</div>{/if}
        </div>
      </div>
    {:else}
      <p class="empty">No activity yet.</p>
    {/each}
  </section>
  <p class="foot">Suggestions will use this log. One-off entries are logged but never suggested.</p>
{/if}

<style>
  .when {
    font-family: var(--mono);
    font-size: 0.78rem;
    color: var(--muted);
    white-space: nowrap;
  }
</style>
