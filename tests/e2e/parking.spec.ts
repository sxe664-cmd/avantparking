import { test as base, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { openSql } from '../sqlite/sql';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { formatInTimeZone } from 'date-fns-tz';
import { fakeMail, fakeStripe, recoveryStaffEmail, urls } from './local-stack';
import { accountEncryptionKey, encryptAccountSecret } from '../../lib/server/account-cipher';

const sizes = [{ width:390,height:844 },{ width:820,height:1180 },{ width:1440,height:900 }];
function appAlert(page: Page) {
  return page.locator('[role="alert"]:not(#__next-route-announcer__)');
}

function watchBrowserErrors(page: Page, errors: string[]) {
  page.on('console', message => {
    if (message.type() === 'error' || /hydrat|server.rendered/i.test(message.text())) {
      errors.push(`${page.url()} [${message.type()}] ${message.text()}`);
    }
  });
  page.on('pageerror', error => errors.push(`${page.url()} ${error.message}`));
}

const test = base.extend<{ browserErrors: void }>({
  browserErrors: [async ({ context }, use) => {
    const errors: string[] = [];
    context.on('page', page => watchBrowserErrors(page, errors));
    await use();
    expect(errors, 'Browser errors and hydration warnings').toEqual([]);
  }, { auto: true }],
});

const signupPassword = `signup-${randomUUID()}`;
let databaseFile: string;
let sql: ReturnType<typeof openSql>;
test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  const errors: string[] = [];
  watchBrowserErrors(page, errors);
  try {
    await page.goto(urls.app);
    await expect(page).toHaveTitle('Avant Parking');
    await waitForHydration(page);
    expect(errors, 'Browser errors and hydration warnings').toEqual([]);
  } finally { await page.close(); }
  databaseFile = JSON.parse(await readFile('artifacts/local-stack.json','utf8')).databaseFile;
  sql = openSql(databaseFile);
  await mkdir('artifacts/screenshots',{recursive:true});
});
test.afterAll(() => { sql?.close(); });
async function waitForHydration(page: Page) {
  // Next exposes this flag when the local server runs with __NEXT_TEST_MODE.
  await page.waitForFunction(() => '__NEXT_HYDRATED' in window && window.__NEXT_HYDRATED === true);
  await page.waitForLoadState('networkidle');
}

async function capture(page: Page, name: string, overlay = false) {
  await waitForHydration(page);
  for (const size of sizes) {
    await page.setViewportSize(size);
    if (size === sizes[0]) {
      // A fading dialog blends with the backdrop, so axe would measure colors no one sees once it settles.
      await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'));
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect.soft(violations.flatMap(violation => violation.nodes.map(node => ({
        page: name, rule: violation.id, selector: node.target, details: node.failureSummary,
      }))), `WCAG 2.1 AA accessibility on ${name}`).toEqual([]);
    }
    if (overlay) {
      await expect(async () => {
        const box = await page.getByRole('dialog').boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.y).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(size.width);
        expect(box!.y + box!.height).toBeLessThanOrEqual(size.height);
      }, `Dialog fits within ${size.width}×${size.height}`).toPass({ timeout: 5_000 });
    }
    await page.screenshot({ path:`artifacts/screenshots/${name}-${size.width}.png`, fullPage:true, animations:'disabled' });
  }
}
async function login(page: Page, email='staff@avantstay.com', password='test-password') { await page.goto('/staff/login'); await page.getByLabel('Email',{exact:true}).fill(email); await page.getByLabel('Password',{exact:true}).fill(password); await page.getByRole('button',{name:'Sign in',exact:true}).click(); await expect(page).toHaveURL(email === 'outsider@example.test' ? /reason=unauthorized/ : `${urls.app}/staff`); }
async function purchase(page: Page, plate: string, overnight=false) { await page.goto('/sense28'); await page.getByLabel('License plate').fill(plate); await page.getByLabel('Vehicle make').fill('Toyota'); await page.getByLabel('Email address').fill(`${plate.toLowerCase()}@example.test`); if(overnight) await page.getByRole('radio',{name:'Overnight',exact:true}).click(); await page.getByRole('checkbox', { name: 'I agree to the terms' }).check(); await page.getByRole('button',{name:/Continue to payment/}).click(); await expect(page).toHaveURL(url => url.origin === urls.stripe && url.pathname.startsWith('/checkout/')); }
async function pay(page: Page) { await page.getByRole('button',{name:'Pay',exact:true}).click(); await expect(page).toHaveURL(/\/p\//); await expect(page.getByText('Active',{exact:true})).toBeVisible(); }
// The local stack rewrites this file in place, so a read can land mid-write; read again until it parses.
async function emails(): Promise<Array<{subject:string;text:string;html:string;to:string|string[];idempotencyKey:string;from:{address:string;name:string}}>> {
  for (let attempt = 1; ; attempt++) {
    try { return JSON.parse(await readFile('artifacts/emails.json','utf8')); }
    catch (error) { if (!(error instanceof SyntaxError) || attempt === 20) throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
  }
}

test('shared SMTP credentials stay private in staff and guest pages', async ({ page, request }) => {
  await login(page);
  await page.goto('/staff/settings');
  await waitForHydration(page);
  for (const html of [await page.content(), await (await request.get('/staff/settings')).text(), await (await request.get('/')).text()]) {
    expect(html).not.toContain(fakeMail.key);
    expect(html).not.toContain(fakeMail.login);
  }
});

// Separate from the purchase journey: next dev compiling a new route can reload an open page.
test('policy pages load with their titles', async ({ request }) => {
  for (const [path, title] of [['/sense28/terms', 'Parking Terms'], ['/sense28/privacy', 'Privacy Policy'], ['/sense28/refunds', 'Refund Policy']]) {
    const response = await request.get(path);
    await expect(response).toBeOK();
    expect(await response.text()).toContain(`<title>${title}</title>`);
  }
});

test('purchase hourly, confirmation link, extension, overnight and responsive guest evidence',async({page})=>{
  await page.setViewportSize(sizes[0]);
  await page.goto('/sense28');
  await capture(page,'guest-hourly');
  await page.setViewportSize(sizes[0]);
  const plate = page.getByRole('textbox', { name: 'License plate', exact: true });
  const make = page.getByRole('textbox', { name: 'Vehicle make', exact: true });
  const emailBox = page.getByRole('textbox', { name: 'Email address', exact: true });
  await expect(plate).toHaveJSProperty('required', true);
  await expect(make).toHaveJSProperty('required', true);
  await expect(emailBox).toHaveJSProperty('required', true);
  // Guests are asked for these three things and nothing else.
  await expect(page.getByRole('textbox')).toHaveCount(3);
  expect((await plate.boundingBox())?.y).toBe((await make.boundingBox())?.y);
  // Sense28 has its own logo, so the guest header shows it, served from the database, instead of AvantStay's.
  const logo = page.getByRole('banner').getByRole('img', { name: 'Sense28' });
  await expect(logo).toHaveAttribute('src', '/sense28/logo');
  await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(476);
  const terms = page.getByRole('checkbox', { name: 'I agree to the terms' });
  const payButton = page.getByRole('button', { name: /Continue to payment/ });
  await expect(payButton).toBeDisabled();
  const termsLink = page.getByRole('link', { name: 'terms', exact: true });
  await expect(termsLink).toHaveAttribute('href', '/sense28/terms');
  await expect(termsLink).toHaveAttribute('target', '_blank');
  const popupOpened = page.waitForEvent('popup');
  await termsLink.click();
  const popup = await popupOpened;
  await expect(popup.getByRole('heading', { name: 'Parking Terms', exact: true })).toBeVisible();
  await popup.close();
  await terms.check();
  await expect(payButton).toBeEnabled();
  await terms.uncheck();
  await expect(payButton).toBeDisabled();
  await expect(page.locator('footer')).toContainText('Need a hand?');
  await expect(page.locator('footer').getByRole('link')).toHaveCount(0);
  const dial = page.getByRole('slider', { name: 'Parking duration' });
  await dial.scrollIntoViewIfNeeded();
  const box = (await dial.boundingBox())!;
  const moveAroundDial = (degrees: number) => {
    const angle = degrees * Math.PI / 180;
    const radius = box.width * 0.44;
    return page.mouse.move(box.x + box.width / 2 + Math.sin(angle) * radius, box.y + box.height / 2 - Math.cos(angle) * radius);
  };
  await moveAroundDial(210);
  await page.mouse.down();
  await moveAroundDial(217);
  await expect(dial).toHaveAttribute('aria-valuetext', '1 hour 15 minutes');
  await expect(page.getByRole('button', { name: /Continue to payment.*\$3\.75/ })).toBeVisible();
  await expect(page.getByText('Your space is held for 5 minutes while you pay.')).toBeVisible();
  await page.mouse.up();
  const parkingType = page.getByRole('radiogroup', { name: 'Parking type' });
  const overnight = parkingType.getByRole('radio', { name: 'Overnight' });
  const hourly = parkingType.getByRole('radio', { name: 'Hourly' });
  await overnight.click();
  await expect(overnight).toBeChecked();
  await capture(page,'guest-overnight');
  await expect(dial).toHaveCount(0);
  await page.locator('form').evaluate(form=>form.setAttribute('novalidate',''));
  await page.getByRole('checkbox', { name: 'I agree to the terms' }).check(); await page.getByRole('button',{name:/Continue to payment/}).click(); await expect(appAlert(page)).toBeVisible(); await capture(page,'guest-validation-overnight');
  await overnight.press('ArrowLeft');
  await expect(hourly).toBeChecked();
  await expect(dial).toBeVisible();
  await capture(page,'guest-validation-hourly');
  await purchase(page,'E2EHOUR'); await pay(page); await capture(page,'success');
  const permitHtml = await page.content();
  expect(permitHtml).not.toContain(fakeMail.address);
  expect(permitHtml).not.toContain(fakeMail.key);
  await expect.poll(async()=> (await emails()).filter(e=>e.subject==='Parking confirmed'&&e.text.includes('E2EHOUR')).length).toBe(1);
  const email=(await emails()).find(e=>e.subject==='Parking confirmed'&&e.text.includes('E2EHOUR'))!;
  expect(email.from).toEqual({ address: fakeMail.address, name: "Sense28 Parking" });
  expect(email.text).not.toMatch(/^Room:/m);
  const link=email.text.split(/\s+/).find(value => value.startsWith(`${urls.app}/p/`))!; await page.goto(link); await expect(page.getByText('E2EHOUR',{exact:true})).toBeVisible();
  // The "View your permit" button must lead a guest with nothing but the email to the right permit.
  const button = email.html.match(/<a href="([^"]+)"[^>]*>View your permit<\/a>/)?.[1];
  expect(button).toBe(link);
  const guest = await page.context().browser()!.newContext({ viewport: { width: 390, height: 800 } });
  const permitPage = await guest.newPage();
  await permitPage.goto(button!);
  await expect(permitPage.getByRole('heading', { name: 'Your parking permit' })).toBeVisible();
  await expect(permitPage.getByText('Active', { exact: true })).toBeVisible();
  await expect(permitPage.getByText('E2EHOUR', { exact: true })).toBeVisible();
  await expect(permitPage.getByLabel('Parking time remaining')).toContainText('left');
  const validUntil = email.text.match(/^Valid until: (.+)$/m)![1];
  const amount = email.text.match(/^Amount: (.+)$/m)![1];
  await expect(permitPage.getByText(validUntil, { exact: true })).toBeVisible();
  await expect(permitPage.getByText(amount, { exact: true }).first()).toBeVisible();
  await expect(permitPage.getByText('Your parking is confirmed.', { exact: false })).toBeVisible();
  await expect(permitPage.getByRole('heading', { name: 'Extend your parking' })).toBeVisible();
  await expect(permitPage.getByRole('checkbox', { name: 'I agree to the terms' })).toHaveCount(0);
  await capture(permitPage, 'permit-from-email');
  await guest.close();
  await expect(page.getByRole('checkbox', { name: 'I agree to the terms' })).toHaveCount(0);
  const before=sql.query<{ ends_at: string }>("select ends_at from permits where plate='E2EHOUR'").rows[0].ends_at;
  await dial.press('ArrowRight');
  await expect(dial).toHaveAttribute('aria-valuetext', '1 hour 15 minutes');
  await page.getByRole('button',{name:/Pay for extension/}).click(); await pay(page);
  expect(Date.parse(sql.query<{ ends_at: string }>("select ends_at from permits where plate='E2EHOUR'").rows[0].ends_at) - Date.parse(before)).toBe(4_500_000);
  await expect.poll(async()=>(await emails()).some(e=>e.subject==='Parking extended'&&e.text.includes('E2EHOUR'))).toBe(true);
  await purchase(page,'E2ENIGHT',true); await pay(page); expect(sql.query("select mode,status from permits where plate='E2ENIGHT'").rows[0]).toEqual({mode:'overnight',status:'active'});
});

test('a guest who taps before the page scripts run still reaches checkout, and the permit address stays private',async({page})=>{
  await purchase(page,'E2EEARLY'); await pay(page);
  const permitUrl = page.url().split('?')[0];
  // JavaScript off is the same as tapping before the scripts load: the browser posts the form the old way.
  const early = await page.context().browser()!.newContext({ javaScriptEnabled: false });
  const earlyPage = await early.newPage();
  const referers: Array<string | undefined> = [];
  earlyPage.on('request', request => { if (!request.url().startsWith(urls.app)) referers.push(request.headers().referer); });
  await earlyPage.goto(permitUrl);
  await earlyPage.getByRole('button', { name: /Pay for extension/ }).click();
  await expect(earlyPage).toHaveURL(new RegExp(`^${urls.stripe}/`));
  expect(referers.length).toBeGreaterThan(0);
  expect(referers.every(referer => referer === undefined)).toBe(true);
  await early.close();
});
test('cancel and decline never activate; capacity full; tampered token 404',async({page,request})=>{
  await purchase(page,'E2EUNPAY'); await page.getByRole('button',{name:'Decline',exact:true}).click(); await expect(page.getByRole('heading',{name:/card declined/})).toBeVisible();
  expect(sql.query("select status from permits where plate='E2EUNPAY' order by created_at desc limit 1").rows[0].status).toBe('pending');
  await page.getByRole('link',{name:'Try again'}).click(); await page.getByRole('button',{name:'Cancel',exact:true}).click(); await expect(page.getByText('Payment pending',{exact:true})).toBeVisible(); await capture(page,'pending');
  await page.getByRole('button',{name:'Release my space'}).click(); await expect(page.getByText('Payment not completed',{exact:true})).toBeVisible();
  expect(sql.query("select status from permits where plate='E2EUNPAY' order by created_at desc limit 1").rows[0].status).toBe('void');
  const original=sql.query('select capacity from settings').rows[0].capacity;
  try { sql.query('update main.settings set capacity=1 where property_id=1'); await page.goto('/sense28'); await page.getByLabel('License plate').fill('E2EFULL'); await page.getByLabel('Vehicle make').fill('Toyota'); await page.getByLabel('Email address').fill('full@example.test'); await page.getByRole('checkbox', { name: 'I agree to the terms' }).check(); await page.getByRole('button',{name:/Continue to payment/}).click(); await expect(page.locator('p[role=alert]')).toContainText(/Parking is (currently )?full/); } finally {sql.query('update main.settings set capacity=$1 where property_id=1',[original]);}
  const response=await request.get('/p/11111111-1111-4111-8111-111111111111.tampered', { headers:{ Accept:'text/html' } }); expect(response.status()).toBe(404);
});

test('staff authorization and visual login',async({page})=>{
  for(const path of ['/staff','/staff/settings','/staff/signage']) {await page.goto(path); await expect(page).toHaveURL(/\/staff\/login/);}
  await capture(page,'staff-login'); await login(page,'outsider@example.test'); await expect(page).toHaveURL(/\/staff\/login\?reason=unauthorized/);
  for(const path of ['/staff','/staff/settings','/staff/signage']) {await page.goto(path); await expect(page).toHaveURL(/\/staff\/login/);}
});

test('staff set a password before scripts load, change it in Settings, and cannot reuse the link', async ({ browser, context, page, request }) => {
  const response = await request.post(`${urls.auth}/auth/v1/admin/generate_link`, {
    data: { type: 'recovery', email: recoveryStaffEmail },
  });
  expect(response.ok()).toBe(true);
  const { hashed_token } = await response.json();
  const link = `${urls.app}/staff/set-password?token_hash=${encodeURIComponent(hashed_token)}`;
  const password = `first-${randomUUID()}`;
  const changed = `changed-${randomUUID()}`;

  const early = await browser.newContext({ javaScriptEnabled: false });
  try {
    const setup = await early.newPage();
    await setup.goto(`${urls.app}/staff/set-password`);
    await expect(appAlert(setup)).toContainText('This link has expired or was already used.');
    await expect(setup.getByRole('button', { name: 'Set password', exact: true })).toHaveCount(0);
    await setup.goto(link);
    await setup.getByLabel('New password', { exact: true }).fill(password);
    await setup.getByLabel('Confirm password', { exact: true }).fill(password);
    await setup.getByRole('button', { name: 'Set password', exact: true }).click();
    await expect(setup).toHaveURL(`${urls.app}/staff`);
    // Without scripts the dashboard stays on its streaming fallback; the signed-in staff shell proves the session.
    await expect(setup.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
    await context.addCookies(await early.cookies());
  } finally {
    await early.close();
  }

  async function signOut() {
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page).toHaveURL(`${urls.app}/staff/login`);
  }
  await page.goto('/staff');
  await expect(page.getByRole('heading', { name: 'Parking dashboard' })).toBeVisible();
  await signOut();
  await page.goto(link);
  await page.getByLabel('New password', { exact: true }).fill(changed);
  await page.getByLabel('Confirm password', { exact: true }).fill(changed);
  await page.getByRole('button', { name: 'Set password', exact: true }).click();
  // Next's route announcer is also role="alert" once scripts run.
  await expect(appAlert(page).filter({ hasText: 'This link has expired or was already used.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set password', exact: true })).toHaveCount(0);

  await login(page, recoveryStaffEmail, password);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  for (const [label, value] of [['Current password', password], ['New password', changed], ['Confirm password', changed]]) {
    await page.getByLabel(label, { exact: true }).fill(value);
  }
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByText('Your password was changed.', { exact: true })).toBeVisible();
  for (const label of ['Current password', 'New password', 'Confirm password']) {
    await expect(page.getByLabel(label, { exact: true })).toHaveValue('');
  }
  await signOut();
  await login(page, recoveryStaffEmail, changed);
});

test('staff vehicle correction, manual and complimentary, extension, refund, cancellation, revenue',async({page})=>{
  page.on('dialog',dialog=>dialog.accept()); await login(page); await expect(page.getByRole('heading',{name:'Parking dashboard'})).toBeVisible(); await capture(page,'dashboard');
  // A click anywhere on a row opens the permit, and the row menu opens the panel at the chosen step.
  const row = (plate: string) => page.getByRole('row').filter({ has: page.getByRole('link', { name: new RegExp(`Open permit .*${plate}`) }) });
  const closePanel = async () => { await page.keyboard.press('Escape'); await expect(page.getByRole('dialog')).toHaveCount(0); };
  await row('E2EEARLY').getByText('Active', { exact: true }).click(); // A click on any cell, not just the plate, opens the permit.
  await expect(page.getByRole('dialog').getByRole('heading', { name: /E2EEARLY/ })).toBeVisible(); await closePanel();
  await row('E2EEARLY').getByRole('button', { name: 'Actions for E2EEARLY' }).click(); await capture(page, 'row-menu');
  await expect(page.getByRole('menuitem')).toHaveText(['Extend', 'Refund', 'Cancel permit']);
  await page.getByRole('menuitem', { name: 'Refund' }).click();
  await expect(page.getByRole('dialog').locator('legend', { hasText: /^Refund payment$/ })).toBeFocused();
  await expect(page.getByLabel('Refund amount (USD)')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('action')).toBeNull();
  await closePanel();
  // Keyboard only: Enter opens the menu on its first item, ArrowDown moves to Refund, Enter opens the refund form.
  await row('E2EEARLY').getByRole('button', { name: 'Actions for E2EEARLY' }).focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Extend' })).toBeFocused();
  await page.keyboard.press('ArrowDown'); await expect(page.getByRole('menuitem', { name: 'Refund' })).toBeFocused(); await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').locator('legend', { hasText: /^Refund payment$/ })).toBeFocused(); await closePanel();
  await row('E2EHOUR').getByRole('button', { name: 'Actions for E2EHOUR' }).click(); await page.getByRole('menuitem', { name: 'Refund' }).click();
  await expect(page.getByText('Choose the payment to refund.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Refund amount (USD)')).toHaveCount(0); await closePanel();
  for (const [item, form] of [['Extend', 'Extend permit'], ['Cancel permit', 'Cancel permit']] as const) {
    await row('E2EEARLY').getByRole('button', { name: 'Actions for E2EEARLY' }).click(); await page.getByRole('menuitem', { name: item }).click();
    await expect(page.getByRole('dialog').locator('legend', { hasText: new RegExp(`^${form}$`) })).toBeFocused(); await closePanel();
  }
  await page.getByLabel('Search by plate, email or code').fill('E2EHOUR');
  await expect(page).toHaveURL(url => url.searchParams.get('q') === 'E2EHOUR');
  await expect(row('E2EEARLY')).toHaveCount(0);
  await page.getByRole('link',{name:/Open permit .*E2EHOUR/}).click(); await capture(page,'detail-drawer',true);
  const detail = page.getByRole('dialog');
  await expect(detail.getByText('Paid', { exact:true })).toHaveCount(2);
  await expect(detail.getByText('Sent', { exact:true })).toHaveCount(2);
  await expect(detail.getByText(/· 1 attempt$/)).toHaveCount(2);
  await page.getByRole('button',{name:'Correct vehicle',exact:true}).click(); await expect(page.getByLabel(/room|color/i)).toHaveCount(0); await page.getByLabel('License plate',{exact:true}).fill('E2EFIXED'); await page.getByRole('button',{name:'Correct vehicle',exact:true}).click(); await expect(page.getByText('Vehicle updated.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Extend permit',exact:true}).click(); const settings=sql.query('select timezone from settings').rows[0]; await page.getByLabel(/New end time/).fill(formatInTimeZone(new Date(Date.now()+86400000*3),settings.timezone,"yyyy-MM-dd'T'HH:mm")); await page.getByLabel('Amount collected (USD)').fill('3.00'); await page.getByLabel('Note',{exact:true}).fill('E2E desk extension'); await page.getByRole('button',{name:'Extend permit',exact:true}).click(); await expect(page.getByText('Permit extended.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Refund',exact:true}).first().click(); await page.getByLabel('Refund amount (USD)').fill('1.00'); await page.getByLabel('Reason',{exact:true}).fill('E2E refund'); await page.getByRole('button',{name:'Refund payment',exact:true}).click(); await expect(page.getByText('Refund request recorded.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Cancel permit',exact:true}).click(); await page.getByLabel('Reason',{exact:true}).fill('E2E cancellation'); await page.getByRole('button',{name:'Cancel permit',exact:true}).click(); await expect(page.getByText('Permit cancelled.',{exact:true})).toBeVisible();
  const confirmation=(await emails()).find(e=>e.text.includes('E2EHOUR'))!; const link=confirmation.text.split(/\s+/).find(value => value.startsWith(`${urls.app}/p/`))!; const guest=await page.context().newPage(); await guest.goto(link); await expect(guest.getByText('Cancelled',{exact:true})).toBeVisible(); await capture(guest,'cancelled'); await guest.close();
  for(const [plate,source,amount] of [['E2EMANUL','manual','7.00'],['E2ECOMP','complimentary','0']] as const) {await page.goto('/staff'); await waitForHydration(page); await page.getByRole('button',{name:'New permit',exact:true}).click(); await expect(page.getByRole('dialog')).toBeVisible(); if(source==='manual') await capture(page,'new-permit',true); const dialog=page.getByRole('dialog'); await dialog.getByLabel('Permit type').selectOption(source); await expect(dialog.getByLabel(/room|color/i)).toHaveCount(0); await dialog.getByLabel('Guest email').fill('desk@example.test'); await dialog.getByLabel('License plate',{exact:true}).fill(plate); if(source==='manual')await dialog.getByLabel('Amount collected (USD)').fill(amount); await dialog.getByRole('button',{name:'Create permit',exact:true}).click(); await expect(dialog).not.toBeVisible(); expect(sql.query('select status,source from permits where plate=$1',[plate]).rows[0]).toEqual({status:'active',source}); }
  // Hand calculation: hourly initial + hourly extension + overnight + the early-tap permit + desk extension $3 + manual $7 - refund $1.
  const orders=sql.query("select amount_cents from orders o join permits p on p.id=o.permit_id where p.plate in ('E2EFIXED','E2ENIGHT','E2EEARLY') and o.method='stripe' and o.status='paid'").rows;
  const expected=orders.reduce((sum,row)=>sum+row.amount_cents,0)+300+700-100;
  await page.goto('/staff'); await expect(page.getByLabel('Parking metrics')).toContainText(`$${(expected/100).toFixed(2)}`);
  await expect(page.getByRole('columnheader', { name: 'Vehicle', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Room', exact: true })).toHaveCount(0);
  await waitForHydration(page);
  const statusFilter = page.getByLabel('Permit status');
  await statusFilter.selectOption({ label:'Not paid' });
  await expect(page).toHaveURL(/status=void/);
  const unpaidRow = page.getByRole('row').filter({ hasText:'E2EUNPAY' });
  await expect(unpaidRow.getByText('Not paid', { exact:true })).toBeVisible();
  await unpaidRow.getByRole('link').click();
  await expect(page.getByRole('dialog').getByText('Not paid', { exact:true })).toHaveCount(2);
});

test('settings new rates preserve existing orders; QR download decodes and bytes remain stable; signage print',async({page})=>{
  await login(page);
  const metrics = page.getByRole('region', {name:'Parking metrics'});
  await expect(metrics.locator(':scope > div')).toHaveCount(3);
  for (const period of ['last 7 days','last 30 days','this month','today']) {
    await page.getByLabel('Collected period').selectOption({ label: period });
    await expect(page.getByLabel('Collected period').locator('option:checked')).toHaveText(period);
  }
  await page.getByLabel('Collected period').selectOption({ label: 'last 7 days' });
  // A polling refresh preserves the desk's choice.
  const refreshed = page.waitForResponse(response => response.url().includes('/staff/dashboard-data') && response.ok());
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await refreshed;
  await expect(page.getByLabel('Collected period')).toHaveValue('week');
  await page.goto('/staff/settings'); await capture(page,'settings');
  for (const name of ['Directions to the lot','Front desk email for guest replies','Permitted hours']) {
    await expect(page.getByLabel(name,{exact:true})).toHaveCount(0);
  }
  await expect(page.getByRole('heading',{name:'Staff',exact:true})).toHaveCount(0);
  await expect(page.getByLabel('Longest stay (hours)')).toBeVisible();
  const downloadEvent=page.waitForEvent('download'); await page.getByRole('link',{name:'Download PNG'}).click(); const download=await downloadEvent; await download.saveAs('artifacts/guest-parking-qr.png');
  const before=await readFile('artifacts/guest-parking-qr.png'); const png=PNG.sync.read(before); expect(jsQR(new Uint8ClampedArray(png.data),png.width,png.height)?.data).toBe(`${urls.app}/sense28`);
  const snapshot=sql.query('select id,unit_rate_cents,amount_cents from orders order by id').rows;
  await page.getByLabel('Hourly rate (USD)').fill('9.00'); await page.getByRole('button',{name:'Save settings',exact:true}).click(); await expect(page.getByRole('status').filter({ hasText:'Settings saved.' })).toBeVisible();
  expect(sql.query('select id,unit_rate_cents,amount_cents from orders order by id').rows).toEqual(snapshot);
  await page.reload(); const href=await page.getByRole('link',{name:'Download PNG'}).getAttribute('href'); expect(Buffer.from(href!.split(',')[1],'base64')).toEqual(before);
  await page.goto('/sense28'); await expect(page.locator('form')).toContainText('$9.00');
  await page.goto('/staff/signage'); await expect(page.getByText('Enter your plate and email',{exact:true})).toBeVisible(); await capture(page,'signage'); await page.emulateMedia({media:'print'}); await capture(page,'signage-print');
  // The sign must print on exactly one Letter page.
  const pdf = (await page.pdf({ preferCSSPageSize: true, printBackground: true })).toString('latin1');
  expect(pdf.match(/\/Type\s*\/Page(?!s)/g)).toHaveLength(1);
  // Browsers print their date, title, address and page number in the page margin, so the sign's page has none.
  const margin = await page.evaluate(() => [...document.styleSheets].flatMap(sheet => [...sheet.cssRules])
    .filter((rule): rule is CSSPageRule => rule instanceof CSSPageRule && rule.selectorText === 'parking-sign').map(rule => rule.style.margin));
  expect(margin).toEqual(['0px']);
  await expect(page.getByRole('article', { name: 'Sense28 parking sign' }).getByRole('heading')).toHaveCount(0);
});

test('cron expiring and expired emails sent exactly once across two runs',async({request})=>{
  sql.query('BEGIN IMMEDIATE');
  try {
    sql.query("update main.permits set ends_at=at(300) where property_id=1 and plate='E2EMANUL'");
    sql.query("update main.permits set starts_at=at(-3600), ends_at=at(-300) where property_id=1 and plate='E2ECOMP'");
    sql.query("update main.settings set notify_expiring=1,notify_expired=1 where property_id=1");
    sql.query('COMMIT');
  } catch (error) {
    sql.query('ROLLBACK');
    throw error;
  }
  const run=()=>request.post('/api/cron',{headers:{Authorization:'Bearer local-fake-cron-secret'}});
  expect((await run()).ok()).toBe(true); const first=await emails(); expect((await run()).ok()).toBe(true); expect(await emails()).toEqual(first);
  expect(first.filter(e=>e.subject==='Your parking expires soon'&&e.text.includes('E2EMANUL'))).toHaveLength(1);
  expect(first.filter(e=>e.subject==='Your parking has expired'&&e.text.includes('E2ECOMP'))).toHaveLength(1);
});



test('remembered parking survives reload, stays private to the browser, and expires live', async ({ page, browser }) => {
  await purchase(page, 'E2ERET');
  await pay(page);
  const permitUrl = page.url();
  await page.goto('/sense28');
  const remembered = page.getByRole('link', { name: /View your parking.*E2ERET/ });
  await expect(remembered).toBeVisible();
  await page.reload();
  await expect(remembered).toBeVisible();
  const fresh = await browser.newContext();
  try {
    const other = await fresh.newPage();
    await other.goto(`${urls.app}/sense28`);
    await expect(other.getByRole('navigation', { name: 'Your parking' })).toHaveCount(0);
  } finally { await fresh.close(); }
  await remembered.click();
  await expect(page).toHaveURL(new URL(permitUrl).origin + new URL(permitUrl).pathname);
  // An unpaid extension stays reachable after the original time runs out.
  await page.getByRole('button', { name: /Pay for extension/ }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText(/Extension not paid/)).toBeVisible();
  // starts_at moves too: the database requires ends_at > starts_at.
  sql.query("update main.permits set starts_at=at(-3600),ends_at=at(-1) where property_id=1 and plate='E2ERET'");
  await page.goto('/sense28');
  await expect(page.getByRole('link', { name: /Finish your payment.*E2ERET/ })).toBeVisible();
  sql.query("update main.orders set hold_expires_at=at(-1) where property_id=1 and status='pending' and permit_id=(select id from permits where plate='E2ERET')");
  await page.goto('/sense28');
  await expect(remembered).toHaveCount(0);
  sql.query("update main.permits set ends_at=at(3600),status='cancelled' where property_id=1 and plate='E2ERET'");
  await page.reload();
  await expect(remembered).toHaveCount(0);
});

test('permit countdown advances and expiry updates the status by itself', async ({ page }) => {
  await purchase(page, 'E2ECLOCK');
  await page.clock.install({ time: Date.now() + 2 * 60 * 60_000 });
  await pay(page);
  await waitForHydration(page);
  await page.clock.fastForward(61_000);
  await expect(page.getByRole('button', { name: /Pay for extension/ })).toBeEnabled();
  const countdown = page.getByLabel('Parking time remaining');
  await expect(countdown).toBeVisible();
  const initial = await countdown.textContent();
  await expect.poll(() => countdown.textContent()).not.toBe(initial);
  // Leaving the page and coming back must not hand the guest the time spent away.
  const secondsLeft = async () => {
    const [, h, m, s] = (await countdown.textContent())!.match(/(?:(\d+)h )?(\d+)m (\d+)s/)!;
    return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s);
  };
  const before = await secondsLeft();
  await page.getByRole('link', { name: /Sense28/ }).click();
  await expect(page.getByRole('textbox', { name: 'License plate', exact: true })).toBeVisible();
  await page.waitForTimeout(6_000);
  await page.goBack();
  await page.waitForTimeout(1_500);
  expect(before - await secondsLeft()).toBeGreaterThanOrEqual(6);
  sql.query("update main.permits set ends_at=at(8) where property_id=1 and plate='E2ECLOCK'");
  await page.reload();
  await expect(countdown).toBeVisible();
  await expect(page.getByText('Expired', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Extend your parking' })).toHaveCount(0);
});

test('text typed before the booking page finishes loading is kept', async ({ context, page }) => {
  await context.route(/\/_next\/static\/.*\.js/, async route => { await new Promise(done => setTimeout(done, 3000)); await route.continue(); });
  await page.goto('/sense28', { waitUntil: 'commit' });
  const plate = page.getByLabel('License plate');
  await plate.fill('EARLY1');
  await waitForHydration(page);
  await page.getByLabel('Vehicle make').fill('Toyota');
  await expect(plate).toHaveValue('EARLY1');
});

test('a second booking for a car that already has parking opens its permit on the same phone and explains elsewhere', async ({ page, browser }) => {
  await purchase(page, 'E2ETWICE');
  await pay(page);
  const rebook = async (guest: Page) => {
    await guest.goto('/sense28');
    await waitForHydration(guest);
    await guest.getByLabel('License plate').fill('e2e twice');
    await guest.getByLabel('Vehicle make').fill('Toyota');
    await guest.getByLabel('Email address').fill('e2etwice@example.test');
    await guest.getByRole('checkbox', { name: 'I agree to the terms' }).check();
    await guest.getByRole('button', { name: /Continue to payment/ }).click();
  };
  await rebook(page);
  await expect(page).toHaveURL(/\/p\/[^?]+\?existing=1$/);
  await expect(page.getByText('This car already has parking, so you weren’t charged again.')).toBeVisible();
  await expect(page.getByText('E2ETWICE', { exact: true })).toBeVisible();
  const other = await (await browser.newContext({ baseURL: urls.app })).newPage();
  await rebook(other);
  await expect(other.getByText(/This car already has parking/)).toBeVisible();
  await expect(other).toHaveURL(/\/sense28$/);
  await other.context().close();
});

test('the open dashboard shows new cars and time left by itself and keeps what staff type', async ({ page, browser }) => {
  await page.clock.install();
  await login(page);
  await waitForHydration(page);
  const search = page.getByLabel('Search by plate, email or code');
  await search.fill('E2EL');
  await expect(page).toHaveURL(url => url.searchParams.get('q') === 'E2EL');
  const guest = await (await browser.newContext({ baseURL: urls.app })).newPage();
  await purchase(guest, 'E2ELIVE');
  await pay(guest);
  await purchase(guest, 'E2EHOLD');
  await guest.context().close();
  const row = page.locator('tr', { hasText: 'E2ELIVE' });
  const endIn = (minutes: number) => sql.query(
    "UPDATE main.permits SET starts_at=at(-7200), ends_at=at($1 * 60) WHERE property_id=1 AND plate='E2ELIVE'", [minutes]);
  await expect(row).toHaveCount(0);
  await page.clock.fastForward(31_000);
  await expect(row).toContainText(/(1h 0m|59m) left/);
  await expect(search).toHaveValue('E2EL');
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page).toHaveURL(url => url.search === '');
  await expect(search).toHaveValue('');
  // Unpaid holds stay out of the default list.
  await expect(page.locator('tr', { hasText: 'E2EHOLD' })).toHaveCount(0);

  await page.getByRole('link', { name: /Open permit .*E2ELIVE/ }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'Cancel permit', exact: true }).click();
  await sheet.getByLabel('Reason', { exact: true }).fill('half typed reason');
  await endIn(10);
  await page.clock.fastForward(31_000);
  await expect(row).toContainText(/(10|9)m left/);
  await expect(sheet.getByLabel('Reason', { exact: true })).toHaveValue('half typed reason');

  await page.goto('/staff');
  await waitForHydration(page);
  await page.getByRole('button', { name: 'New permit' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Guest email').fill('half@typed.test');
  await endIn(-5);
  await page.clock.fastForward(31_000);
  await expect(row).toContainText(/Ended [56]m ago/);
  await expect(dialog.getByLabel('Guest email')).toHaveValue('half@typed.test');

  await page.goto('/staff');
  await capture(page, 'dashboard-live');
  await search.fill('E2EHOLD');
  await expect(page).toHaveURL(url => url.searchParams.get('q') === 'E2EHOLD');
  await expect(page.locator('tr', { hasText: 'E2EHOLD' })).toContainText('Pending');
});

test('dashboard search keeps every slowly typed character and focus across URL updates', async ({ page }) => {
  await login(page);
  await waitForHydration(page);
  const search = page.getByLabel('Search by plate, email or code');
  const historyLength = await page.evaluate(() => history.length);
  await search.focus();
  for (const query of ['A', 'AB', 'ABC']) {
    await page.keyboard.type(query.at(-1)!);
    await expect(page).toHaveURL(url => url.searchParams.get('q') === query && !url.searchParams.has('status'));
    await expect(search).toHaveValue(query);
    await expect(search).toBeFocused();
  }
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
});

test('dashboard search keeps the latest query when an older request finishes late', async ({ page }) => {
  await login(page);
  await waitForHydration(page);
  const search = page.getByLabel('Search by plate, email or code');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/staff' && url.searchParams.get('q') === 'AB', async route => {
    const response = await route.fetch();
    started.resolve();
    await release.promise;
    try { await route.fulfill({ response }); }
    finally { sent.resolve(); }
  });
  try {
    await search.fill('AB');
    await started.promise;
    await page.keyboard.type('C');
    await expect(page).toHaveURL(url => url.searchParams.get('q') === 'ABC');
  } finally {
    release.resolve();
  }
  await sent.promise;
  await page.waitForLoadState('networkidle');
  await expect(page).toHaveURL(url => url.searchParams.get('q') === 'ABC');
  await expect(search).toHaveValue('ABC');
  await expect(search).toBeFocused();
});

test('dashboard status applies on pick, Enter searches at once, and filtering adds no history', async ({ page }) => {
  await login(page);
  await waitForHydration(page);
  const status = page.getByLabel('Permit status');
  const search = page.getByLabel('Search by plate, email or code');
  const historyLength = await page.evaluate(() => history.length);
  await expect(page.getByRole('button', { name: 'Apply filters' })).toHaveCount(0);
  await status.selectOption('expired');
  await expect(page).toHaveURL(url => url.search === '?status=expired');
  await search.fill('ZZZ');
  await search.press('Enter');
  await expect(page).toHaveURL(url => url.searchParams.get('q') === 'ZZZ' && url.searchParams.get('status') === 'expired');
  await status.selectOption('now');
  await expect(page).toHaveURL(url => url.searchParams.get('q') === 'ZZZ' && !url.searchParams.has('status'));
  await expect(status).toHaveValue('all');
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page).toHaveURL(url => url.search === '');
  await expect(status).toHaveValue('now');
  await expect(search).toHaveValue('');
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
});

// Plain test: the outage logs the server error this journey is about.
base('the open dashboard comes back by itself after a database outage', async ({ page }) => {
  await page.clock.install();
  await login(page);
  await waitForHydration(page);
  const search = page.getByLabel('Search by plate, email or code');
  const stale = page.getByText(/Not updating/);
  // SQLite validates schema changes against this connection's temp views, so use a connection without them.
  const outage = new Database(databaseFile, { fileMustExist: true });
  try {
    const down = () => outage.exec('ALTER TABLE main.staff RENAME TO staff_down');
    const up = () => outage.exec('ALTER TABLE main.staff_down RENAME TO staff');
    // A screen that is already open keeps its list and says it is old.
    down();
    try {
      await page.clock.fastForward(31_000);
      await expect(stale).toBeVisible();
      await expect(search).toBeVisible();
    } finally { up(); }
    await page.clock.fastForward(31_000);
    await expect(stale).toBeHidden();
    // A screen opened during the outage shows the error page, then recovers.
    down();
    try {
      await page.goto('/staff');
      await expect(page.getByRole('heading', { name: 'We can’t reach the parking system' })).toBeVisible();
      await page.waitForLoadState('networkidle');
    } finally { up(); }
    await page.clock.fastForward(31_000);
    await expect(search).toBeVisible();
  } finally { outage.close(); }
});

// Plain test: the browser logs the 502 this journey is about.
base('a gateway error during a refresh keeps the open form and updating resumes', async ({ page }) => {
  await page.clock.install();
  await login(page);
  await waitForHydration(page);
  await page.getByRole('button', { name: 'New permit' }).click();
  const email = page.getByRole('dialog').getByLabel('Guest email');
  await email.fill('half@typed.test');
  // A health check still answers but every page and data read fails, however the screen asks.
  const gateway = /\/staff(\/|\?|$)/;
  let failed = 0;
  await page.route(gateway, route => {
    if (route.request().method() === 'HEAD') return route.continue();
    failed++; return route.fulfill({ status: 502, body: 'Bad gateway' });
  });
  await page.clock.fastForward(31_000);
  await expect.poll(() => failed).toBeGreaterThan(0);
  // Give a page reload time to happen before looking for the typed text.
  await page.waitForTimeout(1_000);
  await expect(email).toHaveValue('half@typed.test');
  await expect(page.getByText(/Not updating/)).toBeVisible();
  await page.unroute(gateway);
  await page.clock.fastForward(31_000);
  await expect(page.getByText(/Not updating/)).toBeHidden();
  await expect(email).toHaveValue('half@typed.test');
});

test('staff signup confirms a work email, sets up the second property, and skips setup for the next staff member', async ({ page, request }) => {
  test.setTimeout(120_000);
  sql.query(`INSERT INTO main.properties(id, slug, name, timezone, created_at) VALUES(2, 'signup-property', 'Signup Property', 'America/New_York', at(0))`);
  sql.query(`INSERT INTO main.permits(id, code, property_id, plate, make, email, mode, status, source, starts_at, ends_at, created_at)
    VALUES(uuid(), 'FIRSTLOT', 1, 'FIRSTLOT', 'Toyota', 'firstlot@example.test', 'hourly', 'active', 'manual', at(0), at(3600), at(0))`);
  const password = signupPassword;

  async function signUp(email: string) {
    await page.goto('/staff/signup');
    await waitForHydration(page);
    if (email === 'personal@example.test') await capture(page, 'setup-1-signup');
    await page.getByLabel('Name', { exact: true }).fill('Parking Staff');
    await page.getByLabel('Work email', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
  }
  async function confirmation(email: string) {
    const response = await request.get(`${urls.auth}/__test/confirmation`, { params: { email } });
    await expect(response).toBeOK();
    const { token_hash } = await response.json();
    return `${urls.app}/staff/confirm?token_hash=${encodeURIComponent(token_hash)}`;
  }
  async function joinProperty() {
    await expect(page).toHaveURL(`${urls.app}/staff/setup`);
    await expect(page.getByRole('heading', { name: 'Which property?' })).toBeVisible();
    await waitForHydration(page);
    await expect(page.getByLabel('Setup progress')).toContainText('2 of 5');
    await capture(page, 'setup-2-property');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(appAlert(page)).toContainText('Pick a property to continue.');
    await page.getByLabel('Search properties').fill('Signup Property');
    await page.getByRole('radio', { name: /Signup Property/ }).check();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
  }

  await signUp('personal@example.test');
  await expect(appAlert(page)).toContainText('Use your @avantstay.com work email.');
  for (const email of ['personal@example.test', 'staff@avantstay.com.evil.test']) {
    const denied = await request.post(`${urls.auth}/auth/v1/signup`, { data: { email, password } });
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toMatchObject({ message: 'Use your @avantstay.com work email.' });
  }

  const first = 'signup-first@avantstay.com';
  await signUp(first);
  await expect(page.getByRole('heading', { name: 'Check your inbox' })).toBeVisible();
  await capture(page, 'setup-1a-inbox');
  const oldLink = await confirmation(first);
  const unconfirmed = await request.post(`${urls.auth}/auth/v1/token?grant_type=password`, { data: { email: first, password } });
  expect(unconfirmed.status()).toBe(400);
  expect(await unconfirmed.json()).toMatchObject({ code: 'email_not_confirmed' });
  await page.getByRole('button', { name: 'Resend confirmation email', exact: true }).click();
  await expect.poll(() => confirmation(first)).not.toBe(oldLink);
  await page.goto(oldLink);
  await expect(page).toHaveURL(/\/staff\/signup\/check-email\?error=confirmation$/);
  await page.goto(await confirmation(first));
  await joinProperty();
  await expect(page.getByRole('heading', { name: 'Your lot' })).toBeVisible();
  await page.goto('/staff/settings');
  await expect(page).toHaveURL(urls.app + '/staff/setup');
  await expect(page.getByRole('heading', { name: 'Your lot' })).toBeVisible();
  await waitForHydration(page);
  await expect(page.getByLabel('Setup progress')).toContainText('3 of 5');
  await expect(page.getByLabel('Lot name', { exact: true })).toHaveValue('Public lot');
  await capture(page, 'setup-3-lot');
  await page.getByLabel('Spaces', { exact: true }).fill('12');
  await page.getByLabel('Hourly rate ($)', { exact: true }).fill('4.25');
  await page.getByLabel('Nightly rate ($)', { exact: true }).fill('19.50');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(`${urls.app}/staff/setup/payments`);
  await expect(page.getByLabel('Setup progress')).toContainText('4 of 5');
  await capture(page, 'setup-4-payments');
  await expect(page.getByText('Starts with sk_')).toHaveCount(0);
  await page.getByRole('link', { name: 'Skip for now', exact: true }).click();
  await expect(page).toHaveURL(`${urls.app}/staff/setup/sign`);
  await expect(page.getByLabel('Setup progress')).toContainText('5 of 5');
  await expect(page.getByRole('article')).toContainText('$4.25 per hour');
  await expect(page.getByRole('button', { name: 'Print sign' })).toBeVisible();
  await capture(page, 'setup-5-sign');
  await page.getByRole('button', { name: 'Go to dashboard', exact: true }).click();
  await expect(page).toHaveURL(`${urls.app}/staff`);
  await expect(page.getByRole('heading', { name: 'Parking dashboard' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Payments are not set up yet' })).toBeVisible();
  await capture(page, 'setup-dashboard-banner');
  await expect(page.getByRole('region', { name: 'Parking metrics' })).toContainText('0 of 12');
  await expect(page.getByText('FIRSTLOT', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByLabel('Property name', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Hourly rate (USD)', { exact: true })).toHaveValue('4.25');
  await expect(page.getByLabel('Nightly rate (USD)', { exact: true })).toHaveValue('19.50');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  const second = 'signup-second@avantstay.com';
  await signUp(second);
  await expect(page.getByRole('heading', { name: 'Check your inbox' })).toBeVisible();
  await page.goto(await confirmation(second));
  await expect(page.getByRole('radio', { name: /Signup Property/ })).toBeVisible();
  await expect(page.locator('label', { hasText: 'Signup Property' })).toContainText('Already set up');
  await joinProperty();
  await expect(page).toHaveURL(`${urls.app}/staff`);
  await expect(page.getByRole('region', { name: 'Parking metrics' })).toContainText('0 of 12');
  await expect(page.getByText('FIRSTLOT', { exact: true })).toHaveCount(0);
});


test('a second property address shows its own brand and rates and books its own lot', async ({ page }) => {
  sql.query("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES(2,'signup-property','Signup Property','America/New_York',at(0)) ON CONFLICT(id) DO NOTHING");
  sql.query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,hourly_max_hours,overnight_durations,timezone,reminder_minutes)
    VALUES(2,2,12,1234,1950,4,'[1,2,3]','America/New_York',30)
    ON CONFLICT(id) DO UPDATE SET hourly_rate_cents=1234`);
  await login(page, 'signup-second@avantstay.com', signupPassword);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await waitForHydration(page);
  await page.getByLabel('Stripe secret key', { exact: true }).fill('sk_test_wrong_key');
  await page.getByRole('button', { name: 'Save payment settings', exact: true }).click();
  await expect(appAlert(page)).toContainText('Stripe did not accept that key. Copy the secret key from your Stripe dashboard and try again.');
  await page.getByLabel('Stripe secret key', { exact: true }).fill(fakeStripe.keys[2]);
  await page.getByRole('button', { name: 'Save payment settings', exact: true }).click();
  await expect(page.getByText('Test mode · Taking payments', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Stripe secret key', { exact: true })).toHaveValue('');
  expect(await page.content()).not.toContain(fakeStripe.keys[2]);
  await page.reload();
  expect(await page.content()).not.toContain(fakeStripe.keys[2]);
  expect(await (await page.request.get('/staff/settings')).text()).not.toContain(fakeStripe.keys[2]);
  await page.goto('/signup-property');
  await expect(page.getByText('Signup Property', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Continue to payment/ })).toContainText('$12.34');
  await page.getByLabel('License plate').fill('SECONDLT');
  await page.getByLabel('Vehicle make').fill('Toyota');
  await page.getByLabel('Email address').fill('secondlot@example.test');
  await page.getByRole('checkbox', { name: 'I agree to the terms' }).check();
  await page.getByRole('button', { name: /Continue to payment/ }).click();
  await expect(page).toHaveURL(url => url.origin === urls.stripe && url.pathname.startsWith('/checkout/'));
  const sessionId = new URL(page.url()).pathname.split('/').pop();
  expect(await (await fetch(`${urls.stripe}/__test/session-key/${sessionId}`)).json()).toEqual({ key: fakeStripe.keys[2] });
  // Stay off the return page until the webhook has settled the payment.
  const paid = await page.request.post(page.url(), { form: { action: 'pay' }, maxRedirects: 0 });
  expect(paid.status()).toBe(303);
  expect(await (await page.request.get(`${urls.stripe}/__test/webhook-deliveries`)).json()).toContainEqual({
    url: `${urls.app}/api/stripe/webhook/signup-property`, eventType: 'checkout.session.completed', sessionId, status: 200,
  });
  expect(sql.query("SELECT status FROM main.orders WHERE property_id=2 AND stripe_session_id=$1", [sessionId]).rows).toEqual([{ status: 'paid' }]);
  await page.goto(paid.headers().location);
  await expect(page.getByText('Active', { exact: true })).toBeVisible();
  expect(sql.query("SELECT property_id FROM main.permits WHERE plate='SECONDLT'").rows).toEqual([{ property_id: 2 }]);
  await expect(page.getByText('Signup Property', { exact: true })).toBeVisible();
  await page.goto('/sense28');
  await expect(page.getByRole('navigation', { name: 'Your parking' })).toHaveCount(0);
  await page.goto('/signup-property');
  await expect(page.getByRole('navigation', { name: 'Your parking' })).toContainText('SECONDLT');
});


test('a property that took payments keeps its Stripe account, and a restricted lot refuses guests', async ({ page }) => {
  // Property 2 already took a payment in the second-property test, so a key for another Stripe account is refused.
  await login(page, 'signup-second@avantstay.com', signupPassword);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await waitForHydration(page);
  await page.getByLabel('Stripe secret key', { exact: true }).fill(fakeStripe.restrictedKey);
  await page.getByRole('button', { name: 'Save payment settings', exact: true }).click();
  await expect(appAlert(page)).toContainText('This property already takes payments through another Stripe account. Contact support to switch.');
  // A lot whose Stripe account cannot charge shows the refusal before the guest types anything.
  sql.query("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES(3,'restricted-lot','Restricted Lot','America/New_York',at(0)) ON CONFLICT(id) DO NOTHING");
  sql.query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,hourly_max_hours,overnight_durations,timezone,reminder_minutes)
    VALUES(3,3,5,500,1500,2,'[1]','America/New_York',30) ON CONFLICT(id) DO NOTHING`);
  sql.query(`INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,charges_enabled,details_reason,updated_at)
    VALUES(3,$1,0,0,'requirements.past_due',at(0))
    ON CONFLICT(property_id) DO NOTHING`, [encryptAccountSecret(fakeStripe.restrictedKey, 'stripe:3:secret-key', accountEncryptionKey(fakeStripe.accountSecret))]);
  await page.goto('/restricted-lot');
  await expect(page.getByText('This lot is not taking payments yet.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Continue to payment/ })).toHaveCount(0);
});

test('front desk emails a pay link and the driver accepts terms and pays for their permit', async ({ page }) => {
  const plate = 'DESKLINK';
  const address = 'desk-link@example.test';
  await login(page, 'signup-second@avantstay.com', signupPassword);
  await page.goto('/staff');
  await waitForHydration(page);
  await page.getByRole('button', { name: 'New permit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Permit type').selectOption('pay_link');
  await dialog.getByLabel('License plate', { exact: true }).fill(plate);
  await dialog.getByLabel('Guest email').fill(address);
  await dialog.getByRole('button', { name: 'Send pay link', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const sentLinks = async () => (await emails()).filter(email => email.to.includes(address) && email.subject === 'Pay for parking at Signup Property');
  await expect.poll(async () => (await sentLinks()).length).toBe(1);
  const email = (await sentLinks())[0];
  expect(email.from).toEqual({ address: fakeMail.address, name: "Signup Property Parking" });
  const link = email.text.split(/\s+/).find(value => value.startsWith(`${urls.app}/signup-property?`));
  expect(link).toBeDefined();
  await page.goto(link!);
  await expect(page.getByText('Signup Property', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'License plate', exact: true })).toHaveValue(plate);
  await expect(page.getByLabel('Email address')).toHaveValue(address);
  const terms = page.getByRole('checkbox', { name: 'I agree to the terms' });
  await expect(terms).not.toBeChecked();
  await expect(page.getByRole('button', { name: /Continue to payment/ })).toBeDisabled();
  await page.getByLabel('Vehicle make').fill('Toyota');
  await terms.check();
  await page.getByRole('button', { name: /Continue to payment/ }).click();
  await expect(page).toHaveURL(url => url.origin === urls.stripe && url.pathname.startsWith('/checkout/'));
  await pay(page);
  await expect(page.getByRole('heading', { name: 'Your parking permit' })).toBeVisible();
  await expect(page.getByText(plate, { exact: true })).toBeVisible();
  const confirmations = async () => (await emails()).filter(email => email.subject === 'Parking confirmed' && email.to.includes(address) && email.text.includes(plate));
  await expect.poll(async () => (await confirmations()).length).toBe(1);
  expect((await confirmations())[0].from).toEqual({ address: fakeMail.address, name: 'Signup Property Parking' });
});
