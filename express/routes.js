'use strict';
const crypto = require('crypto');
const express = require('express');
const { v4: uuidv4 } = require("uuid");
const Session = require("./session/session");
const SessionStorage = require("./session/session_storage");
const { FdkSessionNotFoundError, FdkInvalidOAuthError } = require("./error_code");
const { SESSION_COOKIE_NAME, ADMIN_SESSION_COOKIE_NAME } = require('./constants');
const { sessionMiddleware, partnerSessionMiddleware } = require('./middleware/session_middleware');
const logger = require('./logger');
const urljoin = require('url-join');
const FdkRoutes = express.Router();

// /fp/uninstall carries no session/cookie at all, so the only thing that can prove a call really
// came from the platform is this signature: x-fp-signature = HMAC-SHA256 of
// JSON.stringify({client_id, company_id, cluster}), keyed with the extension's own api_secret.
// The platform already sends it; this only verifies it.
function verifyUninstallSignature(req, secret) {
    const providedSignature = req.headers['x-fp-signature'];
    if (!providedSignature) {
        return false;
    }
    const { client_id, company_id, cluster } = req.body || {};
    const payload = JSON.stringify({ client_id, company_id, cluster });
    const expectedSignature = crypto.createHmac('sha256', secret).update(payload).digest('hex');

    const provided = Buffer.from(providedSignature, 'utf8');
    const expected = Buffer.from(expectedSignature, 'utf8');
    if (provided.length !== expected.length) {
        return false; // timingSafeEqual throws on a length mismatch instead of just returning false
    }
    return crypto.timingSafeEqual(provided, expected);
}

function setupRoutes(ext) {

    let storage = ext.storage;
    let callbacks = ext.callbacks;

    FdkRoutes.get("/fp/install", sessionMiddleware(false), async (req, res, next) => {
        // ?company_id=1&client_id=123313112122
        try {
            let companyId = parseInt(req.query.company_id);
            let platformConfig = await ext.getPlatformConfig(companyId);
            let session;
            let redirectPath = req.query.redirect_path;
            let isAuthenticated = false;

            if (req.fdkSession?.isSessionValid()) {
                isAuthenticated = true;
            }
            else {
            session = new Session(Session.generateSessionId(true));

            let sessionExpires = new Date(Date.now() + 300000); // 5 min

            if (session.isNew) {
                session.company_id = companyId;
                    session.scope = ext.scopes;
                session.expires = sessionExpires;
                session.access_mode = 'online'; // Always generate online mode token for extension launch
                session.extension_id = ext.api_key;
                session.redirect_path = redirectPath;
            } else {
                if (session.expires) {
                    session.expires = new Date(session.expires);
                }
            }
            req.fdkSession = session;
            }


            req.extension = ext;

            const compCookieName = `${SESSION_COOKIE_NAME}_${companyId}`
            res.header['x-company-id'] = companyId;
            res.cookie(compCookieName, session.id, {
                secure: true,
                httpOnly: true,
                expires: session.expires,
                signed: true,
                sameSite: "None",
                partitioned: true
            });

            let redirectUrl;

            session.state = uuidv4();

            // pass application id if received
            let authCallback = ext.getAuthCallback();
            if (req.query.application_id) {
                authCallback += "?application_id=" + req.query.application_id;
            }

            // start authorization flow 
            redirectUrl = platformConfig.oauthClient.startAuthorization({
                scope: null,
                redirectUri: authCallback,
                state: session.state,
                access_mode: !isAuthenticated? 'online': 'offline' // Always generate online mode token for extension launch
            });
            await SessionStorage.saveSession(session);
            logger.debug(`Redirecting after install callback to url: ${redirectUrl}`);
            res.redirect(redirectUrl);
        } catch (error) {
            next(error);
        }
    });

    FdkRoutes.get("/fp/auth", sessionMiddleware(false), async (req, res, next) => {
        // ?code=ddjfhdsjfsfh&client_id=jsfnsajfhkasf&company_id=1&state=jashoh
        try {
            if (!req.fdkSession) {
                throw new FdkSessionNotFoundError("Can not complete oauth process as session not found");
            }

            if (req.fdkSession.state !== req.query.state) {
                const companyId = req.headers['x-company-id'] || req.query['company_id'];
                const compCookieName = `${SESSION_COOKIE_NAME}_${companyId}`;
                res.clearCookie(compCookieName, { path: "/", httpOnly: true, secure: true, sameSite: "None" });
                throw new FdkInvalidOAuthError("Invalid oauth call");
            }
            const companyId = req.fdkSession.company_id

            const platformConfig = await ext.getPlatformConfig(req.fdkSession.company_id);

            let sessionExpires;

            if (!req.fdkSession.isSessionValid()) {

            await platformConfig.oauthClient.verifyCallback(req.query);

            let token = platformConfig.oauthClient.raw_token;
                sessionExpires = new Date(Date.now() + token.expires_in * 1000);

            req.fdkSession.expires = sessionExpires;
            token.access_token_validity = sessionExpires.getTime();
            req.fdkSession.updateToken(token);
            await SessionStorage.saveSession(req.fdkSession);
            }


            // Generate separate access token for offline mode
            if (!ext.isOnlineAccessMode()) {

                let sid = Session.generateSessionId(false, {
                    cluster: ext.cluster,
                    id: companyId
                });
                let session = await SessionStorage.getSession(sid);
                if (!session) {
                    session = new Session(sid);
                } else if (session.extension_id !== ext.api_key) {
                    session = new Session(sid);
                }

                let offlineTokenRes = await platformConfig.oauthClient.getOfflineAccessToken(null, req.query.code);

                session.company_id = companyId;
                session.state = req.fdkSession.state;
                session.extension_id = ext.api_key;
                offlineTokenRes.access_token_validity = platformConfig.oauthClient.token_expires_at;
                offlineTokenRes.access_mode = 'offline';
                session.updateToken(offlineTokenRes);

                await SessionStorage.saveSession(session);

            }

            const compCookieName = `${SESSION_COOKIE_NAME}_${companyId}`
            res.cookie(compCookieName, req.fdkSession.id, {
                secure: true,
                httpOnly: true,
                expires: sessionExpires,
                signed: true,
                sameSite: "None",
                partitioned: true
            });
            res.header['x-company-id'] = companyId;
            req.extension = ext;
            if (ext.webhookRegistry.isInitialized && ext.webhookRegistry.isSubscribeOnInstall) {
                const client = await ext.getPlatformClient(companyId, req.fdkSession);
                await ext.webhookRegistry.syncEvents(client, null, true).catch((err) => {
                    logger.error(err);
                });
            }
            let redirectUrl = await ext.callbacks.auth(req);
            if(req.fdkSession.redirect_path){
                redirectUrl = req.fdkSession.redirect_path;
            }
            logger.debug(`Redirecting after auth callback to url: ${redirectUrl}`);
            res.redirect(redirectUrl);
        } catch (error) {
            logger.error(error);
            next(error);
        }
    });


    FdkRoutes.post("/fp/auto_install", sessionMiddleware(false), async (req, res, next) => {
        try {

            let { company_id, code } = req.body;
            company_id = parseInt(company_id);

            logger.debug(`Extension auto install started for company: ${company_id} on company creation.`);

            let platformConfig = await ext.getPlatformConfig(company_id);
            let sid = Session.generateSessionId(false, {
                cluster: ext.cluster,
                id: company_id
            });
            
            let session = await SessionStorage.getSession(sid);
            if (!session) {
                session = new Session(sid);
            } else if (session.extension_id !== ext.api_key) {
                session = new Session(sid);
            }

            let offlineTokenRes = await platformConfig.oauthClient.getOfflineAccessToken(null, code);

            session.company_id = company_id;
            session.scope = ext.scopes;
            session.state = uuidv4();
            session.extension_id = ext.api_key;
            offlineTokenRes.access_token_validity = platformConfig.oauthClient.token_expires_at;
            offlineTokenRes.access_mode = 'offline';
            session.updateToken(offlineTokenRes);

            if (!ext.isOnlineAccessMode()) {
                await SessionStorage.saveSession(session);  
            }
            
            if (ext.webhookRegistry.isInitialized && ext.webhookRegistry.isSubscribeOnInstall) {
                const client = await ext.getPlatformClient(company_id, session);
                await ext.webhookRegistry.syncEvents(client, null, true).catch((err) => {
                    logger.error(err);
                });
            }
            logger.debug(`Extension installed for company: ${company_id} on company creation.`);
            if (ext.callbacks.auto_install) {
                await ext.callbacks.auto_install(req);
            }            
            res.json({ message: "success" });
        } catch (error) {
            logger.error(error);
            next(error);
        }
    });

    FdkRoutes.post("/fp/uninstall", async (req, res, next) => {
        try {
            if (!verifyUninstallSignature(req, ext.api_secret)) {
                return res.status(401).json({ "message": "Invalid signature" });
            }
            let { company_id } = req.body;
            let sid;
            if (!ext.isOnlineAccessMode()) {
                sid = Session.generateSessionId(false, {
                    cluster: ext.cluster,
                    id: company_id
                });
                await SessionStorage.deleteSession(sid);
            }
            req.extension = ext;
            await ext.callbacks.uninstall(req);
            res.json({ success: true });
        } catch (error) {
            logger.error(error);
            next(error);
        }
    });

    FdkRoutes.get("/adm/install", async (req, res, next) => {
        try {
            let organizationId = req.query.organization_id;
            let partnerConfig = ext.getPartnerConfig(organizationId);
            let session;

            session = new Session(Session.generateSessionId(true));
            let sessionExpires = new Date(Date.now() + 300000); // 5 min

            if (session.isNew) {
                session.organization_id = organizationId;
                session.expires = sessionExpires;
                session.access_mode = 'online';
                session.extension_id = ext.api_key;
            } else {
                if (session.expires) {
                    session.expires = new Date(session.expires);
                }
            }

            req.fdkSession = session;
            req.extension = ext;

            const cookieName = ADMIN_SESSION_COOKIE_NAME;
            res.cookie(cookieName, session.id, {
                secure: true,
                httpOnly: true,
                expires: session.expires,
                signed: true,
                sameSite: "none",
                partitioned: true
            });

            session.state = uuidv4();

            let authCallback = urljoin(ext.base_url, "/adm/auth");

            let redirectUrl = partnerConfig.oauthClient.startAuthorization({
                scope: null,
                redirectUri: authCallback,
                state: session.state,
                access_mode: 'online'
            })

            await SessionStorage.saveSession(session);
            logger.debug(`Redirect after partner install callback to url: ${redirectUrl}`);
            res.redirect(redirectUrl);

        } catch(error) {
            logger.error(error);
            next(error);
        }
    })

    FdkRoutes.get("/adm/auth", partnerSessionMiddleware(false), async (req, res, next) => {
        try {
            if (!req.fdkSession) {
                throw new FdkSessionNotFoundError("Can not complete oauth process as session not found");
            }

            if (req.fdkSession.state !== req.query.state) {
                throw new FdkInvalidOAuthError('Invalid oauth call');
            }
            
            const organizationId = req.fdkSession.organization_id;

            const partnerConfig = ext.getPartnerConfig(req.fdkSession.organization_id);
            await partnerConfig.oauthClient.verifyCallback(req.query);

            let token = partnerConfig.oauthClient.raw_token;
            let sessionExpires = new Date(Date.now() + token.expires_in * 1000);
            
            req.fdkSession.expires = sessionExpires;
            token.access_token_validity = sessionExpires.getTime();
            req.fdkSession.updateToken(token);

            await SessionStorage.saveSession(req.fdkSession);

            // offline token
            if (!ext.isOnlineAccessMode()) {
                let sid = Session.generateSessionId(false, {
                    cluster: ext.cluster,
                    id: organizationId
                });

                let session = await SessionStorage.getSession(sid);

                if (!session) {
                    session = new Session(sid);
                } else if (session.extension_id !== ext.api_key) {
                    session = new Session(sid);
                }
                
                let offlineTokenRes = await partnerConfig.oauthClient.getOfflineAccessToken(null, req.query.code);

                session.organization_id = organizationId;
                session.state = req.fdkSession.state;
                session.extension_id = ext.api_key;
                offlineTokenRes.access_token_validity = partnerConfig.oauthClient.token_expires_at;
                offlineTokenRes.access_mode = 'offline';
                session.updateToken(offlineTokenRes);

                await SessionStorage.saveSession(session);
            }

            const cookieName = ADMIN_SESSION_COOKIE_NAME;

            res.cookie(cookieName, req.fdkSession.id, {
                secure: true,
                httpOnly: true, 
                expires: sessionExpires,
                signed: true,
                sameSite: 'none',
                partitioned: true
            })

            let redirectUrl = urljoin(ext.base_url, '/admin')
            logger.debug(`Redirecting after auth callback to url: ${redirectUrl}`)
            res.redirect(redirectUrl);

        } catch(error) {
            logger.error(error);
            next(error);
        }
    })

    return FdkRoutes;
}


module.exports = setupRoutes;
