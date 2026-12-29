'use strict';

/**
 * The Google client id and secret.
 *
 * On AWS they come from Secrets Manager, through the role of the service.
 * Amplify writes console variables into build files, so the secret does not
 * go there. On a developer's computer they come from the environment.
 */

const DEFAULT_SECRET_ID = 'digital-habits-mail/google';
const KEEP_MS = 15 * 60 * 1000;

function pick(source) {
    const clientId = String(source.GOOGLE_CLIENT_ID || '').trim();
    const clientSecret = String(source.GOOGLE_CLIENT_SECRET || '').trim();
    return clientId && clientSecret ? { clientId, clientSecret } : null;
}

async function readFromSecretsManager() {
    const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
    const SecretId = process.env.GOOGLE_SECRET_NAME || DEFAULT_SECRET_ID;
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
    const client = new SecretsManagerClient(region ? { region } : {});
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId }));
    // JSON.parse can put the text that it read in its error. That text is the secret.
    let parsed;
    try {
        parsed = JSON.parse(SecretString || '');
    } catch {
        throw new Error('the secret is not JSON');
    }
    return parsed;
}

/**
 * Returns a function that gives the credentials.
 *
 * They are read again after 15 minutes, so a new secret needs no deploy. If
 * that read fails, the service continues with the values it has.
 */
function createCredentials({ env = process.env, read = readFromSecretsManager, now = Date.now } = {}) {
    const fromEnv = pick(env);
    let held = null;
    let until = 0;
    let loading = null;

    return async function credentials() {
        if (fromEnv) return fromEnv;
        if (held && now() < until) return held;
        loading ??= (async () => {
            try {
                const found = pick(await read());
                if (!found) throw new Error('GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET is missing');
                held = found;
                until = now() + KEEP_MS;
            } catch (error) {
                if (!held) throw error;
                until = now() + 60 * 1000;
            } finally {
                loading = null;
            }
            return held;
        })();
        return loading;
    };
}

module.exports = { createCredentials, DEFAULT_SECRET_ID };
