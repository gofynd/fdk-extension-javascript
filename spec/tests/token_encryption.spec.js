'use strict';

const crypto = require('crypto');
const { extension } = require('../../express/extension');
const Session = require('../../express/session/session');
const SessionStorage = require('../../express/session/session_storage');
const { TokenCrypto } = require('../../express/session/token_crypto');
const { MemoryStorage } = require('../../express/storage');

const newKey = () => crypto.randomBytes(32).toString('base64');

function offlineSession(id = 'sid-offline') {
    const s = new Session(id);
    s.company_id = 1;
    s.access_mode = 'offline';
    s.access_token = 'ACCESS-TOKEN-PLAIN';
    s.refresh_token = 'REFRESH-TOKEN-PLAIN';
    s.extension_id = 'EXT';
    return s;
}

describe('Token encryption in session storage', () => {
    let storage;
    let saved;

    beforeEach(() => {
        saved = { storage: extension.storage, tokenCrypto: extension.tokenCrypto };
        storage = new MemoryStorage('test_enc');
        extension.storage = storage;
        extension.tokenCrypto = new TokenCrypto(newKey());
    });

    afterEach(() => {
        extension.storage = saved.storage;
        extension.tokenCrypto = saved.tokenCrypto;
        extension._isInitialized = false;
    });

    it('stores offline tokens encrypted and reads them back as plain text', async () => {
        await SessionStorage.saveSession(offlineSession());

        const raw = await storage.get('sid-offline');
        expect(raw.access_token.startsWith('enc:v1:default:')).toBeTrue();
        expect(raw.refresh_token.startsWith('enc:v1:default:')).toBeTrue();
        expect(JSON.stringify(raw)).not.toContain('PLAIN');

        const session = await SessionStorage.getSession('sid-offline');
        expect(session.access_token).toBe('ACCESS-TOKEN-PLAIN');
        expect(session.refresh_token).toBe('REFRESH-TOKEN-PLAIN');
        expect(session.company_id).toBe(1);
    });

    it('handles online sessions (access token only, with expiry)', async () => {
        const s = new Session('sid-online');
        s.access_mode = 'online';
        s.access_token = 'ONLINE-ACCESS-PLAIN';
        s.expires = new Date(Date.now() + 60000);
        await SessionStorage.saveSession(s);

        const raw = await storage.get('sid-online');
        expect(raw.access_token.startsWith('enc:v1:')).toBeTrue();
        expect(raw.refresh_token).toBeNull();

        const session = await SessionStorage.getSession('sid-online');
        expect(session.access_token).toBe('ONLINE-ACCESS-PLAIN');
        expect(session.refresh_token).toBeNull();
    });

    it('does not change the session object that is saved', async () => {
        const s = offlineSession();
        await SessionStorage.saveSession(s);
        expect(s.access_token).toBe('ACCESS-TOKEN-PLAIN');
    });

    it('still reads rows saved in plain text before encryption was enabled', async () => {
        await storage.set('sid-old', offlineSession('sid-old').toJSON());

        const session = await SessionStorage.getSession('sid-old');
        expect(session.access_token).toBe('ACCESS-TOKEN-PLAIN');
        expect(session.refresh_token).toBe('REFRESH-TOKEN-PLAIN');
    });

    it('encrypts an old plain text row the next time it is saved', async () => {
        await storage.set('sid-old', offlineSession('sid-old').toJSON());

        const session = await SessionStorage.getSession('sid-old');
        await SessionStorage.saveSession(session);

        const raw = await storage.get('sid-old');
        expect(raw.access_token.startsWith('enc:v1:')).toBeTrue();
        expect(raw.refresh_token.startsWith('enc:v1:')).toBeTrue();
    });

    it('keeps plain text behaviour when no keys are configured', async () => {
        extension.tokenCrypto = null;
        await SessionStorage.saveSession(offlineSession());

        const raw = await storage.get('sid-offline');
        expect(raw.access_token).toBe('ACCESS-TOKEN-PLAIN');
        const session = await SessionStorage.getSession('sid-offline');
        expect(session.access_token).toBe('ACCESS-TOKEN-PLAIN');
    });

    it('fails clearly when rows are encrypted but no keys are configured', async () => {
        await SessionStorage.saveSession(offlineSession());
        extension.tokenCrypto = null;

        await expectAsync(SessionStorage.getSession('sid-offline'))
            .toBeRejectedWithError(/token_encryption_key/);
    });

    it('fails when the key is wrong', async () => {
        await SessionStorage.saveSession(offlineSession());
        extension.tokenCrypto = new TokenCrypto(newKey());

        await expectAsync(SessionStorage.getSession('sid-offline'))
            .toBeRejectedWithError(/Failed to decrypt/);
    });

    it('fails when the stored key id is unknown', async () => {
        await SessionStorage.saveSession(offlineSession());
        const raw = await storage.get('sid-offline');
        raw.access_token = raw.access_token.replace(':default:', ':other:');
        await storage.set('sid-offline', raw);

        await expectAsync(SessionStorage.getSession('sid-offline'))
            .toBeRejectedWithError(/unknown key id/);
    });

    it('does not decrypt a token copied into another session row', async () => {
        await SessionStorage.saveSession(offlineSession('sid-a'));
        await storage.set('sid-b', await storage.get('sid-a'));

        await expectAsync(SessionStorage.getSession('sid-b'))
            .toBeRejectedWithError(/Failed to decrypt/);
    });

    it('prints a warning when the option is left out, whatever the log level', async () => {
        const warn = spyOn(process, 'emitWarning');
        // fails on the missing api_key, after the warning was raised
        await expectAsync(extension.initialize({ storage })).toBeRejected();

        expect(warn).toHaveBeenCalledWith(jasmine.stringMatching(/token_encryption_key.*plain text/), 'FdkSecurityWarning');
    });

    it('does not warn when the key is set', async () => {
        const warn = spyOn(process, 'emitWarning');
        await expectAsync(extension.initialize({ storage, token_encryption_key: newKey() })).toBeRejected();

        expect(warn).not.toHaveBeenCalled();
    });

    it('rejects an invalid key at initialization', async () => {
        // undefined / '' is what a missing env var gives: must fail, not fall back to plain text
        const good = newKey();
        for (const bad of [undefined, '', 'too-short', crypto.randomBytes(16).toString('base64'), 12345, `"${good}"`, `${good}!`]) {
            await expectAsync(extension.initialize({ storage, token_encryption_key: bad }))
                .toBeRejectedWithError(/token_encryption_key/);
        }
    });
});
