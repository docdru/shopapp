<script lang="ts">
  import { auth } from '#lib/auth.svelte.js';
  import { connection } from '#lib/connection.svelte.js';
  import { data } from '#lib/data.svelte.js';

  // One quiet line above the page while what's shown may be out of date.
  // Nothing at all when everything is in sync.
  const state = $derived(
    auth.expired ? 'Signed out' : !connection.up ? 'Offline' : data.slow ? 'Connecting…' : data.error ? 'Not up to date' : data.stuck ? 'Not sent yet' : ''
  );

  const waiting = $derived(data.pending.length);

  /** "14:05" today, else "24 Dec, 14:05". */
  function when(ms: number): string {
    const d = new Date(ms);
    const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === new Date().toDateString()) return time;
    return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`;
  }
</script>

{#if state}
  <div class="sync" data-testid="sync-line" role="status">
    <span>{state} · last updated {when(data.syncedAt)}{waiting
        ? ` · ${waiting} ${waiting === 1 ? 'change' : 'changes'} waiting`
        : ''}</span>
    {#if auth.expired}<a class="btn" href="/login">Sign in again</a>{/if}
  </div>
{/if}

<style>
  .sync {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 12px;
    border-radius: 10px;
    background: var(--low-soft);
    color: var(--low);
    font-size: 0.85rem;
  }

  a {
    text-decoration: none;
    white-space: nowrap;
  }
</style>
