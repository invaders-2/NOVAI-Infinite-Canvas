/**
 * 「准备资产」的数据层：从剧本 / 分镜结构化字段做保守的本地提取、候选草稿、
 * 确认写回（addAsset / patchAsset / setAssetShots）、AI 提取（可注入文本通道）与会话态。
 *
 * 纯函数为主，不依赖 DOM / React；写入脚本仍由组件调用 scriptGenerator 的既有纯函数完成。
 */
import type { ModelSpec } from './model';
import {
  addAsset, patchAsset, setAssetShots,
  SCRIPT_LIMITS,
  type ScriptAsset, type ScriptAssetKind, type ScriptGeneratorData, type ScriptShot,
} from './scriptGenerator';
import { callTableLlm, splitConfigId, type TableLlmConfig, type TableLlmOptions } from './tableLlm';

export type AssetCandidateSource = 'local' | 'ai' | 'existing';

export type ScriptAssetCandidate = {
  /** 会话内稳定 ID（来源 kind + 规范化名称） */
  id: string;
  kind: ScriptAssetKind;
  name: string;
  description: string;
  evidenceShots: string[];
  source: AssetCandidateSource;
};

export type ScriptAssetDraft = {
  id: string;
  kind: ScriptAssetKind;
  name: string;
  description: string;
  evidenceShots: string[];
  /** 确认后要关联到的镜头（默认 = 证据镜头） */
  shotIds: string[];
  checked: boolean;
  /** 显式合并到的已有资产；空 = 新建，或按同 kind + 同名自动合并 */
  mergeAssetId: string;
  source: AssetCandidateSource;
};

export type ConfirmAssetDraftsResult = {
  script: ScriptGeneratorData;
  created: string[];
  updated: string[];
  linked: number;
  skipped: string[];
  /** draft.id -> 对应资产 id（新建的或复用的） */
  resolved: Record<string, string>;
};

export const ASSET_KINDS: Array<[ScriptAssetKind, string]> = [['character', '角色'], ['scene', '场景'], ['prop', '道具']];
export const ASSET_KIND_ORDER: ScriptAssetKind[] = ['character', 'scene', 'prop'];
export const ASSET_KIND_LABEL: Record<ScriptAssetKind, string> = { character: '角色', scene: '场景', prop: '道具' };
export function assetKindLabel(kind: ScriptAssetKind): string {
  return ASSET_KIND_LABEL[kind] || '资产';
}

/* ---------- 名称规范化 / 现有资产匹配 ---------- */
export function normalizeAssetName(name: string): string {
  return String(name || '')
    .normalize('NFKC')
    .replace(/[\s\u3000]+/g, '')
    .replace(/^[「『【《〈"'“”‘’]+|[」』】》〉"'“”‘’]+$/g, '')
    .toLowerCase();
}

export function candidateId(kind: ScriptAssetKind, name: string): string {
  return 'cand:' + kind + ':' + (normalizeAssetName(name) || 'unnamed');
}

export function findExistingAsset(script: ScriptGeneratorData, kind: ScriptAssetKind, name: string): ScriptAsset | undefined {
  const key = normalizeAssetName(name);
  if (!key) return undefined;
  return script.assets.find((asset) => asset.kind === kind && normalizeAssetName(asset.name) === key);
}

export function candidateExistingId(script: ScriptGeneratorData, kind: ScriptAssetKind, name: string): string {
  return findExistingAsset(script, kind, name)?.id || '';
}

/* ---------- 镜头关联展示 / 应用 ---------- */
export function assetShotNumbers(script: ScriptGeneratorData, assetId: string): number[] {
  const out: number[] = [];
  script.shots.forEach((shot, index) => {
    if (shot.assetIds.includes(assetId)) out.push(index + 1);
  });
  return out;
}

export function assetShotSummary(script: ScriptGeneratorData, assetId: string): string {
  const numbers = assetShotNumbers(script, assetId);
  return numbers.length ? '镜头 ' + numbers.join('、') : '未关联镜头';
}

/** 应用到当前镜头：只在原有关联上追加当前镜头，不改其它镜头 / 其它资产。 */
export function applyAssetToCurrentShot(script: ScriptGeneratorData, assetId: string, activeShotId?: string): ScriptGeneratorData {
  if (!script.assets.some((a) => a.id === assetId)) return script;
  const shotId = activeShotId ?? script.activeShotId;
  if (!shotId || !script.shots.some((s) => s.id === shotId)) return script;
  const linked = script.shots.filter((s) => s.assetIds.includes(assetId)).map((s) => s.id);
  if (linked.includes(shotId)) return script;
  return setAssetShots(script, assetId, [...linked, shotId]);
}

/** 解除图片关联：只清 image / sourceNodeId（不删画布原节点，也不动 imageLinks 归属）。 */
export function unlinkAssetImage(script: ScriptGeneratorData, assetId: string): ScriptGeneratorData {
  const asset = script.assets.find((a) => a.id === assetId);
  if (!asset) return script;
  if (!asset.image && !asset.sourceNodeId) return script;
  const t = Date.now();
  const assets = script.assets.map((a) => {
    if (a.id !== assetId) return a;
    const rest: ScriptAsset = { ...a, image: '', updatedAt: t };
    delete rest.sourceNodeId;
    return rest;
  });
  return { ...script, assets, updatedAt: t };
}

/* ---------- 候选草稿 ---------- */
export function draftFromCandidate(script: ScriptGeneratorData, candidate: ScriptAssetCandidate): ScriptAssetDraft {
  const existing = findExistingAsset(script, candidate.kind, candidate.name);
  const validShots = new Set(script.shots.map((s) => s.id));
  const evidence = candidate.evidenceShots.filter((id) => validShots.has(id));
  return {
    id: candidate.id || candidateId(candidate.kind, candidate.name),
    kind: candidate.kind,
    name: candidate.name,
    description: candidate.description,
    evidenceShots: evidence,
    shotIds: [...evidence],
    checked: !existing,
    mergeAssetId: existing ? existing.id : '',
    source: candidate.source,
  };
}

export function createAssetDrafts(script: ScriptGeneratorData, candidates: ScriptAssetCandidate[]): ScriptAssetDraft[] {
  return candidates.map((candidate) => draftFromCandidate(script, candidate));
}

/** 合并候选列表（本地 + AI）：同 kind + 规范化同名去重，合并证据镜头并补全描述。 */
export function mergeAssetCandidates(base: ScriptAssetCandidate[], incoming: ScriptAssetCandidate[]): ScriptAssetCandidate[] {
  const out: ScriptAssetCandidate[] = [];
  const index = new Map<string, number>();
  const push = (raw: ScriptAssetCandidate) => {
    const name = String(raw.name || '').trim().slice(0, SCRIPT_LIMITS.name);
    if (!name) return;
    const kind = raw.kind;
    const id = raw.id || candidateId(kind, name);
    const key = kind + '|' + normalizeAssetName(name);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, out.length);
      out.push({
        id, kind, name,
        description: String(raw.description || '').trim().slice(0, 4000),
        evidenceShots: [...new Set(raw.evidenceShots || [])],
        source: raw.source || 'local',
      });
      return;
    }
    const hit = out[at];
    const shots = new Set([...hit.evidenceShots, ...(raw.evidenceShots || [])]);
    hit.evidenceShots = [...shots];
    if (!hit.description && raw.description) hit.description = String(raw.description).trim().slice(0, 4000);
    // 已有资产来源优先级最高，其次保留先来来源
    if (raw.source === 'existing' && hit.source !== 'existing') hit.source = 'existing';
  };
  base.forEach(push);
  incoming.forEach(push);
  return out;
}

/* ---------- 确认写回：只创建 / 合并选中的候选，并关联所选镜头 ---------- */
export function confirmAssetDrafts(script: ScriptGeneratorData, drafts: ScriptAssetDraft[]): ConfirmAssetDraftsResult {
  let next = script;
  const created: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];
  const resolved: Record<string, string> = {};
  let linked = 0;
  const addLinks = (assetId: string, shotIds: string[]): number => {
    const current = new Set(next.shots.filter((s) => s.assetIds.includes(assetId)).map((s) => s.id));
    let added = 0;
    for (const id of shotIds) {
      if (!current.has(id)) { current.add(id); added += 1; }
    }
    if (!added) return 0;
    next = setAssetShots(next, assetId, [...current]);
    return added;
  };
  for (const draft of drafts) {
    if (!draft || !draft.checked) continue;
    const name = String(draft.name || '').trim().slice(0, SCRIPT_LIMITS.name);
    const description = String(draft.description || '').trim().slice(0, 4000);
    if (!name) { skipped.push(draft.id); continue; }
    const kind: ScriptAssetKind = draft.kind === 'scene' || draft.kind === 'prop' || draft.kind === 'character' ? draft.kind : 'character';
    const shotIds = [...new Set((draft.shotIds || []).filter((id) => next.shots.some((s) => s.id === id)))];
    const explicitTarget = draft.mergeAssetId
      ? next.assets.find((a) => a.id === draft.mergeAssetId && a.kind === kind)
      : undefined;
    const target = explicitTarget || findExistingAsset(next, kind, name);
    if (target) {
      const patch: Partial<ScriptAsset> = {};
      if (explicitTarget) {
        if (target.name !== name) patch.name = name;
        if (description && target.description !== description) patch.description = description;
      } else if (description && !target.description.trim()) {
        // 同名自动匹配：保留已有名称 / 图片，只补空描述
        patch.description = description;
      }
      if (Object.keys(patch).length) {
        next = patchAsset(next, target.id, patch);
        updated.push(target.id);
      }
      const added = addLinks(target.id, shotIds);
      linked += added;
      resolved[draft.id] = target.id;
    } else {
      if (next.assets.length >= SCRIPT_LIMITS.assets) { skipped.push(draft.id); continue; }
      const added = addAsset(next, kind, { name, description });
      if (!added.asset) { skipped.push(draft.id); continue; }
      next = added.script;
      created.push(added.asset.id);
      resolved[draft.id] = added.asset.id;
      linked += addLinks(added.asset.id, shotIds);
    }
  }
  return { script: next, created, updated, linked, skipped, resolved };
}

/* ---------- 本地保守提取：词表命中 / 显式标注 / 引号 / 已有资产 ---------- */
const BASE_CHARACTERS = [
  '女孩', '男孩', '女人', '男人', '老人', '小孩', '孩子', '少女', '少年', '婴儿', '姑娘', '小伙', '小伙子',
  '阿姨', '叔叔', '爷爷', '奶奶', '妈妈', '爸爸', '母亲', '父亲', '姐姐', '妹妹', '哥哥', '弟弟', '妻子', '丈夫',
  '朋友', '路人', '行人', '陌生人', '侦探', '司机', '警察', '医生', '护士', '老师', '学生', '老板', '店员',
  '服务员', '厨师', '画家', '作家', '歌手', '演员', '记者', '律师', '摄影师', '设计师', '科学家', '魔法师',
  '女巫', '巫师', '精灵', '怪物', '小丑', '骑士', '公主', '王子', '英雄', '反派', '机器人', '外星人', '小偷',
  '强盗', '士兵', '将军', '国王', '王后', '皇后', '仙女', '天使', '恶魔', '幽灵', '鬼魂', '农夫', '渔夫',
  '猎人', '旅行者', '游客', '顾客', '客人', '主人', '仆人', '管家', '助手', '同事', '同学', '邻居', '宠物',
  '小猫', '小狗', '小鸟', '兔子', '小熊', '白马', '黑马', '小女孩', '小男孩', '老爷爷', '老奶奶', '小丫头',
];

const BASE_SCENES = [
  '咖啡馆', '咖啡厅', '餐厅', '饭馆', '餐馆', '酒吧', '商店', '小店', '书店', '花店', '面包店', '便利店', '超市',
  '商场', '市场', '夜市', '公司', '办公室', '会议室', '工厂', '仓库', '码头', '港口', '车站', '站台', '火车站',
  '地铁站', '公交站', '机场', '学校', '教室', '宿舍', '食堂', '操场', '图书馆', '博物馆', '美术馆', '电影院',
  '剧院', '公园', '广场', '街道', '街头', '大街', '小巷', '巷子', '胡同', '走廊', '楼梯', '电梯', '客厅', '卧室',
  '厨房', '浴室', '卫生间', '阳台', '房间', '大厅', '礼堂', '球场', '花园', '院子', '庭院', '村庄', '村子',
  '小镇', '城市', '都市', '森林', '树林', '沙滩', '海边', '海滩', '河边', '湖边', '山顶', '山谷', '田野',
  '草原', '沙漠', '老宅', '古堡', '城堡', '宫殿', '寺庙', '教堂', '医院', '诊所', '药店', '银行', '邮局',
  '酒店', '旅馆', '民宿', '大桥', '小桥', '天桥', '屋顶', '天台', '地下室', '停车场', '加油站', '游乐园',
  '动物园', '植物园', '老家',
];

const BASE_PROPS = [
  '雨伞', '台灯', '路灯', '吊灯', '灯泡', '手机', '电话', '手机壳', '相机', '照相机', '摄像机', '电脑',
  '笔记本电脑', '平板', '电视', '电视机', '收音机', '冰箱', '洗衣机', '空调', '风扇', '眼镜', '太阳镜',
  '墨镜', '帽子', '草帽', '围巾', '外套', '大衣', '衣服', '雨衣', '裙子', '连衣裙', '衬衫', '裤子', '鞋',
  '鞋子', '靴子', '手套', '手表', '怀表', '项链', '戒指', '耳环', '手链', '钥匙', '钥匙扣', '背包', '书包',
  '手提包', '钱包', '箱子', '行李箱', '盒子', '袋子', '购物袋', '杯子', '水杯', '茶杯', '咖啡杯', '瓶子',
  '水瓶', '酒瓶', '书', '书本', '日记', '日记本', '信', '信件', '信封', '纸条', '卡片', '照片', '相片',
  '画', '画作', '文件', '文件夹', '报纸', '笔', '钢笔', '铅笔', '本子', '笔记本', '礼物', '礼盒', '玩具',
  '玩偶', '玩具熊', '气球', '旗帜', '招牌', '蜡烛', '火把', '遥控器', '耳机', '麦克风', '乐器', '钢琴',
  '吉他', '小提琴', '笛子', '鼓', '鲜花', '玫瑰', '花束', '大树', '小树', '匕首', '长剑', '手枪', '绳子',
  '梯子', '镜子', '闹钟', '座钟', '汽车', '轿车', '自行车', '摩托车', '卡车', '公交车', '巴士', '出租车',
  '小船', '帆船', '轮船', '飞机', '火车', '热气球', '拐杖', '轮椅', '婴儿车', '面具', '头盔', '药瓶',
  '水壶', '茶壶', '窗户', '书桌', '桌子', '椅子', '凳子', '沙发', '柜子', '书架', '衣柜', '天花板',
];

const BASE_SCENE_COMBOS: Array<[string, string[]]> = [
  ['scene', ['老', '新', '小', '大']],
];
const COMBO_PROPS = ['伞', '雨伞', '灯', '台灯', '路灯', '车', '汽车', '包', '背包', '书包', '帽子', '围巾', '外套', '雨衣', '鞋', '鞋子', '手机', '杯子', '书', '箱子', '钥匙', '眼镜', '手表', '项链', '相机', '吉他', '船', '气球', '花', '玫瑰', '门', '窗', '桌子', '椅子', '沙发', '床', '柜子'];
const COMBO_CHARS = ['猫', '狗', '鸟', '马', '兔子', '熊'];
const COLOR_PREFIXES = ['红', '蓝', '黑', '白', '灰', '绿', '黄', '紫', '粉', '金', '银', '青', '棕', '橙', '红色', '蓝色', '黑色', '白色', '灰色', '绿色', '黄色', '紫色', '粉色', '金色', '银色'];
const MODIFIER_PREFIXES = ['大', '小', '长', '短', '旧', '新', '木', '铁', '石', '纸', '布', '铜', '银', '金'];
const COMBO_SCENES = ['城', '镇', '街', '店', '巷', '桥', '村', '房子', '屋'];

type LexEntry = { term: string; kind: ScriptAssetKind };
function buildLexicon(): LexEntry[] {
  const map = new Map<string, ScriptAssetKind>();
  const add = (term: string, kind: ScriptAssetKind) => {
    const t = String(term || '').trim();
    if (t.length < 2 || map.has(t)) return;
    map.set(t, kind);
  };
  BASE_CHARACTERS.forEach((t) => add(t, 'character'));
  BASE_SCENES.forEach((t) => add(t, 'scene'));
  BASE_PROPS.forEach((t) => add(t, 'prop'));
  for (const c of COLOR_PREFIXES) {
    for (const base of COMBO_PROPS) add(c + base, 'prop');
    for (const base of COMBO_CHARS) add(c + base, 'character');
  }
  for (const m of MODIFIER_PREFIXES) {
    for (const base of COMBO_PROPS) add(m + base, 'prop');
    for (const base of COMBO_CHARS) add(m + base, 'character');
    for (const base of COMBO_SCENES) add(m + base, 'scene');
  }
  for (const [kind, prefixes] of BASE_SCENE_COMBOS) {
    for (const p of prefixes) for (const base of COMBO_SCENES) add(p + base, kind as ScriptAssetKind);
  }
  return [...map.entries()].map(([term, kind]) => ({ term, kind })).sort((a, b) => b.term.length - a.term.length);
}
const LEXICON: LexEntry[] = buildLexicon();
const LEXICON_KIND = new Map<string, ScriptAssetKind>(LEXICON.map((e) => [e.term, e.kind]));
const LEXICON_BY_FIRST = new Map<string, string[]>();
for (const entry of LEXICON) {
  const list = LEXICON_BY_FIRST.get(entry.term[0]) || [];
  list.push(entry.term);
  LEXICON_BY_FIRST.set(entry.term[0], list);
}
function escapeRegExp(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
const LEXICON_RE = new RegExp(LEXICON.map((e) => escapeRegExp(e.term)).join('|'), 'g');

const ACTION_WORDS = [
  '离开', '走进', '走出', '进入', '拿起', '放下', '推开', '关上', '打开', '看着', '望向', '回头', '转身',
  '坐在', '站在', '拿起', '举起', '收起', '撑起', '跑', '跳', '飞', '走', '别走', '过来', '回去', '不要',
  '可以', '没有', '然后', '接着', '一边', '这里', '那里', '我们', '你们', '他们', '她们', '它们', '这个',
  '那个', '什么', '怎么', '为什么', '因为', '所以', '但是', '不过', '已经', '正在', '还是', '就是', '不是',
  '只是', '一起', '突然', '忽然', '缓缓', '慢慢', '轻轻', '走过', '穿过', '停下', '拿起', '抱着', '握着',
  '看着', '笑着', '哭着', '说着', '问道', '回答', '点头', '摇头', '抬头', '低头', '睁眼', '闭眼', '转身',
  '走向', '奔向', '逃出', '冲进', '冲出', '掉在', '躺在', '靠在', '坐在', '站起', '蹲下', '弯下', '伸出',
];

const FUNCTION_CHARS = new Set('的了在是和与及或而但却又还也都就很更最把被让给对从到向往往着过吗呢吧啊呀哦嗯这那哪谁什么怎样个些我你他她它们其之此该每各某有没不未别勿要会能可应需必已曾将正刚才再仍只仅并且因所以为如若虽然随于由等'.split(''));
const STOP_PHRASES = [
  '画面', '镜头', '场景', '角色', '人物', '道具', '物品', '光影', '氛围', '光线', '色调', '色彩', '景别',
  '运镜', '特写', '中景', '远景', '全景', '近景', '跟拍', '俯拍', '仰拍', '对白', '旁白', '音效', '声音',
  '时长', '环境', '背景', '前景', '主体', '动作', '表情', '构图', '细节', '清晰', '自然', '稳定', '连续',
  '生成', '参考', '资产', '使用', '需要', '可以', '没有', '一个', '以及', '然后', '接着', '此时', '这里',
  '那里', '上面', '下面', '左边', '右边', '中间', '周围', '其中', '出现', '离开', '进入', '走进', '走出',
  '停下', '看着', '望向', '回头', '转身', '站立', '坐在', '拿着', '举起', '放下', '缓慢', '缓缓', '轻轻',
  '慢慢', '逐渐', '安静', '寂静', '温暖', '寒冷', '冷色', '暖色', '柔和', '明亮', '昏暗', '夜色', '雨夜',
  '白天', '夜晚', '清晨', '黄昏', '傍晚', '深夜', '雪夜', '晴天', '雨天', '红色', '蓝色', '黑色', '白色',
  '灰色', '绿色', '黄色', '紫色', '粉色', '橙色', '金色', '银色', '木质', '金属', '复古', '现代', '巨大',
  '微小', '破旧', '干净', '整洁', '空荡', '冰冷', '静静', '突然', '忽然', '正在', '已经', '继续', '开始',
  '结束', '停止', '变得', '形成', '映出', '倒映', '照亮', '遮住', '打散', '撑着', '推开', '关上', '打开',
  '放下', '拿起', '飘落', '飞过', '闪过', '响起', '传来', '回荡', '散开', '升起', '消失', '停留', '等待',
  '跟随', '穿过', '经过', '沿着', '电影', '故事', '剧本', '分镜', '小心', '小时', '小气', '老实', '老家',
];
const STOP_PHRASE_SET = new Set(STOP_PHRASES);
const LOCATIVE_END = new Set('里中外出前后上下内旁边'.split(''));

function hasStopPhrase(text: string): boolean {
  if (STOP_PHRASE_SET.has(text)) return true;
  return STOP_PHRASES.some((p) => p.length >= 2 && text.includes(p));
}
function hasFunctionChar(text: string): boolean {
  for (const ch of text) if (FUNCTION_CHARS.has(ch)) return true;
  return false;
}
function hasActionWord(text: string): boolean {
  return ACTION_WORDS.some((w) => text.includes(w));
}

const SCENE_SUFFIX_RE = /[街路巷桥店馆厅室房屋站场园院楼塔寺庙城村镇山河湖海岛屿林滩漠港厂库宅]$/;
const PROP_SUFFIX_RE = /[伞灯车船门窗桌椅床杯碗盘瓶钟镜琴球机表包箱袋帽鞋笔书刀枪旗扇锁]$/;
const PREFIX_NAME_RE = /^[小老阿][一-鿿]$/;

/** 由名称本身推断分类（保守：只在词表后缀 / 常见后缀命中时给出分类）。 */
export function inferAssetKindFromName(name: string): ScriptAssetKind | null {
  const t = String(name || '').trim();
  if (!t) return null;
  for (const [term, kind] of LEXICON_KIND) {
    if (kind === 'character' && t.endsWith(term)) return 'character';
  }
  for (const [term, kind] of LEXICON_KIND) {
    if (kind === 'scene' && t.endsWith(term)) return 'scene';
  }
  if (SCENE_SUFFIX_RE.test(t)) return 'scene';
  for (const [term, kind] of LEXICON_KIND) {
    if (kind === 'prop' && t.endsWith(term)) return 'prop';
  }
  if (PROP_SUFFIX_RE.test(t)) return 'prop';
  if (PREFIX_NAME_RE.test(t)) return 'character';
  return null;
}

/* ---------- 语料与证据镜头 ---------- */
const SHOT_TEXT_FIELDS: Array<keyof ScriptShot> = ['description', 'shotSize', 'lighting', 'dialogue', 'sound', 'camera'];
export function shotTextOf(shot: ScriptShot): string {
  return SHOT_TEXT_FIELDS.map((field) => String(shot[field] || '')).filter(Boolean).join('\n');
}
export function sourceTextOf(script: ScriptGeneratorData): string {
  return String(script.origin?.sourceText || '').trim();
}
function characterTextOf(script: ScriptGeneratorData): string {
  const origin = script.origin;
  const name = String(origin?.characterName || (script.entry === 'character' ? script.character.name : '') || '').trim();
  const desc = String(origin?.characterDescription || (script.entry === 'character' ? script.character.description : '') || '').trim();
  return [name, desc].filter(Boolean).join('\n');
}
export function evidenceShotsForName(script: ScriptGeneratorData, name: string): string[] {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return [];
  return script.shots.filter((shot) => shotTextOf(shot).toLowerCase().includes(needle)).map((shot) => shot.id);
}

type RawCandidate = {
  kind: ScriptAssetKind;
  name: string;
  description: string;
  evidence: Set<string>;
  source: AssetCandidateSource;
  order: number;
};

function looksLikeExplicitName(text: string): boolean {
  const t = String(text || '').trim();
  if (!t || t.length > 20) return false;
  if (/[，。！？；：、,.!?;:\n\r\t]/.test(t)) return false;
  if (/^\d+$/.test(t)) return false;
  if (hasActionWord(t)) return false;
  if (STOP_PHRASE_SET.has(t)) return false;
  if (hasFunctionChar(t)) return false;
  return true;
}

function kindFromLabel(label: string): ScriptAssetKind {
  if (/角色|人物|主角|配角/.test(label)) return 'character';
  if (/场景|地点/.test(label)) return 'scene';
  return 'prop';
}

function trimLabelCapture(raw: string): string {
  let text = (raw.split(/[，。；、,.;\n\r|｜（(]/)[0] || '').trim();
  const de = text.indexOf('的');
  if (de > 0) text = text.slice(0, de).trim();
  let cut = text.length;
  for (const word of ACTION_WORDS) {
    const at = text.indexOf(word);
    if (at >= 0 && at < cut) cut = at;
  }
  return text.slice(0, cut).trim();
}

function parseExplicitContent(content: string): { kind: ScriptAssetKind; name: string; description: string } | null {
  let text = String(content || '').trim();
  if (!text) return null;
  let kind: ScriptAssetKind | undefined;
  const label = /^(角色|人物|主角|配角|角色名|人物名|场景|地点|场景名|地点名|道具|物品|道具名|物品名)\s*[：:]\s*(.*)$/.exec(text);
  if (label) {
    kind = kindFromLabel(label[1]);
    text = label[2].trim();
  }
  let description = '';
  const bar = text.split(/[|｜]/);
  if (bar.length > 1) {
    text = bar[0].trim();
    description = bar.slice(1).join('｜').trim();
  } else {
    const comma = /^([^，,。；;]{1,20})[，,](.+)$/.exec(text);
    if (comma) {
      text = comma[1].trim();
      description = comma[2].trim();
    }
  }
  if (!looksLikeExplicitName(text)) return null;
  const name = text.slice(0, SCRIPT_LIMITS.name);
  return {
    kind: kind || inferAssetKindFromName(name) || 'prop',
    name,
    description: description.slice(0, 4000),
  };
}

/** 本地提取：词表命中（重复出现） + 显式【】/「」/引号/标签 + 角色信息 + 已有资产。 */
export function extractAssetCandidates(script: ScriptGeneratorData): ScriptAssetCandidate[] {
  const byKey = new Map<string, RawCandidate>();
  const orderRef = { n: 0 };
  const push = (kind: ScriptAssetKind, name: string, description: string, evidence: Iterable<string>, source: AssetCandidateSource = 'local') => {
    const clean = String(name || '').trim();
    if (!clean) return;
    const trimmed = clean.slice(0, SCRIPT_LIMITS.name);
    const key = kind + '|' + normalizeAssetName(trimmed);
    const had = byKey.get(key);
    if (had) {
      for (const id of evidence) had.evidence.add(id);
      if (!had.description && description) had.description = String(description).slice(0, 4000);
      if (source === 'existing' && had.source !== 'existing') had.source = 'existing';
      return;
    }
    byKey.set(key, {
      kind, name: trimmed,
      description: String(description || '').slice(0, 4000),
      evidence: new Set(evidence),
      source,
      order: orderRef.n++,
    });
  };

  const sourceText = sourceTextOf(script);
  const charText = characterTextOf(script);
  const shotTexts = script.shots.map((shot) => shotTextOf(shot));
  const wholeText = [sourceText, charText, ...shotTexts].filter(Boolean).join('\n');

  // 1) 显式【】/「」/『』
  const bracketRe = /【([^】\n]{1,60})】|「([^」\n]{1,60})」|『([^』\n]{1,60})』/g;
  for (const match of wholeText.matchAll(bracketRe)) {
    const content = match[1] || match[2] || match[3] || '';
    const parsed = parseExplicitContent(content);
    if (parsed) push(parsed.kind, parsed.name, parsed.description, evidenceShotsForName(script, parsed.name));
  }

  // 2) 标签：角色：xxx / 场景：xxx / 道具：xxx
  const labelPatterns: Array<[RegExp, ScriptAssetKind]> = [
    [/(?:角色|人物|主角|配角|角色名|人物名)\s*[：:]\s*([^\s，。；、,.;\n|｜]{1,24})/g, 'character'],
    [/(?:场景|地点|场景名|地点名)\s*[：:]\s*([^\s，。；、,.;\n|｜]{1,24})/g, 'scene'],
    [/(?:道具|物品|道具名|物品名)\s*[：:]\s*([^\s，。；、,.;\n|｜]{1,24})/g, 'prop'],
  ];
  for (const [re, kind] of labelPatterns) {
    for (const match of wholeText.matchAll(re)) {
      const name = trimLabelCapture(match[1] || '');
      if (!looksLikeExplicitName(name)) continue;
      push(kind, name, '', evidenceShotsForName(script, name));
    }
  }

  // 3) 引号名称（要求有实体分类线索，避免把对白当资产）
  const quoteRe = /“([^”\n]{1,24})”|"([^"\n]{1,24})"|‘([^’\n]{1,24})’/g;
  for (const match of wholeText.matchAll(quoteRe)) {
    const raw = (match[1] || match[2] || match[3] || '').trim();
    if (!raw || raw.length > 16) continue;
    if (!looksLikeExplicitName(raw)) continue;
    const kind = inferAssetKindFromName(raw);
    if (!kind) continue;
    push(kind, raw, '', evidenceShotsForName(script, raw));
  }

  // 4) 角色信息（origin / 角色模式）
  const originCharName = String(script.origin?.characterName || (script.entry === 'character' ? script.character.name : '') || '').trim();
  const originCharDesc = String(script.origin?.characterDescription || (script.entry === 'character' ? script.character.description : '') || '').trim();
  if (originCharName) push('character', originCharName, originCharDesc, evidenceShotsForName(script, originCharName));

  // 5) 词表命中：统计全文出现次数与证据镜头；重复出现（>=2 次）才作为候选
  const lexiconCounts = new Map<string, { count: number; shots: Set<string> }>();
  const scanLexicon = (text: string, shotId?: string) => {
    if (!text) return;
    LEXICON_RE.lastIndex = 0;
    for (const match of text.matchAll(LEXICON_RE)) {
      const term = match[0];
      if (!term || term.length < 2) continue;
      const hit = lexiconCounts.get(term) || { count: 0, shots: new Set<string>() };
      hit.count += 1;
      if (shotId) hit.shots.add(shotId);
      lexiconCounts.set(term, hit);
    }
  };
  scanLexicon(wholeText);
  script.shots.forEach((shot, index) => {
    const text = shotTexts[index] || '';
    if (!text) return;
    LEXICON_RE.lastIndex = 0;
    for (const match of text.matchAll(LEXICON_RE)) {
      const term = match[0];
      if (!term || term.length < 2) continue;
      const hit = lexiconCounts.get(term);
      if (hit) hit.shots.add(shot.id);
    }
  });
  for (const [term, hit] of lexiconCounts) {
    if (hit.count < 2) continue;
    const kind = LEXICON_KIND.get(term);
    if (!kind) continue;
    push(kind, term, '', hit.shots);
  }

  // 6) 小名 / 老X / 阿X（2 字）重复出现，且不在词表里吞掉更长词
  const prefixCounts = new Map<string, { count: number; shots: Set<string> }>();
  const scanPrefix = (text: string, shotId?: string) => {
    if (!text) return;
    const re = /[小老阿][\u4e00-\u9fff]/g;
    for (const match of text.matchAll(re)) {
      const term = match[0];
      if (term.length !== 2) continue;
      const nextChar = text[(match.index || 0) + 1] || '';
      const tails = LEXICON_BY_FIRST.get(nextChar) || [];
      if (tails.some((t) => text.startsWith(t, (match.index || 0) + 1))) continue;
      if (hasStopPhrase(term) || hasFunctionChar(term) || LOCATIVE_END.has(term[1])) continue;
      const hit = prefixCounts.get(term) || { count: 0, shots: new Set<string>() };
      hit.count += 1;
      if (shotId) hit.shots.add(shotId);
      prefixCounts.set(term, hit);
    }
  };
  scanPrefix(wholeText);
  script.shots.forEach((shot, index) => {
    const text = shotTexts[index] || '';
    if (!text) return;
    const re = /[小老阿][\u4e00-\u9fff]/g;
    for (const match of text.matchAll(re)) {
      const term = match[0];
      const hit = prefixCounts.get(term);
      if (hit) hit.shots.add(shot.id);
    }
  });
  for (const [term, hit] of prefixCounts) {
    if (hit.count < 2) continue;
    const kind = inferAssetKindFromName(term);
    if (!kind) continue;
    push(kind, term, '', hit.shots);
  }

  // 7) 已有资产：始终作为候选（标已存在，默认不勾选），并补上文本证据镜头
  for (const asset of script.assets) {
    const name = String(asset.name || '').trim();
    if (!name) continue;
    const evidence = evidenceShotsForName(script, name);
    push(asset.kind, name, asset.description || '', evidence, 'existing');
    const key = asset.kind + '|' + normalizeAssetName(name);
    const hit = byKey.get(key);
    if (hit) {
      hit.name = name;
      hit.description = asset.description || hit.description;
      hit.source = 'existing';
    }
  }

  const candidates: ScriptAssetCandidate[] = [];
  for (const raw of byKey.values()) {
    const orderedEvidence = script.shots.filter((s) => raw.evidence.has(s.id)).map((s) => s.id);
    const existing = findExistingAsset(script, raw.kind, raw.name);
    candidates.push({
      id: candidateId(raw.kind, raw.name),
      kind: raw.kind,
      name: raw.name,
      description: raw.description,
      evidenceShots: orderedEvidence,
      source: existing ? 'existing' : raw.source,
    });
  }
  const kindIndex = (kind: ScriptAssetKind) => ASSET_KIND_ORDER.indexOf(kind);
  candidates.sort((a, b) => {
    const kd = kindIndex(a.kind) - kindIndex(b.kind);
    if (kd) return kd;
    const ed = b.evidenceShots.length - a.evidenceShots.length;
    if (ed) return ed;
    const ea = a.source === 'existing' ? 1 : 0;
    const eb = b.source === 'existing' ? 1 : 0;
    if (ea !== eb) return ea - eb;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
  return candidates;
}

/* ---------- AI 提取：复用 /api/canvas-llm 文本通道，可注入 callLlm 供测试 ---------- */
export const ASSET_EXTRACT_SYSTEM = '你是 NOVAI 的资产整理助手。只输出合法 JSON，不要 Markdown。';

export type AssetExtractModel =
  | { ok: true; configId: string; provider: string; model: string; name: string; cfg: TableLlmConfig }
  | { ok: false; reason: string };

export function resolveAssetExtractModel(script: ScriptGeneratorData, models: ModelSpec[], modelId?: string): AssetExtractModel {
  const list = Array.isArray(models) ? models : [];
  const wanted = String(modelId || script.model || '').trim();
  const configId = wanted || String(list[0]?.id || '').trim();
  if (!configId) return { ok: false, reason: '还没有可用的文本模型，请先在画布上选择文本模型' };
  const { provider, model } = splitConfigId(configId);
  if (!provider || !model) return { ok: false, reason: '文本模型配置不完整，请重新选择模型' };
  const spec = list.find((m) => m.id === configId);
  return {
    ok: true,
    configId,
    provider,
    model,
    name: spec?.name || model,
    cfg: {
      configId,
      provider,
      model,
      msModel: provider === 'modelscope' ? model : '',
      system: ASSET_EXTRACT_SYSTEM,
    },
  };
}

export type AssetExtractionScopeShot = {
  id: string;
  index: number;
  description: string;
  shotSize: string;
  lighting: string;
  dialogue: string;
  sound: string;
  camera: string;
};

export type AssetExtractionScope = {
  sourceText: string;
  characterName: string;
  characterDescription: string;
  shots: AssetExtractionScopeShot[];
};

export function assetExtractionScope(script: ScriptGeneratorData): AssetExtractionScope {
  return {
    sourceText: sourceTextOf(script),
    characterName: String(script.origin?.characterName || (script.entry === 'character' ? script.character.name : '') || '').trim(),
    characterDescription: String(script.origin?.characterDescription || (script.entry === 'character' ? script.character.description : '') || '').trim(),
    shots: script.shots.map((shot, index) => ({
      id: shot.id,
      index: index + 1,
      description: shot.description,
      shotSize: shot.shotSize,
      lighting: shot.lighting,
      dialogue: shot.dialogue,
      sound: shot.sound,
      camera: shot.camera,
    })),
  };
}

export function buildAssetExtractionPrompt(script: ScriptGeneratorData): string {
  const scope = assetExtractionScope(script);
  const lines: string[] = [];
  lines.push('请从下面的剧本和分镜中提取需要在多个镜头中保持一致的角色、场景、道具资产。');
  lines.push('要求：只提取原文中明确出现的实体；不要提取动作、情绪、景别、运镜、光影手法或普通形容词；没有把握就不要列出。');
  lines.push('只输出 JSON 数组，不要 Markdown，不要解释。每项格式：{"kind":"character|scene|prop","name":"简短名称","description":"只依据原文的外形、材质、颜色等稳定特征","shots":[1,2]}；shots 是出现该资产的镜头序号。');
  if (scope.sourceText) lines.push('原始剧本：\n' + scope.sourceText);
  if (scope.characterName || scope.characterDescription) {
    lines.push('角色信息：' + [scope.characterName, scope.characterDescription].filter(Boolean).join(' · '));
  }
  for (const shot of scope.shots) {
    const parts: string[] = [];
    if (shot.description) parts.push('画面：' + shot.description);
    if (shot.shotSize) parts.push('景别：' + shot.shotSize);
    if (shot.lighting) parts.push('光影：' + shot.lighting);
    if (shot.dialogue) parts.push('对白：' + shot.dialogue);
    if (shot.sound) parts.push('音效：' + shot.sound);
    if (shot.camera) parts.push('运镜：' + shot.camera);
    lines.push('镜头 ' + shot.index + '：' + (parts.join('；') || '（空）'));
  }
  return lines.join('\n');
}

function parseJsonLoose(raw: string): unknown {
  const body = String(raw || '').trim();
  if (!body) throw new Error('模型返回了空回复');
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(body);
  const source = fence ? fence[1].trim() : body;
  const candidates: string[] = [source];
  const firstObj = Math.min(...[source.indexOf('{'), source.indexOf('[')].filter((n) => n >= 0));
  if (Number.isFinite(firstObj) && firstObj > 0) candidates.push(source.slice(firstObj));
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* try next */ }
  }
  throw new Error('模型返回的内容不是合法 JSON');
}

function kindFromRaw(raw: unknown, name: string): ScriptAssetKind {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === 'character' || text === '角色' || text === '人物' || text === '主角' || text === '配角') return 'character';
  if (text === 'scene' || text === '场景' || text === '地点') return 'scene';
  if (text === 'prop' || text === '道具' || text === '物品') return 'prop';
  return inferAssetKindFromName(name) || 'prop';
}

export function parseAssetExtractionReply(text: string, script: ScriptGeneratorData): ScriptAssetCandidate[] {
  const data = parseJsonLoose(text);
  let list: unknown = data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    list = Array.isArray(obj.assets) ? obj.assets
      : Array.isArray(obj.candidates) ? obj.candidates
        : Array.isArray(obj.items) ? obj.items
          : Array.isArray(obj.list) ? obj.list : null;
  }
  if (!Array.isArray(list)) throw new Error('模型返回的资产结构不完整：需要 assets 数组');
  const shotIds = new Set(script.shots.map((s) => s.id));
  const raw: ScriptAssetCandidate[] = [];
  list.slice(0, SCRIPT_LIMITS.assets).forEach((item) => {
    if (!item || typeof item !== 'object') return;
    const r = item as Record<string, unknown>;
    const name = String(r.name ?? r['名称'] ?? r['资产'] ?? '').trim().slice(0, SCRIPT_LIMITS.name);
    if (!name) return;
    const kind = kindFromRaw(r.kind ?? r['类型'] ?? r['分类'], name);
    const description = String(r.description ?? r['描述'] ?? r.desc ?? '').trim().slice(0, 4000);
    const shotsRaw = r.shots ?? r.shotIds ?? r.evidenceShots ?? r['镜头'];
    const evidence: string[] = [];
    if (Array.isArray(shotsRaw)) {
      for (const value of shotsRaw) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          const shot = script.shots[Math.floor(value) - 1];
          if (shot) evidence.push(shot.id);
        } else if (typeof value === 'string') {
          const v = value.trim();
          if (shotIds.has(v)) evidence.push(v);
          else if (/^\d+$/.test(v)) {
            const shot = script.shots[Number(v) - 1];
            if (shot) evidence.push(shot.id);
          }
        }
      }
    }
    let finalEvidence = [...new Set(evidence)];
    if (!finalEvidence.length) finalEvidence = evidenceShotsForName(script, name);
    raw.push({ id: candidateId(kind, name), kind, name, description, evidenceShots: finalEvidence, source: 'ai' });
  });
  if (!raw.length) throw new Error('模型没有返回可用的资产候选');
  return mergeAssetCandidates([], raw);
}

export function readableAssetExtractError(error: unknown, fallback = 'AI 提取资产失败'): string {
  const raw = String((error as Error)?.message || error || fallback);
  if (/Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(raw)) return '网络连接失败或离线，请检查网络后重试';
  if (/abort|cancelled|已停止/i.test(raw)) return '请求已取消';
  if (/HTTP\s*402|积分不足|余额不足|insufficient/i.test(raw)) return raw.includes('积分') || raw.includes('余额') ? raw : '积分不足或额度不够，本次未执行';
  if (!raw.trim()) return fallback;
  return raw;
}

export type AssetExtractCallLlm = (cfg: TableLlmConfig, message: string, options?: TableLlmOptions) => Promise<string>;

export type AiAssetExtractionResult =
  | { ok: true; candidates: ScriptAssetCandidate[]; modelName: string; configId: string }
  | { ok: false; error: string };

/**
 * 主动请求 AI 提取：调用方必须先展示范围 / 模型 / 报价并由用户确认；本函数自身不发任何自动请求。
 * callLlm 可注入（测试用 mock）；默认复用 callTableLlm。
 */
export async function requestAiAssetExtraction(
  script: ScriptGeneratorData,
  models: ModelSpec[],
  opts: { callLlm?: AssetExtractCallLlm; signal?: AbortSignal; maxTokens?: number; modelId?: string } = {},
): Promise<AiAssetExtractionResult> {
  const ready = resolveAssetExtractModel(script, models, opts.modelId);
  if (!ready.ok) return { ok: false, error: ready.reason };
  const call = opts.callLlm || callTableLlm;
  try {
    const text = await call(ready.cfg, buildAssetExtractionPrompt(script), { maxTokens: opts.maxTokens ?? 4000, ...(opts.signal ? { signal: opts.signal } : {}) });
    const candidates = parseAssetExtractionReply(text, script);
    return { ok: true, candidates, modelName: ready.name, configId: ready.configId };
  } catch (error) {
    return { ok: false, error: readableAssetExtractError(error, 'AI 提取资产失败') };
  }
}

/* ---------- 会话级提取结果 / 选择状态（重新打开弹层回显） ---------- */
export type AssetExtractSession = {
  candidates: ScriptAssetCandidate[];
  drafts: ScriptAssetDraft[];
};

const extractSessions = new Map<string, AssetExtractSession>();

function cloneSession(session: AssetExtractSession): AssetExtractSession {
  return {
    candidates: session.candidates.map((c) => ({ ...c, evidenceShots: [...c.evidenceShots] })),
    drafts: session.drafts.map((d) => ({ ...d, evidenceShots: [...d.evidenceShots], shotIds: [...d.shotIds] })),
  };
}

export function getAssetExtractSession(nodeId: string): AssetExtractSession | undefined {
  const session = extractSessions.get(nodeId);
  return session ? cloneSession(session) : undefined;
}
export function setAssetExtractSession(nodeId: string, session: AssetExtractSession): void {
  extractSessions.set(nodeId, cloneSession(session));
}
export function clearAssetExtractSession(nodeId?: string): void {
  if (nodeId) extractSessions.delete(nodeId);
  else extractSessions.clear();
}

export function refreshDraftsForScript(script: ScriptGeneratorData, drafts: ScriptAssetDraft[]): ScriptAssetDraft[] {
  const validShots = new Set(script.shots.map((s) => s.id));
  return drafts.map((draft) => ({
    ...draft,
    evidenceShots: draft.evidenceShots.filter((id) => validShots.has(id)),
    shotIds: draft.shotIds.filter((id) => validShots.has(id)),
  }));
}
