/**
 * A stored CAPTCHA secret the current `NEXUS_SECRET_KEY` cannot open (#832).
 *
 * After a restore or a botched rotation with the wrong key, the settings page
 * has to say the secret is not set, as it already does for the SMTP password
 * (#342): the operations guide's post-restore check reads
 * `captcha.secret_set` to prove the key is right, and an administrator only
 * re-enters a secret the page says is missing. Sign-in keeps failing closed,
 * and the log says why.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type { AdminSettingsResponse } from '@ferrum-nexus/shared';

import { SMTP_PASSWORD_SETTINGS_KEY } from '../admin/settings-service.js';
import {
  CAPTCHA_SECRET_SETTINGS_KEY,
  CAPTCHA_SETTINGS_KEY,
  createCaptchaService,
} from '../auth/captcha.js';
import { createCrypto } from '../lib/crypto.js';
import { isNexusError } from '../lib/errors.js';
import { buildTestApp, type TestApp, type TestSession } from './helpers.js';

const CAPTCHA_SECRET = 'turnstile-secret-that-must-never-be-logged';
const CAPTCHA_SECRET_PATTERN = new RegExp(CAPTCHA_SECRET);
/** A different `NEXUS_SECRET_KEY`, standing in for the one before a restore. */
const PREVIOUS_SECRET_KEY = 'previous-secret-key-that-is-long-enough-to-be-real-0123456789';
const UNREADABLE_WARNING = /stored CAPTCHA secret cannot be decrypted with the current/;

describe('a CAPTCHA secret that no longer decrypts', () => {
  let harness: TestApp;
  let founder: TestSession;

  before(async () => {
    harness = await buildTestApp({ deps: { startOutboxWorker: false } });
    founder = await harness.registerUser({ email: 'unreadable-founder@example.test' });
  });

  after(async () => {
    await harness.close();
  });

  /** Store the CAPTCHA configuration, its secret sealed by `seal`. */
  async function storeCaptcha(seal: () => string): Promise<void> {
    await harness.store.transaction(async (tx) => {
      await tx.settings.set(
        CAPTCHA_SETTINGS_KEY,
        { enabled: true, provider: 'turnstile', site_key: 'turnstile-site-key' },
        false,
      );
      await tx.settings.set(CAPTCHA_SECRET_SETTINGS_KEY, seal(), true);
    });
  }

  async function secretSet(): Promise<boolean> {
    const response = await harness.authed(founder, { method: 'GET', url: '/api/admin/settings' });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<AdminSettingsResponse>().captcha.secret_set;
  }

  it('reads secret_set: true only while the stored secret decrypts', async () => {
    const current = createCrypto(harness.config.secretKey);
    await storeCaptcha(() => current.encryptJson(CAPTCHA_SECRET_SETTINGS_KEY, CAPTCHA_SECRET));
    assert.equal(await secretSet(), true);

    // Sealed under another NEXUS_SECRET_KEY: a wrong key after a restore.
    await storeCaptcha(() =>
      createCrypto(PREVIOUS_SECRET_KEY).encryptJson(CAPTCHA_SECRET_SETTINGS_KEY, CAPTCHA_SECRET),
    );
    assert.equal(await secretSet(), false, 'a secret sealed under another key is not set');

    // Sealed for another row: its key-bound envelope does not open here.
    await storeCaptcha(() => current.encryptJson(SMTP_PASSWORD_SETTINGS_KEY, CAPTCHA_SECRET));
    assert.equal(await secretSet(), false, 'another row’s envelope is not set');
  });

  it('fails sign-in checks closed and says why in the log, at most once a minute', async () => {
    await storeCaptcha(() =>
      createCrypto(PREVIOUS_SECRET_KEY).encryptJson(CAPTCHA_SECRET_SETTINGS_KEY, CAPTCHA_SECRET),
    );
    const logged: { obj: Record<string, unknown>; message: string }[] = [];
    let asked = 0;
    const captcha = createCaptchaService({
      store: harness.store,
      crypto: createCrypto(harness.config.secretKey),
      transport: async () => {
        asked += 1;
        return { success: true, errors: [] };
      },
      log: (obj, message) => logged.push({ obj, message }),
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(captcha.verify('token'), (error: unknown) => {
        assert.ok(isNexusError(error));
        assert.equal(error.code, 'CAPTCHA_FAILED');
        return true;
      });
    }
    assert.equal(asked, 0, 'no vendor is asked without a usable secret');
    assert.equal(logged.length, 1, 'anonymous retries do not set the log rate');
    assert.match(logged[0]?.message ?? '', UNREADABLE_WARNING);
    assert.doesNotMatch(JSON.stringify(logged), CAPTCHA_SECRET_PATTERN);
  });

  it('logs nothing about decryption when no secret is stored at all', async () => {
    await harness.store.settings.delete(CAPTCHA_SECRET_SETTINGS_KEY);
    const logged: string[] = [];
    const captcha = createCaptchaService({
      store: harness.store,
      crypto: createCrypto(harness.config.secretKey),
      log: (_obj, message) => logged.push(message),
    });
    await assert.rejects(captcha.verify('token'));
    assert.deepEqual(logged, []);
    assert.equal(await secretSet(), false);
  });
});
