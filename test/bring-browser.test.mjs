// Browser check of bring-list.js against the local test server.
//
//   BRING_PLAYWRIGHT=/path/to/node_modules/playwright-core node test/bring-browser.test.mjs
//
// Needs Playwright (any install; not a dependency of this repo). Optional:
//   BRING_BROWSERS=chrome,webkit,iphone   which to run (default: all three)
//   BRING_SHOTS=/some/folder              save screenshots there

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { startServer } from './bring-dev-server.mjs';

for (const k of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL', 'VERCEL_ENV', 'NODE_ENV']) delete process.env[k];

const require = createRequire(import.meta.url);
const pw = require(process.env.BRING_PLAYWRIGHT || 'playwright');
const wanted = (process.env.BRING_BROWSERS || 'chrome,webkit,iphone').split(',');
const shots = process.env.BRING_SHOTS;

const TARGETS = {
  chrome: { type: 'chromium', launch: { channel: 'chrome' }, context: { viewport: { width: 1000, height: 800 } } },
  webkit: { type: 'webkit', launch: {}, context: { viewport: { width: 1000, height: 800 } } },
  iphone: { type: 'webkit', launch: {}, context: { ...pw.devices['iPhone 14'] } },
};

const srv = await startServer(0);
const BASE = `http://127.0.0.1:${srv.port}`;
const post = (path, body) => fetch(BASE + path, { method: 'POST', body: JSON.stringify(body || {}) });
// "another guest": talks to the API directly, like a second browser would
const other = async (method, body) => {
  const res = await fetch(BASE + '/api/bring', { method, headers: { origin: BASE, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return res.json();
};
const serverRows = async () => (await (await fetch(BASE + '/api/bring')).json()).rows;

let failures = 0;

for (const name of wanted) {
  const target = TARGETS[name];
  const browser = await pw[target.type].launch(target.launch);
  const problems = [];
  let expectNetworkNoise = false;

  async function open(query = '', keepStorage) {
    const context = keepStorage || await browser.newContext(target.context);
    const page = await context.newPage();
    page.on('console', (m) => {
      if (m.type() !== 'error' && m.type() !== 'warning') return;
      // a failed request is logged by the browser itself; that's expected while we simulate an outage / a 4xx
      if (expectNetworkNoise && /Failed to load resource|ERR_|status of 4|could not connect|network connection was lost/i.test(m.text())) return;
      problems.push(`console ${m.type()}: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
    page.on('dialog', (d) => { problems.push(`dialog opened: ${d.type()}`); d.dismiss(); });
    await page.goto(`${BASE}/test/bring-demo.html${query}`);
    await page.waitForSelector('.bring[data-bring-state="ready"], .bring[data-bring-state="offline"]');
    return { page, context };
  }
  const rowTexts = (page) => page.$$eval('.bring-row:not(.is-removed)', (els) => els.map((li) => [li.querySelector('.bring-item')?.textContent, li.querySelector('.bring-name')?.textContent]));
  const add = async (page, item, who) => {
    await page.fill('.bring-add .bring-input--item', item);
    await page.fill('.bring-add .bring-input--name', who);
    await page.press('.bring-add .bring-input--name', 'Enter');
  };
  const row = (page, item) => page.locator('.bring-row', { has: page.locator('.bring-item', { hasText: new RegExp(`^${item}$`) }) });
  const focusClass = (page) => page.evaluate(() => document.activeElement.className);

  const steps = [];
  const step = async (title, fn) => {
    await post('/__test/down', { down: false });
    await post('/__test/reset');
    expectNetworkNoise = false;
    try { await fn(); steps.push(`  ok   ${title}`); }
    catch (err) { failures++; steps.push(`  FAIL ${title}\n       ${String(err.message).split('\n').join('\n       ')}`); }
  };

  await step('empty state, add with Enter, blank name shows "still needed"', async () => {
    const { page, context } = await open();
    assert.equal(await page.isVisible('.bring-empty'), true);
    assert.equal(await page.isHidden('.bring-offline'), true);
    await add(page, 'cake', 'vivian');
    await row(page, 'cake').waitFor();
    assert.equal(await page.inputValue('.bring-add .bring-input--item'), '');
    assert.equal(await page.inputValue('.bring-add .bring-input--name'), '');
    assert.match(await focusClass(page), /bring-input--item/);
    await add(page, 'ice', '');
    await page.waitForSelector('.bring-row.is-needed:not(.is-pending)');
    assert.deepEqual(await rowTexts(page), [['cake', 'vivian'], ['ice', 'still needed']]);
    assert.equal(await page.isHidden('.bring-empty'), true);
    await page.waitForFunction(() => !document.querySelector('.bring-row.is-pending'));
    assert.deepEqual((await serverRows()).map((r) => [r.item, r.name]), [['cake', 'vivian'], ['ice', '']]);
    // empty item is refused inline, nothing is sent
    await page.press('.bring-add .bring-input--item', 'Enter');
    assert.equal(await page.textContent('.bring-error'), "say what you're bringing first");
    assert.equal((await serverRows()).length, 2);
    // every input has a label; the list has a name
    assert.equal(await page.$$eval('.bring input', (els) => els.every((i) => i.labels.length === 1 && i.labels[0].textContent.trim().length > 0)), true);
    assert.equal(await page.getAttribute('.bring-rows', 'aria-label'), 'what people are bringing');
    if (shots) await page.screenshot({ path: join(shots, `${name}-list.png`) });
    await context.close();
  });

  await step('user text is inserted as text, never as HTML', async () => {
    const { page, context } = await open();
    const evil = '<img src=x onerror="window.__xss=1"><b>bold</b>';
    await add(page, evil, '<script>window.__xss=2</script>');
    await page.waitForFunction(() => document.querySelector('.bring-row:not(.is-pending)'));
    assert.deepEqual(await rowTexts(page), [[evil, '<script>window.__xss=2</script>']]);
    assert.equal(await page.$$eval('.bring img, .bring b, .bring script', (els) => els.length), 0);
    await row(page, 'x').count(); // no-op, keeps the page alive a tick
    await page.click('.bring-delete');
    await page.waitForSelector('.bring-removed-note');
    assert.equal(await page.$$eval('.bring img, .bring b, .bring script', (els) => els.length), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    await context.close();
  });

  await step('edit in place: claim a "still needed" row, Enter saves, Escape cancels, focus stays sensible', async () => {
    await other('POST', { item: 'ice' });
    await other('POST', { item: 'cups', name: 'luan' });
    const { page, context } = await open();
    const ice = row(page, 'ice');
    assert.equal(await ice.locator('.bring-edit').textContent(), "i'll bring it");
    await ice.locator('.bring-edit').click();
    assert.match(await focusClass(page), /bring-input--name/); // straight to the name field
    await page.keyboard.type('vivian');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.bring-row .bring-name').textContent === 'vivian');
    assert.match(await focusClass(page), /bring-edit/);
    await page.waitForFunction(async () => (await (await fetch('/api/bring')).json()).rows[0].name === 'vivian');

    // Escape cancels and nothing is sent
    const cups = page.locator('.bring-row').nth(1);
    await cups.locator('.bring-edit').click();
    assert.match(await focusClass(page), /bring-input--item/);
    await page.keyboard.type('JUNK');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.bring-edit-form').count(), 0);
    assert.match(await focusClass(page), /bring-edit/);
    assert.deepEqual(await rowTexts(page), [['ice', 'vivian'], ['cups', 'luan']]);

    // edit both fields, save with the save button; then clear the name -> back to "still needed"
    await cups.locator('.bring-edit').click();
    await page.fill('.bring-edit-form .bring-input--item', 'paper cups');
    await page.fill('.bring-edit-form .bring-input--name', '');
    await page.click('.bring-save');
    await page.waitForFunction(async () => (await (await fetch('/api/bring')).json()).rows[1].item === 'paper cups');
    assert.deepEqual(await rowTexts(page), [['ice', 'vivian'], ['paper cups', 'still needed']]);
    assert.deepEqual((await serverRows()).map((r) => [r.item, r.name]), [['ice', 'vivian'], ['paper cups', '']]);
    // an empty item is refused and the edit stays open
    await cups.locator('.bring-edit').click();
    await page.fill('.bring-edit-form .bring-input--item', '  ');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.bring-edit-form').count(), 1);
    assert.equal(await page.isVisible('.bring-error'), true);
    if (shots) await page.screenshot({ path: join(shots, `${name}-edit.png`) });
    await context.close();
  });

  await step('delete shows an inline undo (no dialog); undo puts the row back in place; without undo it stays gone', async () => {
    for (const item of ['one', 'two', 'three']) await other('POST', { item, name: 'n-' + item });
    const { page, context } = await open('?undo=1500');
    await row(page, 'two').locator('.bring-delete').click();
    await page.waitForSelector('.bring-row.is-removed .bring-undo');
    assert.equal(await page.textContent('.bring-removed-note'), 'removed two');
    assert.match(await focusClass(page), /bring-undo/);
    await page.waitForFunction(async () => (await (await fetch('/api/bring')).json()).rows.length === 2);
    if (shots) await page.screenshot({ path: join(shots, `${name}-undo.png`) });
    await page.click('.bring-undo');
    await page.waitForFunction(() => !document.querySelector('.is-removed') && !document.querySelector('.is-pending'));
    assert.deepEqual(await rowTexts(page), [['one', 'n-one'], ['two', 'n-two'], ['three', 'n-three']]);
    assert.deepEqual((await serverRows()).map((r) => r.item), ['one', 'two', 'three']);
    assert.match(await focusClass(page), /bring-edit/);

    // keyboard: Enter on the focused remove button, then let the undo run out
    await row(page, 'one').locator('.bring-delete').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.bring-row.is-removed');
    await page.waitForSelector('.bring-row.is-removed', { state: 'detached', timeout: 4000 });
    assert.deepEqual(await rowTexts(page), [['two', 'n-two'], ['three', 'n-three']]);
    assert.deepEqual((await serverRows()).map((r) => r.item), ['two', 'three']);
    assert.notEqual(await page.evaluate(() => document.activeElement === document.body), true); // focus didn't fall off the page
    await context.close();
  });

  await step("a refresh brings in other people's changes without clobbering what is being typed", async () => {
    const a = (await other('POST', { item: 'salad' })).id;
    const b = (await other('POST', { item: 'bread', name: 'sam' })).id;
    const { page, context } = await open('?poll=300');
    await row(page, 'salad').locator('.bring-edit').click();
    await page.keyboard.type('viv'); // in the name field of "salad", unfinished
    await page.fill('.bring-add .bring-input--item', 'half typed');
    await page.focus('.bring-edit-form .bring-input--name');

    await other('PATCH', { id: a, item: 'big salad' }); // someone renames the row being edited
    await other('PATCH', { id: b, name: 'samantha' });
    await other('POST', { item: 'wine', name: 'kevin' });
    await other('DELETE', { id: b });
    await other('POST', { item: 'bread', name: 'peter' });

    await row(page, 'wine').waitFor(); // the refresh arrived
    await page.waitForFunction(() => [...document.querySelectorAll('.bring-name')].some((n) => n.textContent === 'peter'));
    assert.equal(await page.inputValue('.bring-edit-form .bring-input--name'), 'viv');
    assert.match(await focusClass(page), /bring-input--name/);
    assert.equal(await page.inputValue('.bring-add .bring-input--item'), 'half typed');
    await page.keyboard.type('ian'); // keeps typing through more refreshes
    await page.waitForTimeout(700);
    assert.equal(await page.inputValue('.bring-edit-form .bring-input--name'), 'vivian');
    await page.keyboard.press('Enter');
    await page.waitForFunction(async () => (await (await fetch('/api/bring')).json()).rows[0].name === 'vivian');
    // only the name was sent, so the other person's rename of the same row survived
    assert.deepEqual((await serverRows()).map((r) => [r.item, r.name]), [['big salad', 'vivian'], ['wine', 'kevin'], ['bread', 'peter']]);
    await page.waitForFunction(() => document.querySelector('.bring-item').textContent === 'big salad');
    assert.deepEqual(await rowTexts(page), [['big salad', 'vivian'], ['wine', 'kevin'], ['bread', 'peter']]);
    assert.equal(await page.inputValue('.bring-add .bring-input--item'), 'half typed');
    await context.close();
  });

  await step('no polling while the tab is hidden or the list is scrolled far off screen', async () => {
    await other('POST', { item: 'first' });
    const { page, context } = await open('?poll=200');
    await page.evaluate(() => { const s = document.createElement('div'); s.style.height = '6000px'; document.body.insertBefore(s, document.querySelector('#bring-heading')); window.scrollTo(0, 0); });
    await page.waitForTimeout(500);
    let gets = 0;
    page.on('request', (r) => { if (r.url().endsWith('/api/bring') && r.method() === 'GET') gets++; });
    await page.waitForTimeout(900);
    assert.equal(gets, 0, 'polled while off screen');
    await page.evaluate(() => document.querySelector('#bring').scrollIntoView());
    await page.waitForTimeout(900);
    assert.ok(gets >= 2, 'did not resume polling when scrolled back');
    await context.close();
  });

  await step('API unreachable: last known list stays, read-only, with a short note; recovers by itself', async () => {
    await other('POST', { item: 'ice', name: 'vivian' });
    await other('POST', { item: 'cups' });
    const { page, context } = await open('?poll=300');
    assert.equal((await rowTexts(page)).length, 2);
    expectNetworkNoise = true;
    await post('/__test/down', { down: true });
    await page.waitForSelector('.bring[data-bring-state="offline"]');
    assert.equal(await page.isVisible('.bring-offline'), true);
    assert.equal(await page.textContent('.bring-offline'), "can't reach the list right now");
    assert.deepEqual(await rowTexts(page), [['ice', 'vivian'], ['cups', 'still needed']]);
    assert.equal(await page.$$eval('.bring button', (els) => els.every((b) => b.disabled)), true);
    if (shots) await page.screenshot({ path: join(shots, `${name}-offline.png`) });

    // a fresh visit while it is down: shows the list this browser saw last time
    const second = await open('?poll=300', context);
    assert.equal(await second.page.getAttribute('.bring', 'data-bring-state'), 'offline');
    assert.deepEqual(await rowTexts(second.page), [['ice', 'vivian'], ['cups', 'still needed']]);
    await second.page.close();

    await post('/__test/down', { down: false });
    await page.waitForSelector('.bring[data-bring-state="ready"]', { timeout: 8000 });
    assert.equal(await page.isHidden('.bring-offline'), true);
    assert.equal(await page.$$eval('.bring button', (els) => els.some((b) => b.disabled)), false);
    await add(page, 'works again', '');
    await page.waitForFunction(async () => (await (await fetch('/api/bring')).json()).rows.length === 3);
    await context.close();
  });

  await step('a write that fails is rolled back (outage mid-click, and a refused write)', async () => {
    await other('POST', { item: 'keep me', name: 'vivian' });
    const { page, context } = await open('?poll=60000');
    expectNetworkNoise = true;
    // outage the page hasn't noticed yet: delete, edit and add all roll back
    await post('/__test/down', { down: true });
    await page.click('.bring-delete');
    await page.waitForSelector('.bring[data-bring-state="offline"]');
    assert.deepEqual(await rowTexts(page), [['keep me', 'vivian']]);
    assert.equal(await page.locator('.is-removed').count(), 0);
    await post('/__test/down', { down: false });
    await page.waitForSelector('.bring[data-bring-state="ready"]', { timeout: 8000 });

    await post('/__test/down', { down: true });
    await add(page, 'never arrives', 'x');
    await page.waitForSelector('.bring[data-bring-state="offline"]');
    assert.deepEqual(await rowTexts(page), [['keep me', 'vivian']]);
    assert.equal(await page.inputValue('.bring-add .bring-input--item'), 'never arrives'); // text handed back
    await post('/__test/down', { down: false });
    await page.waitForSelector('.bring[data-bring-state="ready"]', { timeout: 8000 });
    assert.equal((await serverRows()).length, 1);

    // refused by the server (rate limit): rolled back with a short inline message
    // (the limit is 20 writes a minute per IP; the test server sees everything as one IP, and 1 write is already used)
    for (let i = 0; i < 19; i++) await other('PATCH', { id: (await serverRows())[0].id, name: 'n' + i });
    await page.evaluate(() => window.bring.refresh());
    await page.waitForFunction(() => document.querySelector('.bring-name').textContent === 'n18');
    await page.click('.bring-edit');
    await page.fill('.bring-edit-form .bring-input--item', 'changed');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.bring-error:not([hidden])');
    assert.equal(await page.textContent('.bring-error'), 'slow down a little, then try again in a minute');
    await page.waitForFunction(() => document.querySelector('.bring-item').textContent === 'keep me');
    assert.equal((await serverRows())[0].item, 'keep me');
    await context.close();
  });

  await browser.close();
  console.log(`${name} (${target.type} ${browser.version()})`);
  console.log(steps.join('\n'));
  if (problems.length) { failures++; console.log('  FAIL console/page problems:\n   ' + problems.join('\n   ')); }
  else console.log('  ok   no console errors, page errors or dialogs');
}

await srv.close();
console.log(failures ? `\n${failures} FAILED` : '\nall browser checks passed');
process.exit(failures ? 1 : 0);
