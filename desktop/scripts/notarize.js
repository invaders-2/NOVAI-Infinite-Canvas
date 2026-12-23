/* electron-builder afterSign：有 Apple 公证凭证才提交公证，没有就打印明确原因跳过。
 *
 * 凭证（任一组合即可）：
 *   APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
 *   APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER
 * 额外要求：必须真的用 Developer ID 签过（CSC_NAME 或 CSC_LINK）。ad-hoc 签名无法公证，
 * 所以本机没有开发者证书时这里只会打印原因后正常跳过，不会假装成功。
 *
 * 注：electron-builder 只在它自己完成签名后才会调 afterSign；没有身份时不会调到这里。
 */
'use strict';
const fs = require('fs');
const path = require('path');

function readCredentials(env) {
    const vars = env || process.env;
    const pick = (name) => String(vars[name] || '').trim();
    const appleId = pick('APPLE_ID');
    const appleIdPassword = pick('APPLE_APP_SPECIFIC_PASSWORD');
    const teamId = pick('APPLE_TEAM_ID');
    if (appleId && appleIdPassword && teamId) {
        return {
            kind: 'apple-id',
            options: {
                tool: 'notarytool',
                appleId: appleId,
                appleIdPassword: appleIdPassword,
                teamId: teamId,
            },
        };
    }
    const appleApiKey = pick('APPLE_API_KEY');
    const appleApiKeyId = pick('APPLE_API_KEY_ID');
    const appleApiIssuer = pick('APPLE_API_ISSUER');
    if (appleApiKey && appleApiKeyId && appleApiIssuer) {
        return {
            kind: 'api-key',
            options: {
                tool: 'notarytool',
                appleApiKey: appleApiKey,
                appleApiKeyId: appleApiKeyId,
                appleApiIssuer: appleApiIssuer,
            },
        };
    }
    const missing = [];
    if (!appleId) missing.push('APPLE_ID');
    if (!appleIdPassword) missing.push('APPLE_APP_SPECIFIC_PASSWORD');
    if (!teamId) missing.push('APPLE_TEAM_ID');
    if (!appleApiKey) missing.push('APPLE_API_KEY');
    if (!appleApiKeyId) missing.push('APPLE_API_KEY_ID');
    if (!appleApiIssuer) missing.push('APPLE_API_ISSUER');
    return { kind: '', missing: missing };
}

function hasDeveloperIdentity(env) {
    const vars = env || process.env;
    return !!(String(vars.CSC_NAME || '').trim() || String(vars.CSC_LINK || '').trim());
}

module.exports = async function afterSign(context) {
    if (process.platform !== 'darwin') return;
    if (context.electronPlatformName !== 'darwin' && context.electronPlatformName !== 'mas') return;

    const productFilename = context.packager && context.packager.appInfo
        ? context.packager.appInfo.productFilename : 'Shotpad';
    const appPath = path.join(context.appOutDir, productFilename + '.app');
    if (!fs.existsSync(appPath)) {
        console.warn('[notarize] 找不到 .app，跳过公证：' + appPath);
        return;
    }

    if (!hasDeveloperIdentity()) {
        console.log('[notarize] 跳过公证：没有 CSC_NAME / CSC_LINK（本机没有 Apple 开发者证书，'
            + 'ad-hoc 签名的产物无法公证；下载后仍可运行，但 Gatekeeper 首次打开需右键「打开」）。');
        return;
    }

    const credentials = readCredentials();
    if (!credentials.kind) {
        console.log('[notarize] 跳过公证：没有完整的 Apple 公证凭证（缺 '
            + credentials.missing.join(' / ') + '）。');
        console.log('[notarize] 需要 APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID，'
            + '或 APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER。');
        return;
    }

    let notarize = null;
    try {
        notarize = require('@electron/notarize').notarize;
    } catch (err) {
        console.warn('[notarize] 跳过公证：@electron/notarize 未安装（'
            + ((err && err.message) || err) + '）；需要时在 desktop/ 执行 npm i -D @electron/notarize。');
        return;
    }

    console.log('[notarize] 提交公证（' + credentials.kind + '）：' + appPath);
    try {
        await notarize(Object.assign({ appPath: appPath }, credentials.options));
        console.log('[notarize] 公证完成并已 staple：' + appPath);
    } catch (err) {
        console.error('[notarize] 公证失败：' + ((err && err.message) || err));
        throw err;
    }
};

module.exports.readCredentials = readCredentials;
module.exports.hasDeveloperIdentity = hasDeveloperIdentity;
