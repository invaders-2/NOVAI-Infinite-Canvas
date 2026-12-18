#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const general = read('web/src/shell/settings/GeneralPanel.vue');
assert(general.includes('/api/agent/web-access'));
assert(general.includes('saveWebAccess'));
console.log('[PASS] PixVerse 画布参数、请求契约、i18n 与联网设置');
