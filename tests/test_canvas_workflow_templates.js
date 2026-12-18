#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const py = fs.readFileSync(path.join(root, 'main.py'), 'utf8');
assert(py.includes('@app.get("/api/canvas-templates")'), '模板列表接口');
assert(py.includes('@app.post("/api/canvas-templates/{template_id}/apply")'), '模板克隆接口');
assert(py.includes('"run": False,'), '后端克隆默认不运行');
console.log('[PASS] 模板列表和克隆接口');
