import { expect, test, type Page } from '@playwright/test';
import { ANNA, BEN, addField, addViaEnter, diagnostics, entry, login, notNeeded, visible } from './helpers';

// Using the app without a connection (spec "Offline").

test.afterEach(() => {
  diagnostics.length = 0;
});

const line = (page: Page) => page.getByTestId('sync-line');

/** Everything the app has stored in IndexedDB, as text. */
function stored(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open('shopapp');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction('kv').objectStore('kv').getAll();
          all.onsuccess = () => resolve(JSON.stringify(all.result));
        };
      })
  );
}

/** Wait until the app could open without a connection and show `text`. */
async function readyForOffline(page: Page, text: string) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    while (!navigator.serviceWorker.controller) await new Promise((r) => setTimeout(r, 50));
  });
  await expect.poll(() => stored(page)).toContain(text);
}

/** Make the stored session look like it ran out an hour ago. */
async function expireSession(page: Page) {
  await page.evaluate(() => {
    const auth = JSON.parse(localStorage.getItem('pocketbase_auth')!);
    const [head, body, sig] = auth.token.split('.');
    const claims = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')));
    claims.exp = Math.floor(Date.now() / 1000) - 3600;
    const expired = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    localStorage.setItem('pocketbase_auth', JSON.stringify({ ...auth, token: [head, expired, sig].join('.') }));
  });
}

test('the list opens without a connection and catches up afterwards', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  const ben = await login(browser, BEN);
  await addViaEnter(anna, 'Offline bread');
  await visible(entry(ben, 'Offline bread'));
  await expect(line(ben)).toHaveCount(0);
  await readyForOffline(ben, 'Offline bread');

  await ben.context().setOffline(true);
  await ben.reload();
  await visible(entry(ben, 'Offline bread'));
  await expect(line(ben)).toContainText(/Offline · last updated \d\d:\d\d/);

  // The log isn't stored and says so.
  await ben.getByRole('link', { name: 'Log' }).click();
  await expect(ben.getByRole('alert')).toContainText('needs a connection');
  await ben.getByRole('link', { name: 'List' }).click();

  // What Anna changes meanwhile shows once the connection is back.
  await addViaEnter(anna, 'Added while Ben was away');
  await notNeeded(anna, 'Offline bread');
  await ben.context().setOffline(false);
  await visible(entry(ben, 'Added while Ben was away'));
  await expect(entry(ben, 'Offline bread')).toHaveCount(0);
  await expect(line(ben)).toHaveCount(0);

  // ...and live updates run again.
  await notNeeded(anna, 'Added while Ben was away');
  await expect(entry(ben, 'Added while Ben was away')).toHaveCount(0);
});

test('a server that does not answer leaves the stored list on screen', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  await addViaEnter(anna, 'Weak signal tea');
  await visible(entry(anna, 'Weak signal tea'));
  await readyForOffline(anna, 'Weak signal tea');

  // Requests hang, like with one bar of signal.
  await anna.context().route('**/api/**', () => {});
  await anna.reload();
  await visible(entry(anna, 'Weak signal tea'));
  await expect(line(anna)).toContainText('Connecting…');
  await anna.context().unroute('**/api/**');
  await anna.reload();
  await expect(line(anna)).toHaveCount(0);
  await notNeeded(anna, 'Weak signal tea');
});

test('a session that ran out still shows the stored list and asks to sign in again', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  await addViaEnter(anna, 'Expired session rice');
  await visible(entry(anna, 'Expired session rice'));
  await readyForOffline(anna, 'Expired session rice');
  await expireSession(anna);

  await anna.context().setOffline(true);
  await anna.reload();
  await visible(entry(anna, 'Expired session rice'));
  await expect(line(anna)).toContainText('Signed out');

  // Online again: the server treats the phone as a guest, the list stays.
  await anna.context().setOffline(false);
  await anna.reload();
  await visible(entry(anna, 'Expired session rice'));
  await line(anna).getByRole('link', { name: 'Sign in again' }).click();
  await expect(anna.getByRole('link', { name: 'Back to the stored list' })).toBeVisible();
  await anna.getByLabel('Email').fill(ANNA.email);
  await anna.getByLabel('Password').fill(ANNA.password);
  await anna.getByRole('button', { name: 'Sign in', exact: true }).click();
  await visible(entry(anna, 'Expired session rice'));
  await expect(line(anna)).toHaveCount(0);

  // Live updates run with the new session.
  const ben = await login(browser, BEN);
  await notNeeded(ben, 'Expired session rice');
  await expect(entry(anna, 'Expired session rice')).toHaveCount(0);
});

test('logging out removes the stored list from the phone', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  await readyForOffline(anna, ANNA.email);
  await anna.getByRole('button', { name: 'Account' }).click();
  await anna.getByRole('button', { name: 'Log out' }).click();
  await expect(anna).toHaveURL(/\/login$/);
  await anna.waitForTimeout(800); // longer than the delay before a change is stored
  expect(await stored(anna)).toBe('[]');
  await expect(addField(anna)).toHaveCount(0);
});
