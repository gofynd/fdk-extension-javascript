'use strict';

// Covers the #security-warroom #240 fix: a session created by /fp/install or /adm/install
// alone (OAuth started, never finished) must not be accepted as a logged-in session. Also
// covers the /fp/uninstall signature check added alongside it (that route has no session/cookie
// at all, so the x-fp-signature header the platform already sends is the only thing to verify) and
// the install-session TTL going from 15 minutes to 5.
//
// Self-contained: installs its own axios mocks (does not rely on another spec file's mocks or on
// spec-file load order), following the same pattern as token_encryption_flow.spec.js.

const crypto = require('crypto');
const fdkHelper = require('../helpers/fdk');
const request = require('../helpers/server')(5100);
const MockAdapter = require('axios-mock-adapter');
const { FdkAxios } = require('@gofynd/fdk-client-javascript');
const { extension } = require('../../express/extension');
const SessionStorage = require('../../express/session/session_storage');

const CLUSTER = 'http://localdev.fyndx0.de';
const AUTH = `${CLUSTER}/service/panel/authentication/v1.0`;

const cookieOf = (res) => res.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');

function installMocks() {
    const previousAdapter = FdkAxios.defaults.adapter;
    const mock = new MockAdapter(FdkAxios);

    mock.onGet(`${CLUSTER}/service/panel/partners/v1.0/extensions/details/API_KEY`).reply(200, {
        extension_name: 'Test extension',
        base_url: 'http://ab.test.com',
        scope: ['company/products'],
    });
    mock.onPost(`${AUTH}/company/1/oauth/token`).reply(200, {
        access_token: 'oa-test-company1-online',
        token_type: 'Bearer',
        expires_in: 7199,
        scope: ['company/*'],
        current_user: { id: 'd6da4dcc8fb0b8f20df44fa9' },
    });
    mock.onPost(`${AUTH}/organization/7/oauth/token`).reply(200, {
        access_token: 'oa-test-org7-online',
        token_type: 'Bearer',
        expires_in: 7199,
        scope: ['company/*'],
        current_user: null,
    });

    return () => { FdkAxios.defaults.adapter = previousAdapter; };
}

describe('session gate (#240): a session that never finished login must not be accepted', () => {
    let fdk;
    let restoreMocks;

    async function ready() {
        for (let i = 0; i < 300 && !fdk.extension.isInitialized; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(fdk.extension.isInitialized).toBeTrue();
    }

    function start(settings) {
        extension._isInitialized = false; // the extension is a singleton shared by all spec files
        fdk = fdkHelper({ access_mode: 'online', ...settings });
        request.app.restApp.use(fdk.fdkHandler);
        // Diagnostic-style routes, same shape as a real extension's own API routes: they sit
        // behind the gate under test and do nothing except report that they were reached.
        fdk.platformApiRoutes.get('/whoami', (req, res) => res.json({ ok: true, company_id: req.fdkSession.company_id }));
        fdk.partnerApiRoutes.get('/whoami', (req, res) => res.json({ ok: true, organization_id: req.fdkSession.organization_id }));
        request.app.restApp.use('/api', fdk.platformApiRoutes);
        request.app.restApp.use('/partner-api', fdk.partnerApiRoutes);
        return ready();
    }

    // /fp/install only: the first half of a login, never finished.
    async function installOnly(companyId = 1) {
        const install = await request.get(`/fp/install?company_id=${companyId}`);
        return cookieOf(install);
    }

    // /fp/install -> /fp/auth: a real, complete login.
    async function installAndAuth(companyId = 1) {
        const install = await request.get(`/fp/install?company_id=${companyId}`);
        const cookie = cookieOf(install);
        const state = new URL(install.headers.location).searchParams.get('state');
        const res = await request.get(`/fp/auth?code=abc&state=${state}&company_id=${companyId}`).set('Cookie', cookie);
        return { res, cookie };
    }

    async function installOnlyPartner(organizationId = 7) {
        const install = await request.get(`/adm/install?organization_id=${organizationId}`);
        return cookieOf(install);
    }

    async function installAndAuthPartner(organizationId = 7) {
        const install = await request.get(`/adm/install?organization_id=${organizationId}`);
        const cookie = cookieOf(install);
        const state = new URL(install.headers.location).searchParams.get('state');
        const res = await request.get(`/adm/auth?code=abc&state=${state}`).set('Cookie', cookie);
        return { res, cookie };
    }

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

    describe('company session (/fp/install -> /fp/auth)', () => {
        it('rejects a session that only called /fp/install (no access_token yet)', async () => {
            await start();
            const cookie = await installOnly(1);

            const res = await request.get('/api/whoami?company_id=1').set('Cookie', cookie);

            expect(res.status).toBe(401);
        });

        it('accepts a session after /fp/auth actually completes (regression: real logins still work)', async () => {
            await start();
            const { cookie } = await installAndAuth(1);

            const res = await request.get('/api/whoami?company_id=1').set('Cookie', cookie);

            expect(res.status).toBe(200);
            expect(res.body.company_id).toBe(1);
        });

        it('rejects a request with no cookie at all', async () => {
            await start();

            const res = await request.get('/api/whoami?company_id=1');

            expect(res.status).toBe(401);
        });

        it('/fp/auth itself is unaffected and can still complete a pre-auth session', async () => {
            await start();
            const { res } = await installAndAuth(1);

            expect(res.status).toBe(302); // redirects to the extension's own auth callback on success
        });
    });

    describe('partner/admin session (/adm/install -> /adm/auth)', () => {
        it('rejects a session that only called /adm/install (no access_token yet)', async () => {
            await start();
            const cookie = await installOnlyPartner(7);

            const res = await request.get('/partner-api/whoami').set('Cookie', cookie);

            expect(res.status).toBe(401);
        });

        it('accepts a partner session after /adm/auth completes (regression check)', async () => {
            await start();
            const { cookie } = await installAndAuthPartner(7);

            const res = await request.get('/partner-api/whoami').set('Cookie', cookie);

            expect(res.status).toBe(200);
        });
    });

    describe('install sessions now expire in 5 minutes, not 15', () => {
        it('/fp/install saves a session expiring ~5 minutes out', async () => {
            await start();
            const saveSpy = spyOn(SessionStorage, 'saveSession').and.callThrough();

            const before = Date.now();
            await request.get('/fp/install?company_id=1');
            const saved = saveSpy.calls.mostRecent().args[0];

            const ttl = new Date(saved.expires).getTime() - before;
            // Window: well below the old 15-minute TTL, with a little slack above 5 minutes for the
            // few ms between this test capturing `before` and the route computing its own Date.now().
            expect(ttl).toBeGreaterThan(290000);
            expect(ttl).toBeLessThan(301000);
        });

        it('/adm/install saves a session expiring ~5 minutes out', async () => {
            await start();
            const saveSpy = spyOn(SessionStorage, 'saveSession').and.callThrough();

            const before = Date.now();
            await request.get('/adm/install?organization_id=7');
            const saved = saveSpy.calls.mostRecent().args[0];

            const ttl = new Date(saved.expires).getTime() - before;
            expect(ttl).toBeGreaterThan(290000);
            expect(ttl).toBeLessThan(301000);
        });
    });

    describe('/fp/uninstall must be signed (the platform already signs it; we now verify it)', () => {
        const SECRET = 'API_SECRET'; // same default as helpers/fdk.js
        const payload = { client_id: 'API_KEY', company_id: 1, cluster: CLUSTER };

        function sign(body) {
            return crypto.createHmac('sha256', SECRET).update(JSON.stringify(body)).digest('hex');
        }

        it('rejects a call with no signature header at all', async () => {
            await start();

            const res = await request.post('/fp/uninstall').send(payload);

            expect(res.status).toBe(401);
        });

        it('rejects a call with a wrong signature', async () => {
            await start();

            const res = await request.post('/fp/uninstall').set('x-fp-signature', 'not-the-real-signature').send(payload);

            expect(res.status).toBe(401);
        });

        it('rejects a signature that was computed for a different company_id (tamper check)', async () => {
            await start();
            const signatureForCompany1 = sign(payload);
            const tamperedPayload = { ...payload, company_id: 2 };

            const res = await request.post('/fp/uninstall').set('x-fp-signature', signatureForCompany1).send(tamperedPayload);

            expect(res.status).toBe(401);
        });

        it('accepts a call with the correct signature (regression: the real platform call still works)', async () => {
            const uninstallSpy = jasmine.createSpy('uninstall');
            await start({ callbacks: { auth: () => {}, uninstall: uninstallSpy } });

            const res = await request.post('/fp/uninstall').set('x-fp-signature', sign(payload)).send(payload);

            expect(res.status).toBe(200);
            expect(uninstallSpy).toHaveBeenCalled();
        });

        it('a rejected call never reaches the uninstall callback', async () => {
            const uninstallSpy = jasmine.createSpy('uninstall');
            await start({ callbacks: { auth: () => {}, uninstall: uninstallSpy } });

            await request.post('/fp/uninstall').send(payload); // no signature

            expect(uninstallSpy).not.toHaveBeenCalled();
        });

        it('does not crash on a body missing client_id/cluster, and rejects it', async () => {
            await start();

            const res = await request.post('/fp/uninstall').set('x-fp-signature', 'anything').send({ company_id: 1 });

            expect(res.status).toBe(401);
        });

        it('does not crash with a completely empty body and no signature header', async () => {
            await start();

            const res = await request.post('/fp/uninstall').send({});

            expect(res.status).toBe(401);
        });
    });
});
