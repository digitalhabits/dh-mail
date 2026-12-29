'use strict';

/**
 * Gmail sign-in for Digital Habits: Mail.
 *
 * Google requires a client secret from a desktop app. The released app does
 * not contain it. The app sends its token request here, this service adds
 * the secret, sends the request to Google and returns Google's answer.
 *
 * - It accepts one client id, and only the two requests that the app makes.
 * - It sends Google only the fields listed below.
 * - It stores nothing. It writes no code, token, address or request to a log.
 * - No mail goes through it.
 */

const http = require('node:http');

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAX_BODY_BYTES = 8 * 1024;
// The app waits 30 seconds, and Amplify stops a request at 30.
const GOOGLE_TIMEOUT_MS = 20 * 1000;
const HEALTH_KEEP_MS = 5 * 60 * 1000;
const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:\d{1,5}(\/[^\s]*)?$/;

const HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'strict-transport-security': 'max-age=31536000'
};

class Refusal extends Error {
    constructor(status, code, description) {
        super(description);
        this.status = status;
        this.code = code;
    }
}

function sendJson(res, status, value) {
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
}

async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        // Keep reading, so that the answer reaches the caller, but keep nothing.
        if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    }
    if (size > MAX_BODY_BYTES) {
        throw new Refusal(413, 'invalid_request', 'The request is too large.');
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** The fields for Google, without the secret. Throws a Refusal. */
function googleFields(incoming, clientId) {
    const field = (name) => (incoming.get(name) || '').trim();

    if (!field('client_id')) throw new Refusal(400, 'invalid_client', 'The client_id is missing.');
    if (field('client_id') !== clientId) throw new Refusal(400, 'invalid_client', 'The client_id is unknown.');

    const grant = field('grant_type');
    if (grant === 'authorization_code') {
        const code = field('code');
        const verifier = field('code_verifier');
        const redirect = field('redirect_uri');
        if (!code || !verifier || !LOOPBACK_REDIRECT.test(redirect)) {
            throw new Refusal(
                400,
                'invalid_request',
                'A sign-in needs a code, a code_verifier and a 127.0.0.1 redirect_uri.'
            );
        }
        return { grant_type: grant, code, code_verifier: verifier, redirect_uri: redirect };
    }
    if (grant === 'refresh_token') {
        const token = field('refresh_token');
        if (!token) throw new Refusal(400, 'invalid_request', 'The refresh_token is missing.');
        return { grant_type: grant, refresh_token: token };
    }
    throw new Refusal(400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are accepted.');
}

function createService({ credentials, fetch = globalThis.fetch, now = Date.now, log = console.error }) {
    let health = null;
    let checking = null;

    // The name of the failure only. A message can hold parts of a request.
    const note = (what, error) => log(`${what}: ${error?.name || 'Error'}`);

    async function getCredentials() {
        try {
            return await credentials();
        } catch (error) {
            note('could not read the client secret', error);
            throw new Refusal(503, 'temporarily_unavailable', 'The sign-in service is not ready.');
        }
    }

    async function askGoogle(fields, { clientId, clientSecret }) {
        try {
            const answer = await fetch(GOOGLE_TOKEN_URL, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: clientId,
                    client_secret: clientSecret,
                    ...fields
                }).toString(),
                redirect: 'error',
                signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS)
            });
            return {
                status: answer.status,
                type: answer.headers.get('content-type') || 'application/json; charset=utf-8',
                body: await answer.text()
            };
        } catch (error) {
            note('could not reach Google', error);
            throw new Refusal(502, 'temporarily_unavailable', 'Google did not answer.');
        }
    }

    async function token(req, res) {
        const incoming = await readBody(req);
        const held = await getCredentials();
        const fields = googleFields(incoming, held.clientId);
        const answer = await askGoogle(fields, held);
        res.writeHead(answer.status, { ...HEADERS, 'content-type': answer.type });
        res.end(answer.body);
    }

    /**
     * Sends Google a token that does not exist. Google looks at the client
     * first: `invalid_grant` means that it accepted the id and the secret.
     */
    async function check() {
        try {
            const held = await getCredentials();
            const answer = await askGoogle({ grant_type: 'refresh_token', refresh_token: 'health-check' }, held);
            let error = '';
            try {
                error = JSON.parse(answer.body).error;
            } catch {
                /* Not JSON, so not a good answer. */
            }
            if (error === 'invalid_grant') return { ok: true };
            log('health: Google did not accept the client');
            return { ok: false, reason: 'google_refused_client' };
        } catch (error) {
            return { ok: false, reason: error.status === 502 ? 'google_unreachable' : 'no_secret' };
        }
    }

    async function healthy() {
        if (health && now() < health.until) return health.result;
        checking ??= check().then((result) => {
            // A failure is kept for a short time only, so that recovery shows soon.
            health = { result, until: now() + (result.ok ? HEALTH_KEEP_MS : 20 * 1000) };
            checking = null;
            return result;
        });
        return checking;
    }

    return http.createServer(async (req, res) => {
        try {
            const path = (req.url || '/').split('?')[0];
            if (path === '/google-token') {
                if (req.method === 'POST') return await token(req, res);
                if (req.method === 'OPTIONS') {
                    res.writeHead(204, HEADERS);
                    return res.end();
                }
                throw new Refusal(405, 'invalid_request', 'Use POST.');
            }
            if (path === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
                const result = await healthy();
                return sendJson(res, result.ok ? 200 : 503, result);
            }
            if (path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
                res.writeHead(200, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' });
                return res.end(
                    'Gmail sign-in service for Digital Habits: Mail. It stores nothing, and no mail goes through it.\n' +
                        'Source: https://github.com/digitalhabits/dh-mail/tree/main/hosting\n'
                );
            }
            throw new Refusal(404, 'not_found', 'There is nothing here.');
        } catch (error) {
            if (res.headersSent) return res.destroy();
            if (error instanceof Refusal) {
                return sendJson(res, error.status, { error: error.code, error_description: error.message });
            }
            note('request failed', error);
            return sendJson(res, 500, { error: 'server_error', error_description: 'The sign-in service failed.' });
        }
    });
}

module.exports = { createService, GOOGLE_TOKEN_URL, MAX_BODY_BYTES };
