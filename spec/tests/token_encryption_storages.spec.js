'use strict';

const crypto = require('crypto');
const { extension } = require('../../express/extension');
const Session = require('../../express/session/session');
const SessionStorage = require('../../express/session/session_storage');
const { TokenCrypto } = require('../../express/session/token_crypto');
const { stores } = require('../utils/fake_stores');

const newKey = () => crypto.randomBytes(32).toString('base64');

// 'ACCESS-' and 'REFRESH-' never appear in an encrypted row, so they show plain text in a dump
function session(id, mode = 'offline') {
    const s = new Session(id);
    s.company_id = 1;
    s.access_mode = mode;
    s.access_token = `ACCESS-${id}`;
    s.refresh_token = mode === 'offline' ? `REFRESH-${id}` : null;
    s.extension_id = 'EXT';
    if (mode === 'online') s.expires = new Date(Date.now() + 60000);
    return s;
}

const expectNoPlainText = (dump) => {
    expect(dump).not.toContain('ACCESS-');
    expect(dump).not.toContain('REFRESH-');
};

describe('Token encryption with every storage class', () => {
    let saved;

    beforeEach(() => {
        saved = { storage: extension.storage, tokenCrypto: extension.tokenCrypto };
        extension.tokenCrypto = new TokenCrypto(newKey());
    });

    afterEach(() => {
        extension.storage = saved.storage;
        extension.tokenCrypto = saved.tokenCrypto;
        extension._isInitialized = false;
    });

    Object.entries(stores).forEach(([name, make]) => {
        describe(name, () => {
            let store;

            beforeEach(() => {
                store = make();
                extension.storage = store.storage;
            });

            it('saves an offline session encrypted and reads it back', async () => {
                await SessionStorage.saveSession(session('off-1'));

                expectNoPlainText(store.dump());
                expect(store.dump()).toContain('enc:v1:default:');
                const read = await SessionStorage.getSession('off-1');
                expect(read.access_token).toBe('ACCESS-off-1');
                expect(read.refresh_token).toBe('REFRESH-off-1');
                expect(read.company_id).toBe(1);
                expect(read.extension_id).toBe('EXT');
            });

            it('saves an online session with an expiry encrypted and keeps the expiry', async () => {
                await SessionStorage.saveSession(session('on-1', 'online'));

                expectNoPlainText(store.dump());
                const read = await SessionStorage.getSession('on-1');
                expect(read.access_token).toBe('ACCESS-on-1');
                expect(read.refresh_token).toBeNull();
                const ttl = store.ttl('on-1');
                if (ttl !== undefined) {
                    expect(ttl).toBeGreaterThan(0);
                    expect(ttl).toBeLessThanOrEqual(60);
                }
            });

            it('writes a different ciphertext on every save and still reads it', async () => {
                await SessionStorage.saveSession(session('off-2'));
                const first = store.dump();
                await SessionStorage.saveSession(session('off-2'));

                expect(store.dump()).not.toBe(first);
                expect((await SessionStorage.getSession('off-2')).access_token).toBe('ACCESS-off-2');
            });

            it('reads a row saved in plain text before the option was enabled, and encrypts it at the next save', async () => {
                await store.storage.set('old-1', session('old-1').toJSON());
                expect(store.dump()).toContain('ACCESS-old-1');

                const read = await SessionStorage.getSession('old-1');
                expect(read.access_token).toBe('ACCESS-old-1');
                expect(read.refresh_token).toBe('REFRESH-old-1');
                expect(store.dump()).toContain('ACCESS-old-1'); // reading does not rewrite

                await SessionStorage.saveSession(read);
                expectNoPlainText(store.dump());
                expect((await SessionStorage.getSession('old-1')).refresh_token).toBe('REFRESH-old-1');
            });

            it('removes the row on delete (uninstall)', async () => {
                await SessionStorage.saveSession(session('del-1'));
                await SessionStorage.deleteSession('del-1');

                expect(await SessionStorage.getSession('del-1')).toBeNull();
                expect(store.dump()).not.toContain('enc:v1:');
            });

            it('without the option keeps today\'s behaviour: plain text in, plain text out', async () => {
                extension.tokenCrypto = null;
                await SessionStorage.saveSession(session('plain-1'));

                expect(store.dump()).toContain('ACCESS-plain-1');
                expect((await SessionStorage.getSession('plain-1')).access_token).toBe('ACCESS-plain-1');
            });

            it('refuses to read an encrypted row when the option is off', async () => {
                await SessionStorage.saveSession(session('lock-1'));
                extension.tokenCrypto = null;

                await expectAsync(SessionStorage.getSession('lock-1')).toBeRejectedWithError(/token_encryption_key/);
            });

            it('refuses to read an encrypted row with another key', async () => {
                await SessionStorage.saveSession(session('key-1'));
                extension.tokenCrypto = new TokenCrypto(newKey());

                await expectAsync(SessionStorage.getSession('key-1')).toBeRejectedWithError(/Failed to decrypt/);
            });

            it('returns null for a session that does not exist', async () => {
                expect(await SessionStorage.getSession('missing')).toBeNull();
            });

            it('does not depend on the prefix, table or collection the row sits in', async () => {
                const other = make('another-prefix');
                await SessionStorage.saveSession(session('move-1'));
                // copy the stored (encrypted) row into a store with another prefix, like moving data
                await other.storage.set('move-1', await store.storage.get('move-1'));

                extension.storage = other.storage;
                expect((await SessionStorage.getSession('move-1')).access_token).toBe('ACCESS-move-1');
            });

            it('does not decrypt a row copied under another session id', async () => {
                await SessionStorage.saveSession(session('src-1'));
                await store.storage.set('dst-1', await store.storage.get('src-1'));

                await expectAsync(SessionStorage.getSession('dst-1')).toBeRejectedWithError(/Failed to decrypt/);
            });
        });
    });

    describe('multilevel (Redis cache + Mongo)', () => {
        it('keeps only encrypted values in Redis and in Mongo', async () => {
            const store = stores.multilevel();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('ml-1'));

            expectNoPlainText(JSON.stringify([...store.redis.data]));
            expectNoPlainText(store.mongoDump());
            expect([...store.redis.data.values()].join()).toContain('enc:v1:');
            expect(store.mongoDump()).toContain('enc:v1:');
        });

        it('reads from Mongo when Redis was flushed, and refills Redis with the encrypted value', async () => {
            const store = stores.multilevel();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('ml-2'));
            store.redis.data.clear();

            expect((await SessionStorage.getSession('ml-2')).refresh_token).toBe('REFRESH-ml-2');
            expectNoPlainText(JSON.stringify([...store.redis.data]));
            expect([...store.redis.data.values()].join()).toContain('enc:v1:');
        });

        it('reads from Redis when Mongo has no row', async () => {
            const store = stores.multilevel();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('ml-3'));
            Object.values(store.mongoose.collections).forEach((docs) => docs.clear());

            expect((await SessionStorage.getSession('ml-3')).access_token).toBe('ACCESS-ml-3');
        });

        it('stores the row in the default collection fdk_ext_acc_tokens', async () => {
            const store = stores.multilevel();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('ml-4'));

            expect(Object.keys(store.mongoose.collections)).toEqual(['fdk_ext_acc_tokens']);
        });

        it('works with a custom collection name, and the default collection is not used', async () => {
            const store = stores.multilevel('t', { collectionName: 'my_own_tokens' });
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('ml-5'));

            expect(Object.keys(store.mongoose.collections)).toEqual(['my_own_tokens']);
            expectNoPlainText(store.mongoDump());
            expect((await SessionStorage.getSession('ml-5')).access_token).toBe('ACCESS-ml-5');
        });

        it('works when a mongoose connection object is passed instead of mongoose', async () => {
            const store = stores.multilevel('t', {}, { asConnection: true });
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('ml-6'));

            expectNoPlainText(store.dump());
            expect((await SessionStorage.getSession('ml-6')).refresh_token).toBe('REFRESH-ml-6');
        });

        it('sets the Mongo expiry for an online session', async () => {
            const store = stores.multilevel();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('ml-7', 'online'));

            const doc = store.mongoose.collections.fdk_ext_acc_tokens.get('t:ml-7');
            expect(doc.expireAt instanceof Date).toBeTrue();
            expect(doc.expireAt.getTime()).toBeGreaterThan(Date.now());
        });
    });

    describe('mongo only (custom storage, no Redis)', () => {
        it('keeps only encrypted tokens in the owner\'s own collection', async () => {
            const store = stores.mongoOnly();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('mo-1'));

            expect(Object.keys(store.mongoose.collections)).toEqual(['ext_sessions']);
            expectNoPlainText(store.mongoDump());
            expect(store.mongoDump()).toContain('enc:v1:default:');
            const read = await SessionStorage.getSession('mo-1');
            expect(read.access_token).toBe('ACCESS-mo-1');
            expect(read.refresh_token).toBe('REFRESH-mo-1');
        });

        it('keeps the expiry of an online session, and clears it when the same id is saved without one', async () => {
            const store = stores.mongoOnly();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('mo-2', 'online'));
            const doc = () => store.mongoose.collections.ext_sessions.get('t:mo-2');
            expect(doc().expireAt instanceof Date).toBeTrue();

            await SessionStorage.saveSession(session('mo-2')); // offline: no expiry
            expect(doc().expireAt).toBeNull();
        });
    });

    describe('sqlite', () => {
        it('keeps the ttl of an online session and no ttl for an offline one', async () => {
            const store = stores.sqlite();
            extension.storage = store.storage;
            await SessionStorage.saveSession(session('sq-1', 'online'));
            await SessionStorage.saveSession(session('sq-2'));

            expect(store.ttl('sq-1')).toBeGreaterThan(0);
            expect(store.dump()).toContain('"ttl":null');
        });
    });
});
