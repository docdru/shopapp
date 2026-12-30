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

/** Wait until loading the lists has failed (one failed request fails the whole load). */
function failedLoad(page: Page) {
  return page.waitForEvent('requestfailed', (r) => r.method() === 'GET' && r.url().includes('/api/collections/list_entries/records'));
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

test('back online, but the first requests still fail: tries again within seconds', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  const ben = await login(browser, BEN);
  await expect(line(ben)).toHaveCount(0);

  // Without a connection until the waits between attempts have grown.
  await ben.context().setOffline(true);
  const firstLoad = failedLoad(ben);
  await addViaEnter(ben, 'Shaky signal salt');
  await expect(line(ben)).toContainText('1 change waiting');
  await firstLoad;
  await failedLoad(ben);

  // The phone says "online" a moment before requests get through.
  let failing = true;
  await ben.context().route('**/api/**', (route) => (failing ? route.abort('internetdisconnected') : route.continue()));
  const failed = failedLoad(ben);
  await ben.context().setOffline(false);
  await failed;
  failing = false;
  await expect(line(ben)).toHaveCount(0);
  await visible(entry(anna, 'Shaky signal salt'));
  await notNeeded(ben, 'Shaky signal salt');
  await expect(entry(anna, 'Shaky signal salt')).toHaveCount(0);
});

// ---- changing the list without a connection --------------------------------

test('two phones change the list offline and both sets of changes arrive', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  const ben = await login(browser, BEN);
  for (const label of ['Offline apples', 'Offline pears', 'Offline plums']) await addViaEnter(anna, label);
  await visible(entry(ben, 'Offline plums'));
  await readyForOffline(anna, 'Offline plums');

  await anna.context().setOffline(true);
  await ben.context().setOffline(true);

  // Anna: buys apples, drops pears, writes a note on plums, adds bread.
  await entry(anna, 'Offline apples').getByRole('button', { name: 'Bought' }).click();
  await notNeeded(anna, 'Offline pears');
  await entry(anna, 'Offline plums').locator('.rowmain').click();
  await anna.getByLabel('Note').fill('ripe ones');
  await anna.getByRole('button', { name: 'Save', exact: true }).click();
  await addViaEnter(anna, 'Offline bread');
  await visible(entry(anna, 'Offline bread'));
  await expect(line(anna)).toContainText('4 changes waiting');

  // The changes survive closing the app.
  await expect.poll(() => stored(anna)).toContain('Offline bread');
  await anna.reload();
  await visible(entry(anna, 'Offline bread'));
  await expect(entry(anna, 'Offline plums')).toContainText('ripe ones');
  await expect(line(anna)).toContainText('4 changes waiting');

  // Ben: doesn't need apples, buys pears, wants more plums.
  await notNeeded(ben, 'Offline apples');
  await entry(ben, 'Offline pears').getByRole('button', { name: 'Bought' }).click();
  await entry(ben, 'Offline plums').locator('.rowmain').click();
  await ben.getByRole('button', { name: 'More', exact: true }).click();
  await ben.getByRole('button', { name: 'Save', exact: true }).click();

  await anna.context().setOffline(false);
  await expect(line(anna)).toHaveCount(0);
  await ben.context().setOffline(false);
  await expect(line(ben)).toHaveCount(0);

  for (const page of [anna, ben]) {
    // Bought wins over Not needed; note and quantity both survive.
    await expect(page.getByTestId('cart-entry').filter({ hasText: 'Offline apples' })).toBeVisible();
    await expect(entry(page, 'Offline plums')).toContainText('ripe ones');
    await expect(entry(page, 'Offline plums')).toContainText('2×');
    await visible(entry(page, 'Offline bread'));
  }
  // Both purchases are in the log, once, by whoever bought.
  await ben.getByRole('link', { name: 'Log' }).click();
  const bought = (who: string, what: string) =>
    ben.getByTestId('event').filter({ hasText: new RegExp(`${who}\\s+bought\\s+${what}`) });
  await expect(bought('Anna', 'Offline apples')).toHaveCount(1);
  await expect(bought('Ben', 'Offline pears')).toHaveCount(1);
  await ben.getByRole('link', { name: 'List' }).click();

  await anna.getByRole('button', { name: 'Clear cart' }).click();
  await notNeeded(anna, 'Offline plums');
  await notNeeded(anna, 'Offline bread');
  await expect(entry(ben, 'Offline')).toHaveCount(0);
});

test('a change whose answer got lost is not counted twice, and adding on two phones adds up', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  // An item, so that adding it again raises the quantity.
  await addField(anna).fill('Lost answer flour');
  await anna.getByRole('option', { name: /as an item/ }).click();
  await anna.getByRole('button', { name: 'Save and add to list' }).click();
  await visible(entry(anna, 'Lost answer flour'));
  await expect(entry(anna, 'Lost answer flour')).toContainText('1×');

  // The server gets the next change, the phone never hears back.
  let lost = 0;
  await anna.context().route('**/api/collections/list_entries/records/*', async (route) => {
    if (route.request().method() !== 'PATCH' || lost++) return route.continue();
    await route.fetch();
    await route.abort('connectionreset');
  });
  await addViaEnter(anna, 'Lost answer flour');
  await expect(entry(anna, 'Lost answer flour')).toContainText('2×');
  await expect(line(anna)).toContainText('1 change waiting');
  await expect(line(anna)).toHaveCount(0, { timeout: 15_000 }); // tries again by itself
  expect(lost).toBe(1);

  const ben = await login(browser, BEN);
  await expect(entry(ben, 'Lost answer flour')).toContainText('2×');

  // Not on the list any more, and both add it without a connection: one
  // entry, quantities added up. Anna's later note follows to that entry.
  await notNeeded(ben, 'Lost answer flour');
  await expect(entry(anna, 'Lost answer flour')).toHaveCount(0);
  for (const page of [anna, ben]) {
    await page.context().setOffline(true);
    await addViaEnter(page, 'Lost answer flour');
  }
  await entry(anna, 'Lost answer flour').locator('.rowmain').click();
  await anna.getByLabel('Note').fill('wholemeal');
  await anna.getByRole('button', { name: 'Save', exact: true }).click();
  await ben.context().setOffline(false);
  await expect(line(ben)).toHaveCount(0);
  await anna.context().setOffline(false);
  await expect(line(anna)).toHaveCount(0);
  for (const page of [anna, ben]) {
    await expect(entry(page, 'Lost answer flour')).toHaveCount(1);
    await expect(entry(page, 'Lost answer flour')).toContainText('2×');
    await expect(entry(page, 'Lost answer flour')).toContainText('wholemeal');
  }
  await notNeeded(ben, 'Lost answer flour');
});

test('logging out with waiting changes asks first', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  await anna.context().setOffline(true);
  await addViaEnter(anna, 'Never sent');
  await expect(line(anna)).toContainText('1 change waiting');
  await anna.getByRole('button', { name: 'Account' }).click();
  await anna.getByRole('button', { name: 'Log out' }).click();
  await expect(anna.getByRole('alert')).toContainText('1 change hasn’t been sent yet');
  await anna.getByRole('button', { name: 'Log out anyway' }).click();
  await expect(anna).toHaveURL(/\/login$/);
  await expect.poll(() => stored(anna)).toBe('[]');
});

test('changes made after the session ran out are sent after signing in again', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  await readyForOffline(anna, ANNA.email);
  await expireSession(anna);
  await anna.reload();
  await expect(line(anna)).toContainText('Signed out');
  await addViaEnter(anna, 'Added while signed out');
  await visible(entry(anna, 'Added while signed out'));
  await line(anna).getByRole('link', { name: 'Sign in again' }).click();
  await anna.getByLabel('Email').fill(ANNA.email);
  await anna.getByLabel('Password').fill(ANNA.password);
  await anna.getByRole('button', { name: 'Sign in', exact: true }).click();

  const ben = await login(browser, BEN);
  await visible(entry(ben, 'Added while signed out'));
  await notNeeded(ben, 'Added while signed out');
});

test('a late answer does not hide a newer change from another phone', async ({ browser }) => {
  const anna = await login(browser, ANNA);
  const ben = await login(browser, BEN);
  await addViaEnter(anna, 'Late answer figs');
  await visible(entry(ben, 'Late answer figs'));

  // The server handles Anna's note at once, but its answer is held back.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let answered = () => {};
  const done = new Promise<void>((resolve) => (answered = resolve));
  await anna.context().route('**/api/collections/list_entries/records/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
    answered();
  });
  await entry(anna, 'Late answer figs').locator('.rowmain').click();
  await anna.getByLabel('Note').fill('dried');
  await anna.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(entry(ben, 'Late answer figs')).toContainText('dried');

  // Ben's newer change reaches Anna first, then the old answer arrives.
  await entry(ben, 'Late answer figs').locator('.rowmain').click();
  await ben.getByRole('button', { name: 'More', exact: true }).click();
  await ben.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(entry(anna, 'Late answer figs')).toContainText('2×');
  const logged = anna.waitForResponse((r) => r.url().includes('/events/records') && r.request().method() === 'POST');
  release();
  await done;
  await logged; // the answer has been applied by now
  await expect(entry(anna, 'Late answer figs')).toContainText('2×');
  await expect(entry(anna, 'Late answer figs')).toContainText('dried');
  await notNeeded(ben, 'Late answer figs');
});
