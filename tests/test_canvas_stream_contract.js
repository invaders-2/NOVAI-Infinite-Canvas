const ok = require('node:assert/strict').ok;
const backendSrc = String(require('fs').readFileSync(require('path').join(__dirname, '..', 'main.py'), 'utf8'));
ok(/@app\.post\("\/api\/canvas-llm\/stream"\)/.test(backendSrc), '后端有 /api/canvas-llm/stream');
ok(/raise HTTPException\(status_code=409, detail="stream_unsupported"\)/.test(backendSrc), 'agent 型供应商回 409（前端据此退回普通接口）');
ok(/async def canvas_llm_stream/.test(backendSrc) && /sse_event\(\{"type": "delta"/.test(backendSrc), '逐 delta 推 SSE');
ok(/"text": text, "model": model\}\)/.test(backendSrc), '收尾推 done + 完整文本');
ok(/upstream_messages = await _canvas_llm_upstream_messages\(payload, model\)/.test(backendSrc), '与普通接口共用消息构造（两条路发的内容一致）');
ok(/await _canvas_llm_apply_prompt_intelligence\(payload\)/.test(backendSrc), '与普通接口共用 Prompt Intelligence 前置');
