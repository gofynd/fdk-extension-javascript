'use strict';

const crypto = require('crypto');
const fdkHelper = require('../helpers/fdk');
const request = require('../helpers/server')(5099);
const MockAdapter = require('axios-mock-adapter');
const { FdkAxios } = require('@gofynd/fdk-client-javascript');
const { MemoryStorage } = require('../../express/storage');
const { extension } = require('../../express/extension');
const Session = require('../../express/session/session');
const { stores } = require('../utils/fake_stores');

const CLUSTER = 'http://localdev.fyndx0.de';
const AUTH = `${CLUSTER}/service/panel/authentication/v1.0`;

// company 1 (same values as spec/mocks/axios.mock.js, no refresh token)
const ONLINE_TOKEN = 'oa-f578996c66883edade7889ba4dc86a3f8dfc897a';
const OFFLINE_TOKEN = 'oa-f578996c66883edade7889ba4dc86a3f8dfc897b';

// company 2 and organization 7 get a refresh token, so those can be checked too
const C2 = {
    online: 'oa-company2-online-access',
    offline: 'oa-company2-offline-access',
    offlineRefresh: 'rt-company2-offline-refresh',
    renewed: 'oa-company2-renewed-access',
    renewedRefresh: 'rt-company2-renewed-refresh',
};
const P7 = {
    online: 'oa-org7-online-access',
    offline: 'oa-org7-offline-access',
    offlineRefresh: 'rt-org7-offline-refresh',
};

const grantOf = (config) => new URLSearchParams(config.data).get('grant_type');
const tokenBody = (extra) => ({ token_type: 'Bearer', scope: ['company/*'], current_user: null, ...extra });

// Other specs create their own mock adapter on the same axios instance when they load, which
// removes handlers registered earlier. This spec installs its own adapter for its run and puts the
// previous one back afterwards.
function installMocks() {
    const previousAdapter = FdkAxios.defaults.adapter;
    const mock = new MockAdapter(FdkAxios);

    mock.onGet(`${CLUSTER}/service/panel/partners/v1.0/extensions/details/API_KEY`).reply(200, {
        extension_name: 'Test extension',
        base_url: 'http://ab.test.com',
        scope: ['company/products'],
    });
    mock.onPost(`${AUTH}/company/1/oauth/token`).reply(200,
        tokenBody({ access_token: ONLINE_TOKEN, expires_in: 7199, current_user: { id: 'd6da4dcc8fb0b8f20df44fa9' } }));
    mock.onPost(`${AUTH}/company/1/oauth/offline-token`).reply(200,
        tokenBody({ access_token: OFFLINE_TOKEN, expires_in: 3599 }));
    mock.onPost(`${AUTH}/company/2/oauth/token`).reply((config) => [200, grantOf(config) === 'refresh_token'
        ? tokenBody({ access_token: C2.renewed, refresh_token: C2.renewedRefresh, expires_in: 7199 })
        : tokenBody({ access_token: C2.online, expires_in: 7199 })]);
    mock.onPost(`${AUTH}/company/2/oauth/offline-token`).reply(200,
        tokenBody({ access_token: C2.offline, refresh_token: C2.offlineRefresh, expires_in: 3599 }));
    mock.onPost(`${AUTH}/organization/7/oauth/token`).reply(200,
        tokenBody({ access_token: P7.online, expires_in: 7199 }));
    mock.onPost(`${AUTH}/organization/7/oauth/offline-token`).reply(200,
        tokenBody({ access_token: P7.offline, refresh_token: P7.offlineRefresh, expires_in: 3599 }));

    return () => { FdkAxios.defaults.adapter = previousAdapter; };
}

const cookieOf = (res) => res.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
const offlineSid = (id) => Session.generateSessionId(false, { cluster: CLUSTER, id });

// /fp/uninstall now requires the same x-fp-signature the platform sends in production, computed over
// the exact body it posts: {client_id, company_id, cluster} (see spec/tests/fp_install_session_gate.spec.js
// for the dedicated tests on that check). The body here must carry all three fields, matching production,
// not just company_id: the signature covers all three, so a body missing the other two won't verify.
const uninstallBody = (companyId, clientId = 'API_KEY') => ({ client_id: clientId, company_id: companyId, cluster: CLUSTER });
const signUninstall = (companyId, clientId = 'API_KEY') => crypto
    .createHmac('sha256', 'API_SECRET')
    .update(JSON.stringify(uninstallBody(companyId, clientId)))
    .digest('hex');

describe('Token encryption through the real OAuth routes', () => {
    let storage;
    let fdk;
    const key = crypto.randomBytes(32).toString('base64');
    const rows = () => Object.values(storage.__data).map((v) => JSON.parse(v));
    const rawDump = () => JSON.stringify(storage.__data);

    // wait until setupFdk finished its (not awaited) initialization
    async function ready() {
        for (let i = 0; i < 300 && !fdk.extension.isInitialized; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(fdk.extension.isInitialized).toBeTrue();
    }

    function start(settings, store) {
        extension._isInitialized = false; // the extension is a singleton shared by all specs
        storage = store || new MemoryStorage('test_fdk');
        fdk = fdkHelper({ storage, ...settings });
        request.app.restApp.use(fdk.fdkHandler);
        return ready();
    }

    // /fp/install -> /fp/auth, like a real launch from the console
    async function launch(settings, { companyId = 1, store } = {}) {
        await start(settings, store);
        const install = await request.get(`/fp/install?company_id=${companyId}`);
        const cookie = cookieOf(install);
        const state = new URL(install.headers.location).searchParams.get('state');
        const res = await request.get(`/fp/auth?code=abc&state=${state}&company_id=${companyId}`).set('Cookie', cookie);
        return { res, cookie };
    }

    // /adm/install -> /adm/auth, the partner panel launch
    async function launchPartner(settings, organizationId = 7) {
        await start(settings);
        const install = await request.get(`/adm/install?organization_id=${organizationId}`);
        const cookie = cookieOf(install);
        const state = new URL(install.headers.location).searchParams.get('state');
        const res = await request.get(`/adm/auth?code=abc&state=${state}`).set('Cookie', cookie);
        return { res, cookie };
    }

    let restoreMocks;
    beforeAll(() => {
        restoreMocks = installMocks();
    });

    afterEach(() => {
        extension._isInitialized = false;
    });

    afterAll(() => {
        restoreMocks();
        request.app.shutdown();
    });

    describe('platform (company) extensions', () => {
        it('offline mode: online and offline session rows are both encrypted', async () => {
            const { res } = await launch({ access_mode: 'offline', token_encryption_key: key });

            expect(res.status).toBe(302);
            const withTokens = rows().filter((r) => r.access_token);
            expect(withTokens.length).toBe(2); // one online row (uuid key) + one offline row (sha256 key)
            expect(withTokens.filter((r) => r.access_mode === 'offline').length).toBe(1);
            withTokens.forEach((r) => expect(r.access_token.startsWith('enc:v1:')).toBeTrue());
            expect(rawDump()).not.toContain(ONLINE_TOKEN);
            expect(rawDump()).not.toContain(OFFLINE_TOKEN);
        });

        it('offline mode: access token and refresh token are both encrypted', async () => {
            await launch({ access_mode: 'offline', token_encryption_key: key }, { companyId: 2 });

            const offline = rows().find((r) => r.access_mode === 'offline');
            expect(offline.access_token.startsWith('enc:v1:')).toBeTrue();
            expect(offline.refresh_token.startsWith('enc:v1:')).toBeTrue();
            [C2.online, C2.offline, C2.offlineRefresh].forEach((plain) => {
                expect(rawDump()).not.toContain(plain);
            });
        });

        it('offline mode: background client can still use the encrypted offline session', async () => {
            await launch({ access_mode: 'offline', token_encryption_key: key });

            const client = await fdk.getPlatformClient(1);

            expect(client).toBeDefined();
            expect(JSON.stringify(client.config.oauthClient.raw_token || client.config.oauthClient.token || {}))
                .toContain(OFFLINE_TOKEN);
        });

        it('offline mode: the background client gets the decrypted access and refresh token', async () => {
            await launch({ access_mode: 'offline', token_encryption_key: key }, { companyId: 2 });

            const client = await fdk.getPlatformClient(2);

            expect(client.config.oauthClient.token).toBe(C2.offline);
            expect(client.config.oauthClient.refreshToken).toBe(C2.offlineRefresh);
        });

        it('offline mode: renewing an expired token saves the new tokens encrypted', async () => {
            await launch({ access_mode: 'offline', token_encryption_key: key }, { companyId: 2 });
            const sid = offlineSid(2);
            const before = await storage.get(sid);
            // make the stored access token look expired, keeping it encrypted as it is
            await storage.set(sid, { ...before, access_token_validity: 1 });

            const client = await fdk.getPlatformClient(2); // renews with the stored refresh token

            expect(client.config.oauthClient.token).toBe(C2.renewed);
            const after = await storage.get(sid);
            expect(after.access_token.startsWith('enc:v1:')).toBeTrue();
            expect(after.refresh_token.startsWith('enc:v1:')).toBeTrue();
            expect(after.access_token).not.toBe(before.access_token);
            expect(rawDump()).not.toContain(C2.renewed);
            expect(rawDump()).not.toContain(C2.renewedRefresh);

            const again = await fdk.getPlatformClient(2); // reads the renewed row back
            expect(again.config.oauthClient.token).toBe(C2.renewed);
            expect(again.config.oauthClient.refreshToken).toBe(C2.renewedRefresh);
        });

        it('online mode: the session row is encrypted', async () => {
            const { res } = await launch({ access_mode: 'online', token_encryption_key: key });

            expect(res.status).toBe(302);
            const withTokens = rows().filter((r) => r.access_token);
            expect(withTokens.length).toBe(1);
            expect(withTokens[0].access_token.startsWith('enc:v1:')).toBeTrue();
            expect(rawDump()).not.toContain(ONLINE_TOKEN);
        });

        it('online mode: an API route behind the session cookie gets the decrypted token', async () => {
            const { cookie } = await launch({ access_mode: 'online', token_encryption_key: key }, { companyId: 2 });
            fdk.platformApiRoutes.get('/whoami', (req, res) => {
                res.json({ token: req.platformClient.config.oauthClient.token });
            });
            request.app.restApp.use('/api', fdk.platformApiRoutes);

            const res = await request.get('/api/whoami?company_id=2').set('Cookie', cookie);

            expect(res.status).toBe(200);
            expect(res.body.token).toBe(C2.online);
            expect(rawDump()).not.toContain(C2.online);
        });

        it('online mode: the API route answers 401 without the cookie', async () => {
            await launch({ access_mode: 'online', token_encryption_key: key }, { companyId: 2 });

            const res = await request.get('/api/whoami?company_id=2');

            expect(res.status).toBe(401);
        });

        it('auto install: the offline row is encrypted', async () => {
            await start({ access_mode: 'offline', token_encryption_key: key });

            const res = await request.post('/fp/auto_install').send({ company_id: '1', code: 'abc' });

            expect(res.status).toBe(200);
            const withTokens = rows().filter((r) => r.access_token);
            expect(withTokens.length).toBe(1);
            expect(withTokens[0].access_token.startsWith('enc:v1:')).toBeTrue();
            expect(rawDump()).not.toContain(OFFLINE_TOKEN);
            const client = await fdk.getPlatformClient(1);
            expect(client).toBeDefined();
        });

        it('uninstall deletes the encrypted offline row', async () => {
            await launch({ access_mode: 'offline', token_encryption_key: key }, { companyId: 2 });
            expect(await storage.get(offlineSid(2))).not.toBeNull();

            const res = await request.post('/fp/uninstall').set('x-fp-signature', signUninstall(2)).send(uninstallBody(2));

            expect(res.status).toBe(200);
            expect(await storage.get(offlineSid(2))).toBeNull();
            expect(rows().filter((r) => r.access_mode === 'offline').length).toBe(0);
        });

        it('upgrade: plain text rows still work after the option is enabled, and are encrypted at the next install', async () => {
            // 1. an extension running without the option stores plain text
            await launch({ access_mode: 'offline' }, { companyId: 2 });
            expect((await storage.get(offlineSid(2))).access_token).toBe(C2.offline);

            // 2. same data, the owner now sets the key and restarts
            await start({ access_mode: 'offline', token_encryption_key: key }, storage);
            const client = await fdk.getPlatformClient(2);
            expect(client.config.oauthClient.token).toBe(C2.offline); // old row is readable
            expect((await storage.get(offlineSid(2))).access_token).toBe(C2.offline); // reading changes nothing

            // 3. the next save (here: an install) writes it encrypted
            const res = await request.post('/fp/auto_install').send({ company_id: '2', code: 'abc' });
            expect(res.status).toBe(200);
            const row = await storage.get(offlineSid(2));
            expect(row.access_token.startsWith('enc:v1:')).toBeTrue();
            expect(row.refresh_token.startsWith('enc:v1:')).toBeTrue();
            expect((await fdk.getPlatformClient(2)).config.oauthClient.token).toBe(C2.offline);
        });

        it('wrong key: the launch route reports an error instead of using the stored value', async () => {
            await launch({ access_mode: 'offline', token_encryption_key: key }, { companyId: 2 });

            await start({
                access_mode: 'offline',
                token_encryption_key: crypto.randomBytes(32).toString('base64'),
            }, storage);

            await expectAsync(fdk.getPlatformClient(2)).toBeRejectedWithError(/Failed to decrypt/);
        });

        it('lost key: an unreadable offline row blocks install until it is deleted (uninstall), then the company recovers', async () => {
            await launch({ access_mode: 'offline', token_encryption_key: key }, { companyId: 2 });
            const newKey = crypto.randomBytes(32).toString('base64');
            await start({ access_mode: 'offline', token_encryption_key: newKey }, storage);

            // the install routes read the existing offline row first, which cannot be decrypted: fail closed
            const blocked = await request.post('/fp/auto_install').send({ company_id: '2', code: 'abc' });
            expect(blocked.status).toBe(500);
            expect((await storage.get(offlineSid(2))).access_token.startsWith('enc:v1:')).toBeTrue(); // not overwritten

            // uninstall deletes the row without reading it, so it is the way out
            expect((await request.post('/fp/uninstall').set('x-fp-signature', signUninstall(2)).send(uninstallBody(2))).status).toBe(200);
            expect((await request.post('/fp/auto_install').send({ company_id: '2', code: 'abc' })).status).toBe(200);
            expect((await fdk.getPlatformClient(2)).config.oauthClient.token).toBe(C2.offline);
        });

        it('without the option the tokens are stored in plain text (default, unchanged)', async () => {
            await launch({ access_mode: 'offline' });

            expect(rawDump()).toContain(OFFLINE_TOKEN);
        });

        Object.entries(stores).forEach(([name, make]) => {
            it(`works end to end with ${name} storage`, async () => {
                const store = make();
                await launch({ access_mode: 'offline', token_encryption_key: key }, { companyId: 2, store: store.storage });

                [C2.online, C2.offline, C2.offlineRefresh].forEach((plain) => {
                    expect(store.dump()).not.toContain(plain);
                });
                expect(store.dump()).toContain('enc:v1:');
                const client = await fdk.getPlatformClient(2);
                expect(client.config.oauthClient.token).toBe(C2.offline);
                expect(client.config.oauthClient.refreshToken).toBe(C2.offlineRefresh);
            });
        });
    });

    describe('partner extensions', () => {
        it('online mode: the partner session row is encrypted', async () => {
            const { res } = await launchPartner({ access_mode: 'online', token_encryption_key: key });

            expect(res.status).toBe(302);
            const withTokens = rows().filter((r) => r.access_token);
            expect(withTokens.length).toBe(1);
            expect(withTokens[0].access_token.startsWith('enc:v1:')).toBeTrue();
            expect(String(withTokens[0].organization_id)).toBe('7'); // identifiers stay readable
            expect(rawDump()).not.toContain(P7.online);
        });

        it('online mode: a partner API route behind the session cookie gets the decrypted token', async () => {
            const { cookie } = await launchPartner({ access_mode: 'online', token_encryption_key: key });
            fdk.partnerApiRoutes.get('/whoami', (req, res) => {
                res.json({ token: req.partnerClient.config.oauthClient.token });
            });
            request.app.restApp.use('/partner-api', fdk.partnerApiRoutes);

            const res = await request.get('/partner-api/whoami').set('Cookie', cookie);

            expect(res.status).toBe(200);
            expect(res.body.token).toBe(P7.online);
        });

        it('offline mode: access and refresh tokens are encrypted and the background partner client works', async () => {
            await launchPartner({ access_mode: 'offline', token_encryption_key: key });

            const offline = rows().find((r) => r.access_mode === 'offline');
            expect(offline.access_token.startsWith('enc:v1:')).toBeTrue();
            expect(offline.refresh_token.startsWith('enc:v1:')).toBeTrue();
            [P7.online, P7.offline, P7.offlineRefresh].forEach((plain) => {
                expect(rawDump()).not.toContain(plain);
            });

            const client = await fdk.getPartnerClient(7);
            expect(client.config.oauthClient.token).toBe(P7.offline);
            expect(client.config.oauthClient.refreshToken).toBe(P7.offlineRefresh);
        });

        it('without the option the partner tokens are stored in plain text (default, unchanged)', async () => {
            await launchPartner({ access_mode: 'offline' });

            expect(rawDump()).toContain(P7.offline);
            expect(rawDump()).toContain(P7.offlineRefresh);
        });
    });
});
