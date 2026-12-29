'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createCredentials } = require('../src/credentials');
const { createService, GOOGLE_TOKEN_URL, MAX_BODY_BYTES } = require('../src/service');

const HELD = { clientId: 'test-client', clientSecret: 'test-secret' };
const SIGN_IN = {
    client_id: 'test-client',
    grant_type: 'authorization_code',
    code: 'the-code',
    code_verifier: 'the-verifier',
    redirect_uri: 'http://127.0.0.1:51234'
};
const RENEW = { client_id: 'test-client', grant_type: 'refresh_token', refresh_token: 'the-refresh-token' };

const google = (status, body) => () =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

/** Runs the real service on a free port, with a Google that the test controls. */
async function withService(options, run) {
    const calls = [];
    const logs = [];
    const answer = options.google || google(200, { access_token: 'the-access-token' });
    const server = createService({
        credentials: async () => HELD,
        log: (line) => logs.push(line),
        ...options,
        fetch: (url, init) => {
            calls.push({ url, fields: Object.fromEntries(new URLSearchParams(init.body)) });
            return answer(calls.length);
        }
    });
    await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (fields) => fetch(`${base}/google-token`, { method: 'POST', body: new URLSearchParams(fields) });
    try {
        await run({ base, post, calls, logs });
    } finally {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
    }
}

test('a sign-in goes to Google with the secret, and Google\'s answer comes back', () =>
    withService({}, async ({ post, calls }) => {
        const res = await post(SIGN_IN);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { access_token: 'the-access-token' });
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(calls[0].url, GOOGLE_TOKEN_URL);
        assert.deepEqual(calls[0].fields, { ...SIGN_IN, client_secret: 'test-secret' });
    }));

test('a renewal sends only the fields it needs', () =>
    withService({}, async ({ post, calls }) => {
        await post({ ...RENEW, client_secret: 'from-the-caller', scope: 'more', code: 'extra' });
        assert.deepEqual(calls[0].fields, { ...RENEW, client_secret: 'test-secret' });
    }));

test('a refusal from Google keeps its status and its reason', () =>
    withService({ google: google(400, { error: 'invalid_grant' }) }, async ({ post }) => {
        const res = await post(RENEW);
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error, 'invalid_grant');
    }));

test('other requests are refused before Google sees them', () =>
    withService({}, async ({ base, post, calls }) => {
        const refused = [
            [{ ...RENEW, client_id: '' }, 'invalid_client'],
            [{ ...RENEW, client_id: 'another-client' }, 'invalid_client'],
            [{ ...RENEW, refresh_token: '' }, 'invalid_request'],
            [{ ...RENEW, grant_type: 'client_credentials' }, 'unsupported_grant_type'],
            [{ ...SIGN_IN, code_verifier: '' }, 'invalid_request'],
            [{ ...SIGN_IN, redirect_uri: 'https://evil.example/callback' }, 'invalid_request'],
            [{ ...SIGN_IN, redirect_uri: 'http://127.0.0.1:1@evil.example/' }, 'invalid_request']
        ];
        for (const [fields, error] of refused) {
            const res = await post(fields);
            assert.equal(res.status, 400);
            assert.equal((await res.json()).error, error);
        }
        assert.equal((await post({ ...RENEW, refresh_token: 'x'.repeat(MAX_BODY_BYTES) })).status, 413);
        assert.equal((await fetch(`${base}/google-token`)).status, 405);
        assert.equal((await fetch(`${base}/other`)).status, 404);
        assert.equal(calls.length, 0);
    }));

test('a failure is temporary for the app, and nothing private reaches the log', async () => {
    const broken = () => Promise.reject(new TypeError('failed with the-refresh-token'));
    await withService({ google: broken }, async ({ post, logs }) => {
        const res = await post(RENEW);
        assert.equal(res.status, 502);
        // invalid_grant would make the app ask the user to connect again.
        assert.equal((await res.json()).error, 'temporarily_unavailable');
        assert.deepEqual(logs, ['could not reach Google: TypeError']);
    });
    const noSecret = async () => { throw new Error('test-secret'); };
    await withService({ credentials: noSecret }, async ({ post, logs }) => {
        assert.equal((await post(RENEW)).status, 503);
        assert.deepEqual(logs, ['could not read the client secret: Error']);
    });
});

test('health is good only when Google accepts the client, and it asks Google rarely', async () => {
    let time = 0;
    const answers = [{ error: 'invalid_grant' }, { error: 'invalid_client' }, { error: 'invalid_grant' }];
    const options = { now: () => time, google: (n) => google(400, answers[n - 1])() };
    await withService(options, async ({ base, calls }) => {
        const health = async () => (await fetch(`${base}/health`)).status;
        assert.equal(await health(), 200);
        assert.equal(await health(), 200);
        assert.equal(calls.length, 1);
        time += 5 * 60 * 1000;
        assert.equal(await health(), 503);
        time += 20 * 1000;
        assert.equal(await health(), 200);
        assert.equal(calls.length, 3);
    });
});

test('the secret is read again after 15 minutes, and a failed read keeps the old one', async () => {
    let time = 0;
    const reads = [
        async () => ({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'one' }),
        async () => { throw new Error('no answer'); },
        async () => ({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'two' })
    ];
    let n = 0;
    const credentials = createCredentials({ env: {}, now: () => time, read: () => reads[n++]() });
    assert.equal((await credentials()).clientSecret, 'one');
    assert.equal((await credentials()).clientSecret, 'one');
    assert.equal(n, 1);
    time += 15 * 60 * 1000;
    assert.equal((await credentials()).clientSecret, 'one');
    time += 60 * 1000;
    assert.equal((await credentials()).clientSecret, 'two');
});

test('a secret with a missing part is an error, and the next request tries again', async () => {
    let value = { GOOGLE_CLIENT_ID: 'id' };
    const credentials = createCredentials({ env: {}, read: async () => value });
    await assert.rejects(credentials());
    value = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'one' };
    assert.equal((await credentials()).clientSecret, 'one');
});
