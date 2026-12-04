'use strict';

exports.SESSION_COOKIE_NAME = "ext_session";
exports.ADMIN_SESSION_COOKIE_NAME='ext_adm_session';
exports.TEST_WEBHOOK_EVENT_NAME = "ping"
exports.ASSOCIATION_CRITERIA = {
    ALL: "ALL",
    SPECIFIC: "SPECIFIC-EVENTS", // to be set when saleschannel specific events are subscribed and sales channel present
    EMPTY: "EMPTY" // to be set when saleschannel specific events are subscribed but not sales channel present
}
exports.TIMEOUT_STATUS = 504;
exports.SERVICE_UNAVAILABLE = 503;
exports.BAD_GATEWAY = 502;

// Token encryption (see session/token_crypto.js)
exports.TOKEN_ENCRYPTION_OPTION = "token_encryption_key"; // setupFdk option name
exports.TOKEN_ENCRYPTION_ALGORITHM = "aes-256-gcm";
exports.TOKEN_ENCRYPTION_KEY_BYTES = 32;
exports.TOKEN_ENCRYPTION_IV_BYTES = 12;
exports.TOKEN_ENCRYPTION_TAG_BYTES = 16; // GCM authentication tag, always checked at full length
exports.TOKEN_ENCRYPTION_KEY_ID = "default"; // saved with every value so more keys can be supported later
exports.ENCRYPTED_VALUE_PREFIX = "enc:v1:";
exports.ENCRYPTED_TOKEN_FIELDS = Object.freeze(["access_token", "refresh_token"]); // session fields that hold credentials
exports.SECURITY_WARNING_TYPE = "FdkSecurityWarning";