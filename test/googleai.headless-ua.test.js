import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as engine from '../src/adapters/googleai/engine/aimodeClient.js';

const { AiModeClient, setChromium } = engine;
const VERSION = '159.0.7258.66';

function expectedUserAgent() {
	return engine.headedUserAgent ? engine.headedUserAgent(VERSION) : 'headed user agent for Chrome 159';
}

function fakeChromium({ version = VERSION } = {}) {
	const calls = { launch: [], newContext: [], launchPersistentContext: [], browserClose: 0 };
	const context = {
		setDefaultTimeout() {},
		on() {},
		close: async () => {},
	};
	const browser = {
		version: () => {
			if (version instanceof Error) throw version;
			return version;
		},
		newContext: async (options) => {
			calls.newContext.push(options);
			return context;
		},
		close: async () => { calls.browserClose += 1; },
	};
	const chromium = {
		launch: async (options) => {
			calls.launch.push(options);
			return browser;
		},
		launchPersistentContext: async (userDataDir, options) => {
			calls.launchPersistentContext.push({ userDataDir, options });
			return context;
		},
	};
	return { calls, chromium };
}

function client(options) {
	return new AiModeClient({ channel: 'chrome', locale: 'en-US', timezoneId: 'Africa/Lagos', ...options });
}

test('headedUserAgent builds the reduced headed Chrome UA per platform', () => {
	assert.equal(typeof engine.headedUserAgent, 'function');
	assert.equal(engine.headedUserAgent(VERSION, 'win32', 'x64'), 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36');
	assert.equal(engine.headedUserAgent(VERSION, 'darwin', 'arm64'), 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36');
	assert.equal(engine.headedUserAgent(VERSION, 'linux', 'x64'), 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36');
	assert.equal(engine.headedUserAgent('not-a-version', 'win32', 'x64'), undefined);
});

test('headless incognito with empty userAgent sends a headed UA to newContext', async () => {
	const fake = fakeChromium();
	setChromium(fake.chromium);
	const c = client({ headless: true, incognito: true, userAgent: '' });
	await c.init();
	assert.equal(fake.calls.newContext.length, 1);
	assert.equal(fake.calls.newContext[0].userAgent, expectedUserAgent());
	assert.equal(fake.calls.newContext[0].userAgent.includes('HeadlessChrome'), false);
});

test('headed incognito with empty userAgent keeps the browser default', async () => {
	const fake = fakeChromium();
	setChromium(fake.chromium);
	const c = client({ headless: false, incognito: true, userAgent: '' });
	await c.init();
	assert.equal(fake.calls.newContext.length, 1);
	assert.equal(fake.calls.newContext[0].userAgent, undefined);
});

test('explicit userAgent wins in headless mode without reading the browser version', async () => {
	const fake = fakeChromium({ version: new Error('version must not be read') });
	setChromium(fake.chromium);
	const c = client({ headless: true, incognito: true, userAgent: 'Custom UA' });
	await c.init();
	assert.equal(fake.calls.newContext[0].userAgent, 'Custom UA');
});

test('headless persistent with empty userAgent probes once and reuses the headed UA', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webappsai-google-profile-'));
	try {
		const fake = fakeChromium();
		setChromium(fake.chromium);
		const c = client({ headless: true, incognito: false, userAgent: '', userDataDir: dir });
		await c.init();
		await c.close();
		await c.init();
		assert.equal(fake.calls.launch.length, 1);
		assert.equal(fake.calls.browserClose, 1);
		assert.equal(fake.calls.launchPersistentContext.length, 2);
		assert.equal(fake.calls.launchPersistentContext[0].options.userAgent, expectedUserAgent());
		assert.equal(fake.calls.launchPersistentContext[1].options.userAgent, expectedUserAgent());
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
