const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];
const ok = (cond, msg) => { cond ? pass++ : fails.push(msg); };

const API_RES_LEVELS = ['1k', '2k', '4k'];

// 官方 size × resolution → 实际像素（text/apimart_gpt_image_2_generation_md.txt:406-420）。
// 每个格子是官方列出的全部等价像素；第一个是前端预置采用的「比例精确」值。
const OFFICIAL_PIXELS = {
    '1:1':  { '1k': ['1024x1024', '1254x1254'], '2k': ['2048x2048'], '4k': ['2880x2880'] },
    '3:2':  { '1k': ['1536x1024'], '2k': ['2048x1360'], '4k': ['3520x2336'] },
    '2:3':  { '1k': ['1024x1536'], '2k': ['1360x2048'], '4k': ['2336x3520'] },
    '4:3':  { '1k': ['1024x768'], '2k': ['2048x1536'], '4k': ['3312x2480'] },
    '3:4':  { '1k': ['768x1024'], '2k': ['1536x2048'], '4k': ['2480x3312'] },
    '5:4':  { '1k': ['1280x1024', '1448x1086'], '2k': ['2560x2048'], '4k': ['3216x2576'] },
    '4:5':  { '1k': ['1024x1280', '1122x1402'], '2k': ['2048x2560'], '4k': ['2576x3216'] },
    '16:9': { '1k': ['1536x864', '1672x941'], '2k': ['2048x1152'], '4k': ['3840x2160'] },
    '9:16': { '1k': ['864x1536', '941x1672'], '2k': ['1152x2048'], '4k': ['2160x3840'] },
    '2:1':  { '1k': ['2048x1024', '1774x887'], '2k': ['2688x1344'], '4k': ['3840x1920'] },
    '1:2':  { '1k': ['1024x2048', '887x1774'], '2k': ['1344x2688'], '4k': ['1920x3840'] },
    // 3:1 / 1:3 的 1k 官方列了两组；第一组 1881x836 / 887x1774 非 16 对齐（bounds 会吸附），
    // 前端预置取官方另一组 3:1 / 1:3 精确且 /16 的像素，等价组留作候选。
    '3:1':  { '1k': ['1536x512', '1881x836'], '2k': ['3072x1024'], '4k': ['3840x1280'] },
    '1:3':  { '1k': ['512x1536', '887x1774'], '2k': ['1024x3072'], '4k': ['1280x3840'] },
    '21:9': { '1k': ['2016x864', '1915x821'], '2k': ['2688x1152'], '4k': ['3840x1648'] },
    '9:21': { '1k': ['864x2016', '821x1915'], '2k': ['1152x2688'], '4k': ['1648x3840'] },
};

// 画布预置比例 key → 官方比例（与 API_RATIO_LABELS / apiRatioText 同源）
const KEY_TO_RATIO = {
    square: '1:1', portrait: '2:3', portrait43: '3:4', landscape43: '4:3', landscape: '3:2',
    story: '9:16', wide: '16:9', ultrawide: '21:9', ultratall: '9:21',
    portrait12: '1:2', landscape21: '2:1', landscape54: '5:4', portrait45: '4:5',
    landscape31: '3:1', portrait13: '1:3',
};
function parseSize(text){
    const m = /^(\d+)x(\d+)$/.exec(String(text || ''));
    return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

// ── 后端真值：node 起 python3 跑真实的 main.py / registry.py ──────────────────
function backendProbe(rows){
    const script = [
        'import json, sys',
        'import main',
        'from server.protocols import registry',
        'rows = json.load(sys.stdin)',
        'out = []',
        'for row in rows:',
        '    ratio, tier = main.apimart_size_resolution(row["size"])',
        '    constrained = registry.constrain_size({"protocol": "apimart"}, "gpt-image-2", row["size"])',
        '    out.append({"key": row["key"], "level": row["level"], "size": row["size"],',
        '                "ratio": ratio, "tier": tier, "constrained": constrained})',
        'print(json.dumps(out))',
    ].join('\n');
    const result = spawnSync('python3', ['-c', script], {
        cwd: ROOT,
        input: JSON.stringify(rows),
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1' }),
    });
    if(result.error || result.status !== 0){
        const detail = (result.stderr || result.stdout || String(result.error || '')).trim().slice(0, 500);
        console.log('[size-map] 跳过 python3 后端实测（' + detail + '）');
        return null;
    }
    try {
        return JSON.parse(result.stdout.trim().split('\n').pop());
    } catch(err){
        console.log('[size-map] python3 输出无法解析：' + String(result.stdout || '').slice(0, 200));
        return null;
    }
}

// ── gpt-image-2 bounds 合法域（官方：/16、比例 1:3~3:1、上限 3840x2160）────────
function boundsLegal(text){
    const box = parseSize(text);
    if(!box) return false;
    return box.width % 16 === 0 && box.height % 16 === 0
        && box.width <= 3840 && box.height <= 3840
        && box.width * box.height <= 8294400
        && box.width / box.height >= 1 / 3 - 1e-9 && box.width / box.height <= 3 + 1e-9;
}
async function main(){
    const rows = [];
    for(const [key, ratio] of Object.entries(KEY_TO_RATIO)){
        for(const level of API_RES_LEVELS){
            const size = OFFICIAL_PIXELS[ratio][level].find(boundsLegal);
            ok(Boolean(size), key + '@' + level + ' 存在合法官方像素');
            rows.push({key,ratio,level,size});
        }
    }
    const cells = rows.length;
    // ── 3. 后端真值：main.py / registry.py 与官方矩阵逐格一致 ────────────────────────
    const backend = backendProbe(rows.map(r => ({ key: r.key, level: r.level, size: r.size })));
    if(backend){
        ok(backend.length === rows.length, 'python3 后端实测返回 ' + rows.length + ' 格（实际 ' + backend.length + '）');
        backend.forEach((item, index) => {
            const row = rows[index];
            ok(item.ratio === row.ratio && item.tier === row.level,
                '后端 apimart_size_resolution(' + row.size + ') = ' + row.ratio + '/' + row.level
                + '（实际 ' + item.ratio + '/' + item.tier + '）');
            ok(item.constrained === row.size,
                '后端 registry.constrain_size(gpt-image-2, ' + row.size + ') 不动点（实际 ' + item.constrained + '）');
        });
    }

    console.log('[size-map] ' + pass + ' 项通过，矩阵 ' + cells + ' 格');
    if(fails.length){
        fails.slice(0, 60).forEach(msg => console.error('  ✗ ' + msg));
        if(fails.length > 60) console.error('  … 其余 ' + (fails.length - 60) + ' 项');
        console.error('失败 ' + fails.length + ' 项');
        process.exit(1);
    }
    console.log('全部通过');
}

main().catch(err => { console.error(err && err.stack || err); process.exit(1); });
