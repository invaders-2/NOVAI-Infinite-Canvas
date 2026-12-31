/**
 * 生成引擎：组装请求 → 调后端 → 写回节点。界面只调这里的函数。
 *
 *   runNode       单节点生成（首次原地写回；已有结果时先找自己的结果节点覆盖，没有就新建一个后覆盖它）
 *   runChain      运行到此（含上游）/ 从此运行下游
 *   stopNode      停止
 *   buildRequest  实际发送用它，看到的就是发给后端的
 *   文本节点「输出：多维表格 / 分镜表」→ runTextToTable
 *   上游连着表格的生成节点 → runTableBatch（逐行批量）
 */
import type { CanvasDoc, CanvasEdge, CanvasNode } from "../react-canvas/reactCanvasStore";
import { GenError, type CanvasTask, type GenInput, type GenRequest } from "./backend/types";
import { fitMediaBox, isAdaptiveRatio, ratioOf, refitNodeBox } from "./mediaFit";
import { batchSourceSize, sourceBoxInDoc, sourceSizeForTier, wantedRatio } from "./originalRatio";
import { applyElements, elementInputs, referenceInputs } from "./elements";
import { cloudGenerationBlockReason, getCloudAccount, notifyParentCloudUpdated, refreshCloudAccount } from "./cloudState";
import { ensurePortraitAckBeforeRun } from "./portraitAck";
import { nodeError } from "./errorText";
import { excludeSelfRefsFlag, filterSelfRefs } from "./agent/selfRefs";
import { autoSelfUrl, materialUrlOf, mentionedIds, plainPrompt, remapMention, replaceSourceInput, resolveMentions, selfSourceOf, sourceIdOf, sourceInputsOf, unmentionedInputs, type SentRef } from "./mentions";
import { autoVideoMode, clamp, cloneParams, draftActive, draftRes, expandGroupInputs, formatSizeNotice, genOf, inputsOf, isGenKind, mjVideoSpec, outOf, outputsOf, refsIn, textOf, uid, videoModeForCounts, videoModeMissingInput, VMODES, withGen, type GenKind, type GenOutput, type ImageParams, type InputRef, type ModelSpec, type TextParams, type VideoMode, type VideoParams } from "./model";
import type { CanvasStore } from "./store";
import { applyLayerAlphaToResult, applyLayerReshapeResult, layerMetaOf, splitPlaceholderOf, takeLayerWriteback } from "./layerGroup";
import { restoredNodeFromSnapshot, stopGate } from "./restore";
import { fixedSeedOf, randomSeedInt, reusedSeedOf, seedEligible, videoGenKey, videoParamKey, withVideoSeedMeta } from "./videoSeed";
import { batchOf, batchRows, channelIndexFromId, channelModesOf, CHANNEL_MODE_LABEL, ensureRowIds, groupInputs, groupNote, growRowsPrompt, inferChannelModesFromRows, keepMediaCells, mergeInputGroups, ownRefCount, padTableRows, parseListPlan, parseTableReply, perRowRowCount, plannedChannelMode, planPrompt, planTextOf, refOrderText, rowIdsOf, tableChannels, tableInputWarnings, trimTableRows, withStoryboardMedia, emptyRunHint, fillTargetOf, planRow, repairPrompt, rowHasFirst, rowsToRun, STORYBOARD_COLUMNS, tableAutoSize, tableGenKindOf, tableOf, tablePrompt, withBatch, withTable, type BatchJournal, type BatchRow, type ChannelMode, type FillTarget, type InputGroupPlan, type ListPlan, type TableChannel, type TableData } from "./table";
import { applyScriptBatchResult, isScriptNode, scriptOf, withScriptGenerator } from "./scriptGenerator";
import { downstreamGens, rowRequestKey } from "./tableWorkflow";
import { currentSafeBottomPx, reserveBottomBelowPanel, panelFootprintRightWorld, currentPanelWidthPx } from "./ui/panelReserve";

/* ---------- 请求组装 ---------- */
/**
 * 长图模型的 webpage 模式：参考图只能当角色图（style / subject 各 ≤1，上游字段 image_with_roles），
 * 不能走 image_urls。角色是用户在面板「角色图」里按节点指定的，没指定的图不发。
 */
export function webpageRoleMode(m: ModelSpec | undefined, p: unknown): boolean {
  if (!m || !(m.skill || []).some((item) => String(item).toLowerCase() === "webpage")) return false;
  return String((p as ImageParams | undefined)?.skill || "").toLowerCase() === "webpage";
}
export function rolesFor(kind: GenKind, p: unknown, m: ModelSpec | undefined, ins: ReturnType<typeof inputsOf>) {
  const roles = new Map<string, GenInput["role"]>(); const ignored = new Set<string>();
  const imgs = ins.filter((x) => x.node.kind === "image");
  const webpage = kind === "image" && webpageRoleMode(m, p);
  const pickedRoles = webpage ? ((p as ImageParams).refRoles || {}) : {};
  for (const x of ins) {
    if (x.node.kind === "text" || x.node.kind === "table") { roles.set(x.edge.id, "context"); continue; }
    if (kind === "image") {
      if (webpage) {
        const role = pickedRoles.style === x.node.id ? "style" : pickedRoles.subject === x.node.id ? "subject" : null;
        if (x.node.kind === "image" && role) roles.set(x.edge.id, role); else ignored.add(x.edge.id);
        continue;
      }
      if (x.node.kind !== "image" || !m?.i2i || imgs.indexOf(x) >= (m?.maxRefs ?? 0)) ignored.add(x.edge.id); else roles.set(x.edge.id, "reference"); continue;
    }
    if (kind === "text") { if (x.node.kind === "image" && m?.vision) roles.set(x.edge.id, "reference"); else ignored.add(x.edge.id); continue; }
    if (kind === "audio") { ignored.add(x.edge.id); continue; }
    const mode = (p as VideoParams).mode; const i = imgs.indexOf(x);
    // MJ 图生视频只收 1 张首帧、可选 1 张尾帧（上游只有 image_to_video，不看生成方式）：
    // 第 1 张 = 首帧、第 2 张 = 尾帧（caps 声明 supports_end_frame 时），其余忽略。
    const mjVideo = mjVideoSpec(m);
    if (x.node.kind === "image" && mjVideo) {
      const role: GenInput["role"] | null = i === 0 ? "first_frame" : i === 1 && mjVideo.supportsEndFrame ? "last_frame" : null;
      role ? roles.set(x.edge.id, role) : ignored.add(x.edge.id);
    } else if (x.node.kind === "image") {
      const r: GenInput["role"] | null = mode === "首帧" ? (i === 0 ? "first_frame" : null) : mode === "首尾帧" ? (i === 0 ? "first_frame" : i === 1 ? "last_frame" : null) : mode === "参考生视频" || mode === "视频编辑" || mode === "参考视频生视频" ? (i < (m?.maxRefs ?? 0) ? "reference" : null) : null;
      r ? roles.set(x.edge.id, r) : ignored.add(x.edge.id);
    } else if (x.node.kind === "video") {
      ["视频编辑", "视频延长", "参考视频生视频"].includes(mode) && ins.filter((y) => y.node.kind === "video")[0] === x ? roles.set(x.edge.id, mode === "参考视频生视频" ? "reference_video" : "source_video") : ignored.add(x.edge.id);
    } else if (x.node.kind === "audio") {
      ignored.add(x.edge.id); // 「数字人」已下线：音频输入不再分配 driving_audio 角色
    }
  }
  return { roles, ignored };
}
export const ROLE_LABEL: Record<GenInput["role"], string> = { reference: "参考", first_frame: "首帧", last_frame: "尾帧", source_video: "源视频", reference_video: "参考视频", driving_audio: "驱动音频", portrait: "人像", context: "上下文", style: "风格图", subject: "主体图" };

/** 把 @节点·段落 换成段落原文、@{节点} 换成「图1」/原文；没被引用的上游文本作为上下文附在后面 */
export function resolvePrompt(doc: CanvasDoc, node: CanvasNode, extra = "", sent?: SentRef[]): string {
  const all = inputsOf(doc, node.id); const g = genOf(node);
  const skip = unmentionedInputs(node, all); const ins = all.filter((x) => !skip.has(x.edge.id));
  const refs = refsIn(g.prompt, ins);
  let p = g.prompt;
  for (const r of refs.found) p = p.replace(new RegExp("@" + escapeRe(genOf(r.node).title) + "·" + r.key), `「${r.text}」`);
  const mm = resolveMentions(p, doc, sent || ins.filter((x) => isGenKind(x.node.kind) && x.node.kind !== "text").map((x) => ({ nodeId: x.node.id, kind: x.node.kind as GenKind })));
  p = applyElements(mm.text);
  if (node.kind === "text") return [p, extra].filter((s) => s.trim()).join("\n\n");
  const refNodes = new Set([...refs.found.map((r) => r.node.id), ...mm.usedText]);
  const ctx = ins.filter((x) => x.node.kind === "text" && !refNodes.has(x.node.id) && textOf(x.node).trim()).map((x) => textOf(x.node).trim());
  return [...ctx, p, extra].filter((s) => s.trim()).join("\n");
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** @本节点时取这张自我参考图的尺寸（当前结果优先，其次历史版本里同 URL 的那一版）；拿不到尺寸返回 null，交给上游兜底 */
function selfBoxOf(node: CanvasNode, src: string | null | undefined) {
  if (!src) return null;
  const cur = outOf(node);
  if (cur && (cur.url === src || cur.frame === src) && Number(cur.w) > 0 && Number(cur.h) > 0) return { url: src, w: Number(cur.w), h: Number(cur.h) };
  const hit = genOf(node).hist.find((h) => h.url === src || h.frame === src);
  return hit && Number(hit.w) > 0 && Number(hit.h) > 0 ? { url: src, w: Number(hit.w), h: Number(hit.h) } : null;
}

export function buildRequest(store: CanvasStore, node: CanvasNode, row?: BatchRow, flags?: { excludeSelfRefs?: boolean; selfSrcSeed?: string | null; selfSrcBox?: { w: number; h: number } | null; /** 画布助手「在这张基础上改」：后端写在标记里的参考图（data.agentRun.referenceImages / agentPendingReferenceImages） */ referenceImages?: string[] }): GenRequest | null {
  if (!isGenKind(node.kind)) return null;
  /** 这次生成是否剔除自产物（缺省 false = 既有行为：@ 本节点 / 自己的历史结果照常可以当参考） */
  const excludeSelf = flags?.excludeSelfRefs === true;
  const doc = store.state.doc; const m = store.modelOf(node); if (!m) return null;
  const g = genOf(node);
  const selfMentioned = (node.kind === "image" || node.kind === "video") && mentionedIds(g.prompt).has(node.id);
  const selfSeed = flags?.selfSrcSeed !== undefined ? flags.selfSrcSeed : selfSourceOf(node);
  const selfSeedBox = flags?.selfSrcBox !== undefined ? flags.selfSrcBox : null;
  const cur = outOf(node);
  const curUrl = cur ? (cur.url || (node.kind === "video" ? cur.frame : undefined)) : undefined;
  // 结果节点与来源节点之间的自动连线只表示「来源」，不作为参考图发送；改为沿用来源节点自己连的输入
  // （展开、去重、递归处理 sourceNodeId 链）。keepSourceInput 是真正要拿来源当输入的功能（出成片 / 重拍 / 视频延长）；
  // 提示词里显式 @ 了来源节点时也照旧发送（@ 的语义优先）。这类节点来源本身就是真实输入，不再额外自动加「本节点参考」。
  const sourceId = sourceIdOf(node);
  const keepSource = (node.data as { keepSourceInput?: unknown } | undefined)?.keepSourceInput === true
    || (!!sourceId && mentionedIds(g.prompt).has(sourceId));
  // 「自动带上的本节点参考」只认原始素材 / 改过提示词的当前这一版（mentions.autoSelfUrl）：
  // 模型生成的上一版结果不再自动当参考图，否则「再来一张 / 再做一张」会把上一版喂回去、越生成越像。
  // 表格批量（每行自带素材）照旧不带；agent 的 excludeSelfRefs（这次不用自己的产物）只留原始素材。
  const seedProvided = flags?.selfSrcSeed !== undefined && typeof selfSeed === "string" && !!selfSeed;
  const autoSeed = seedProvided ? selfSeed : (excludeSelf ? materialUrlOf(doc, node) : autoSelfUrl(store, node));
  const autoSelf = !selfMentioned && !row && !keepSource && (node.kind === "image" || node.kind === "video") && typeof autoSeed === "string" && !!autoSeed;
  const selfSend = selfMentioned || autoSelf;
  const selfSendUrl = selfMentioned ? selfSeed : (autoSelf ? autoSeed : null);
  // 表格的一行：时长 / 比例 / 首尾帧按行定（planRow），这一行自带图时生成节点自己连的图片不再发送；
  // 图片批量时生成节点自身连的图也会发送，必须先把名额留出来，否则「自身图 + 行素材」会超过模型 maxRefs。
  const plan = row ? planRow(node.kind, g.params, m, row, ownRefCount(doc, node.id, node.kind)) : null;
  let eff = plan ? plan.params : g.params;
  // 原图比例（自适应）单节点：量得到源图尺寸就写进这次请求的显式 WxH。
  // 不能只靠面板里的 useEffect 补 params.sourceSize —— 方案卡 / 助手自动运行、以及节点已经有结果不走面板时，
  // sourceSize 一直是空的，尺寸会掉回 1:1（node 上写着原图比例，出图却是方图）。
  if (!row && (node.kind === "image" || node.kind === "video") && isAdaptiveRatio((eff as { ratio?: string }).ratio)) {
    const adaptive = eff as { ratio?: string; size?: string; resolution?: string; sourceSize?: string };
    // @本节点优先：面板可能已经按上游第一张写过 sourceSize，这里要用本节点这张图重新覆盖；
    // 量不到源图（远程素材还没量过）时保留 params.sourceSize 原值，交给面板 / 后端兜底。
    const selfBox = selfSend ? (selfSeedBox ? { url: String(selfSendUrl || ""), ...selfSeedBox } : selfBoxOf(node, selfSendUrl)) : null;
    const tier = String(adaptive.resolution || adaptive.size || "1K");
    // 拿到真实源图就按它重算：节点上残留的旧 sourceSize（上一次 1:1 / 换了参考图）不能盖过这一版的实际参考图
    const box = selfBox || sourceBoxInDoc(doc, node, node.kind, { grouped: true });
    const explicit = box ? sourceSizeForTier(box, tier) : "";
    // 只记比例备忘，不再把档位换算成显式像素：图片请求按 resolution 档位字符串下发（见 novaiBackend 的 imageSize）
    if (explicit) eff = { ...(eff as Record<string, unknown>), sourceSize: explicit } as typeof eff;
  }
  // 原图比例（自适应）在批量行里拿不到源图：row.media 的图不是节点 doc 输入，wantedRatio 只能看出 1:1。
  // 这里按「这一行第一张图的真实像素」算显式 WxH（再回落生成节点自己的上游图），写进该行 params.sourceSize/size。
  // 只修图片批量：视频 batch 的行为保持不变（显式比例、视频原图比例路径都不动）
  if (row && node.kind === "image" && isAdaptiveRatio((eff as { ratio?: string }).ratio)) {
    const tier = String((eff as { resolution?: string }).resolution || "1K");
    const sized = (row.media || []).map((item) => {
      if (item.kind !== "image") return item;
      const up = store.node(item.nodeId); const out = up ? outOf(up) : null;
      return { ...item, w: out?.w, h: out?.h };
    });
    let explicit = batchSourceSize(sized, tier);
    if (!explicit) {
      const box = sourceBoxInDoc(doc, node, node.kind, { grouped: true });
      explicit = box ? sourceSizeForTier(box, tier) : "";
    }
    if (explicit) eff = { ...(eff as Record<string, unknown>), sourceSize: explicit } as typeof eff;
  }
  const allIns = inputsOf(doc, node.id);
  const skip = unmentionedInputs(node, allIns);
  const directIns = allIns.filter((x) => x.node.kind !== "table" && !skip.has(x.edge.id) && !(plan?.ownImages && x.node.kind === "image"));
  const expanded0 = node.kind === "text" ? directIns : expandGroupInputs(doc, directIns);
  const expandedIns = sourceId && !keepSource ? replaceSourceInput(doc, expanded0, sourceId) : expanded0;
  const expandedSkip = unmentionedInputs(node, expandedIns, allIns);
  // 标了 excludeSelfRefs：分组展开出来的自己 / 由它生成的结果节点都不进参考图；上游连线和用户手加的引用照旧
  const ins = filterSelfRefs(expandedIns.filter((x) => !expandedSkip.has(x.edge.id)), node.id, excludeSelf);
  // 来源连线被剔除后，依赖视频 / 音频输入的视频方式就落空了：按 autoVideoMode 的同一条 want 规则，
  // 用剩下的有效输入重选一个模型支持的方式（只在这次请求里生效；runNode 新建结果节点时会跟着 madeResult 写回）。
  // 有对应输入时不动，用户显式选的方式照原样。
  if (node.kind === "video") {
    // 「@ 本节点 / 带原始素材」那条自我参考本身也是一段视频输入（按 source_video / reference_video 发），要算进有效输入
    const selfVid = selfSend && typeof selfSendUrl === "string" && !!selfSendUrl ? 1 : 0;
    const counts = {
      images: ins.filter((x) => x.node.kind === "image").length,
      videos: ins.filter((x) => x.node.kind === "video").length + selfVid,
      audios: ins.filter((x) => x.node.kind === "audio").length,
    };
    if (videoModeMissingInput((eff as VideoParams).mode, counts)) {
      const next = videoModeForCounts(m.modes, counts);
      if (next) eff = { ...(eff as VideoParams), mode: next };
    }
  }
  const { roles, ignored } = rolesFor(node.kind, eff, m, ins);
  const inputs: GenInput[] = ins.filter((x) => !ignored.has(x.edge.id)).map((x) => ({ nodeId: x.node.id, title: genOf(x.node).title, kind: x.node.kind as GenKind, order: x.order + 1, role: roles.get(x.edge.id) || "context", url: outOf(x.node)?.url || (x.node.kind === "video" ? outOf(x.node)?.frame : undefined), text: x.node.kind === "text" ? textOf(x.node) : undefined }));
  if (plan) plan.inputs.forEach((ri) => { if (!inputs.some((i) => i.nodeId === ri.nodeId)) inputs.push({ ...ri, order: inputs.length + 1 }); });
  // 元素（@名字）：参考图按模型剩余的参考名额加进来
  inputs.push(...elementInputs(g.prompt, node.kind, m, eff, inputs));
  // 画布助手「在这张基础上改」：后端写在 data.agentRun.referenceImages / agentPendingReferenceImages 里的参考图，
  // 按剩余参考名额加进请求（和元素图同一条路：受模型 maxRefs 限制、去重）
  inputs.push(...referenceInputs(flags?.referenceImages, node.kind, m, eff, inputs));
  // @本节点：提示词里 @ 到自己、且这一版有可用的自我参考源时，把那张图加在末尾（self 没有连线，直接 push）。
  // 源图取值见 selfSourceOf：这一版 meta.selfSrc 优先（null = 生成这一版时就没发，重新生成也不补上一版结果），
  // 旧数据没有记录才走原来的回退。实际发出去的是哪张（没有就是 null）随请求带给写回，写回时原样记到新版本上——
  // 不再事后从节点当前结果推算，否则「第一版是生成图」的节点会在第二轮把自己的结果记成源图、从此永远喂回上一版。
  // 标了 excludeSelfRefs：仍然发送「更早的源图」（meta.selfSrc 记录的那张 / 上传原图），
  // 只剔除节点当前这一版结果、由它生成的结果节点、分组展开出的自己（输入层已经剔过）。
  let selfSrc: string | null = null;
  // 标了 excludeSelfRefs 只剔当前这一版结果：selfSourceOf 返回的就是这一版自己时才不发（更早的源图照发）
  if (selfSend && typeof selfSendUrl === "string" && selfSendUrl && (!excludeSelf || selfSendUrl !== curUrl)) {
    // 上游里已经有同一张图：去重，保留本节点这张作为第一参考
    for (let i = inputs.length - 1; i >= 0; i--) if (inputs[i].url && inputs[i].url === selfSendUrl) inputs.splice(i, 1);
    const role = selfInputRole(node.kind, eff, m, inputs.filter((x) => x.kind === "image").length);
    if (role) {
      inputs.unshift({ nodeId: node.id, title: genOf(node).title, kind: node.kind as GenKind, order: 1, role, url: selfSendUrl });
      inputs.forEach((x, i) => { x.order = i + 1; });
      selfSrc = selfSendUrl;
    }
  }
  const vm = node.kind === "video" ? (eff as VideoParams).mode : undefined;
  // 草稿模式：按模型最低清晰度出片（发出去的就是这个清晰度）
  const params = node.kind === "video" && draftActive(eff as VideoParams, m) ? { ...(eff as VideoParams), res: draftRes(eff as VideoParams, m) } : eff;
  // 表格行：按**最终真的发送的 inputs 顺序**（含生成节点自身连的图 / 元素图）编号，
  // 不能从行素材第 1 张开始数，否则模型按「图 N」会拿错图。
  const rowRefOrder = row ? refOrderText(inputs) : "";
  // 普通图片生图：后端按 inputs 里「kind=image 且带 url」的顺序发 reference_images，
  // 光说「图 N」模型不知道第 N 张是哪张，所以把清单放到提示词最前面；表格行已经在上面加过，别叠两遍。
  const refOrder = !row && node.kind === "image" ? refOrderText(inputs.filter((x) => x.kind === "image" && x.url)) : "";
  const extra = [row?.text || "", rowRefOrder].filter((s) => s.trim()).join("\n\n");
  const resolved = resolvePrompt(doc, node, extra, inputs.filter((x) => x.kind !== "text").map((x) => ({ nodeId: x.nodeId, kind: x.kind, role: x.role })));
  return { canvasId: store.state.canvasId, nodeId: node.id, kind: node.kind, model: m, prompt: g.prompt, resolvedPrompt: [refOrder, resolved].filter((s) => s.trim()).join("\n\n"), params, inputs, selfSrc, ...(vm ? { videoMode: { name: vm, api: VMODES[vm].api } } : {}) };
}

/**
 * @本节点时这条结果用什么角色发送：图片要模型支持图生图、且还有参考图名额 → reference；
 * 视频看生成方式（参考视频生视频 → reference_video，视频编辑 / 视频延长 → source_video）。
 * 模型不接受时返回 null：不发送、不伪造，面板仍按「没被引用」显示标题。
 */
export function selfInputRole(kind: GenKind, eff: unknown, m: ModelSpec, imageCount: number): GenInput["role"] | null {
  if (kind === "image") return m.i2i && imageCount < (m.maxRefs ?? 0) ? "reference" : null;
  if (kind === "video") {
    const mode = (eff as VideoParams).mode;
    if (mode === "参考视频生视频") return "reference_video";
    if (mode === "视频编辑" || mode === "视频延长") return "source_video";
  }
  return null;
}

/**
 * 自动种子匹配的候选版本：「被点的节点 + 它的结果节点」里的全部历史版本。
 * 必须在新建 / 切换结果节点之前取（快照），否则刚切换的节点会混进来。
 */
function seedVersionsOf(store: CanvasStore, clickedId: string): GenOutput[] {
  const doc = store.state.doc;
  const clicked = doc.nodes.find((n) => n.id === clickedId);
  const out: GenOutput[] = clicked && isGenKind(clicked.kind) ? [...genOf(clicked).hist] : [];
  for (const n of doc.nodes) {
    if (n.id === clickedId || !isGenKind(n.kind)) continue;
    if ((n.data as { sourceNodeId?: unknown } | undefined)?.sourceNodeId !== clickedId) continue;
    // 结果节点和来源之间必须还有那条表示来源的连线（同 runNode 找同比例结果节点的口径）
    if (clicked && clicked.kind !== "text" && !doc.edges.some((e) => e.from === clickedId && e.to === n.id)) continue;
    out.push(...genOf(n).hist);
  }
  return out;
}

/** 表格批量生成出来的「行节点」上冻结的请求快照（data.frozen）：记录这一行绑定了哪些输入 */
const frozenOf = (node: CanvasNode) => (node.data as { frozen?: GenRequest } | undefined)?.frozen;

/**
 * 节点这次真正要发的请求（实际发送用它）。
 * 行节点带 frozen 时只沿用它的**输入快照**（这一行的表格素材行），提示词 / 参数 / 模型一律取节点当前值——
 * 否则用户改了提示词再点生成，发出去的还是上一次的旧请求。
 */
export function requestForNode(store: CanvasStore, node: CanvasNode, row?: BatchRow, flags?: { excludeSelfRefs?: boolean; selfSrcSeed?: string | null; selfSrcBox?: { w: number; h: number } | null; referenceImages?: string[] }): GenRequest | null {
  const frozen = frozenOf(node);
  if (!frozen) return buildRequest(store, node, row, flags);
  const g = genOf(node); const m = store.modelOf(node); if (!m) return null;
  const sent: SentRef[] = frozen.inputs.filter((x) => x.kind !== "text").map((x) => ({ nodeId: x.nodeId, kind: x.kind, role: x.role }));
  const mm = resolveMentions(g.prompt, store.state.doc, sent);
  const ctx = frozen.inputs.filter((x) => x.kind === "text" && (x.text || "").trim() && !mm.usedText.has(x.nodeId)).map((x) => x.text!.trim());
  const rowText = String((node.data as { rowText?: string } | undefined)?.rowText || "").trim();
  const vm = node.kind === "video" ? (g.params as VideoParams).mode : undefined;
  const params = node.kind === "video" && draftActive(g.params as VideoParams, m) ? { ...(g.params as VideoParams), res: draftRes(g.params as VideoParams, m) } : g.params;
  // 表格行节点：frozen 里记着这一行发送的输入，重新生成时清单照样附上
  const refOrder = (node.data as { tableRow?: unknown } | undefined)?.tableRow != null ? refOrderText(frozen.inputs) : "";
  return { ...frozen, nodeId: node.id, model: m, prompt: g.prompt, params, resolvedPrompt: [...ctx, applyElements(mm.text), rowText, refOrder].filter((s) => s.trim()).join("\n"), ...(vm ? { videoMode: { name: vm, api: VMODES[vm].api } } : {}) };
}

/** 历史记录里留的结果（不带版本元数据） */
const runOut = (o?: GenOutput | null) => (o ? { url: o.url, frame: o.frame, text: o.text, w: o.w, h: o.h, dur: o.dur } : undefined);

/* ---------- 放置 ---------- */
/** 在 n 正下方找一块不和别的节点重叠的位置 */
export function freeSpotBelow(doc: CanvasDoc, n: CanvasNode, w = n.w, h = n.h, minY?: number) {
  const x = n.x; let y = Math.max(n.y + 24 + n.h + 56, minY ?? n.y + 24 + n.h + 56);
  const hit = (yy: number) => doc.nodes.some((o) => o !== n && o.x < x + w + 20 && o.x + o.w + 20 > x && o.y < yy + h + 44 && o.y + o.h + 44 > yy);
  for (let i = 0; i < 20 && hit(y); i++) y += 60;
  return { x, y };
}

/**
 * 新生成的图片 / 视频结果首次自动放置：为来源节点下方展开的浮动编辑器预留空间。
 * 面板宽度是 CSS px，按当前缩放换算成世界坐标，优先沿用右侧结果列但整列放在面板右边界 + 安全间距之外；
 * 同一行时既不会压住展开面板，结果也仍在首屏可见。只在创建新结果时调用，不移动任何已有节点。
 */
export function panelRightOfNode(store: CanvasStore, n: CanvasNode): number | undefined {
  if (n.kind !== "image" && n.kind !== "video") return undefined;
  if (typeof document === "undefined" || typeof window === "undefined") return undefined;
  const root = document.querySelector(".cn-root");
  const v = store.state.view;
  return panelFootprintRightWorld({
    node: { x: n.x, y: n.y, w: n.w, h: n.h },
    view: { k: v.k },
    panelWidthPx: currentPanelWidthPx(root),
  });
}
/** 兼容旧名：同时返回安全底边信息（新增自动排布主用 panelRightOfNode；保留供测试/调用方） */
export function panelReserveBottomOf(store: CanvasStore, n: CanvasNode): number | undefined {
  if (n.kind !== "image" && n.kind !== "video") return undefined;
  if (typeof document === "undefined" || typeof window === "undefined") return undefined;
  const root = document.querySelector(".cn-root");
  const stageTop = document.getElementById("stage")?.getBoundingClientRect().top || 0;
  const v = store.state.view;
  return reserveBottomBelowPanel({ node: { x: n.x, y: n.y, w: n.w, h: n.h }, view: { k: v.k, x: v.x, y: v.y }, stageTop, safeBottomPx: currentSafeBottomPx(root) });
}
/**
 * n 右侧 120px 起找空位（顶边对齐）；被占就推到这一批占位节点里最靠右的右边，最多推 12 次，
 * 整排都占着再掉回自由下方——重复点生成时按「一排接一排」铺开，不往正下方叠。
 */
export function freeSpotRight(doc: CanvasDoc, n: CanvasNode, w = n.w, h = n.h, opts: { minY?: number; minX?: number } = {}) {
  let x = Math.max(n.x + n.w + 120, opts.minX ?? -Infinity);
  // 新生成结果：优先仍放右侧结果列，但整列落在来源节点下方展开面板的右边界 + 安全间距之外；避开所有已有节点
  const y = Math.max(n.y, opts.minY ?? n.y);
  const blockers = (xx: number) => doc.nodes.filter((o) => o !== n && o.x < xx + w + 20 && o.x + o.w + 20 > xx && o.y < y + h + 20 && o.y + o.h + 20 > y);
  for (let i = 0; i < 12; i++) {
    const blocked = blockers(x);
    if (!blocked.length) return { x, y };
    x = Math.max(...blocked.map((o) => o.x + o.w + 120));
  }
  // 右侧整排都占着：沿同一列往下找空位，不压已有节点
  let yy = y;
  const hitY = (v: number) => doc.nodes.some((o) => o !== n && o.x < x + w + 20 && o.x + o.w + 20 > x && o.y < v + h + 20 && o.y + o.h + 20 > v);
  for (let i = 0; i < 30 && hitY(yy); i++) yy = Math.max(...doc.nodes.filter((o) => o !== n && o.x < x + w + 20 && o.x + o.w + 20 > x && o.y < yy + h + 20 && o.y + o.h + 20 > yy).map((o) => o.y + o.h + 24)) + 20;
  if (!hitY(yy)) return { x, y: yy };
  return freeSpotBelow(doc, n, w, h, y);
}
/** 源节点右侧 120px；已有下游时往下避让（DX OS l6） */
export function spotRightOf(doc: CanvasDoc, src: CanvasNode, h: number) {
  const outs = outputsOf(doc, src.id);
  const y = Math.max(src.y + src.h / 2 - h / 2, ...outs.map((o) => o.y + o.h + 24 + 42));
  return { x: src.x + src.w + 120, y };
}

/* ---------- 单节点 ---------- */
export type RunOpts = {
  chain?: boolean;
  inPlace?: boolean;
  /** 这次生成剔除节点自己的产物（后端 agentRun.excludeSelfRefs / agentPendingExcludeSelfRefs 标记；手动重跑不传 = 保持原有行为） */
  excludeSelfRefs?: boolean;
  /** 画布助手「在这张基础上改」：后端写在 data.agentRun.referenceImages / data.agentPendingReferenceImages 里的参考图 */
  referenceImages?: string[];
  /** 表格批量：整表已全部跑完时允许直接重跑（确认过的那一次才传），不传则先弹确认 */
  allowFullRerun?: boolean;
  /** 表格批量：只跑这些稳定身份的行（脚本镜头 shotId / 通用表 rowId，缺省 row:行号）；用于单镜重跑 / 只重试失败项 */
  onlyKeys?: string[];
};

export async function runNode(store: CanvasStore, id: string, opts: RunOpts = {}): Promise<boolean> {
  let node = store.node(id); if (!node || !isGenKind(node.kind)) return false;
  if (store.state.runtime[id]) return false;
  const doc = store.state.doc;
  if (!store.backend.available()) { store.toast("未连接桌面后端，无法生成"); return false; }
  const cloudBlock = cloudGenerationBlockReason(getCloudAccount());
  if (cloudBlock) { store.toast(cloudBlock); return false; }
  const m = store.modelOf(node);
  if (!m) { store.toast(`还没有可用的${node.kind === "text" ? "文本" : node.kind === "image" ? "图片" : node.kind === "video" ? "视频" : "音频"}模型，请在设置 › 模型里添加`); return false; }
  const g = genOf(node);
  /** 后端标记（agentRun.excludeSelfRefs / agentPendingExcludeSelfRefs）：这次生成不拿自己的产物当参考图 */
  const excludeSelfRefs = opts.excludeSelfRefs === true || excludeSelfRefsFlag(node.data);
  // 文本节点出表
  if (node.kind === "text" && ((g.params as TextParams).output === "table" || (g.params as TextParams).output === "storyboard")) return runTextToTable(store, id);
  // 上游有表格 → 逐行批量（只有显式确认过的重跑才带 allowFullRerun / onlyKeys）
  if (inputsOf(doc, id).some((x) => x.node.kind === "table") && !opts.inPlace) return runTableBatch(store, id, opts);
  // 节点上还记着一个没写完的后端任务（离开画布后回来点生成）：先接上它，别重复建任务再扣一次费
  if (genOf(node).taskId && await adoptPendingTask(store, node)) return false;
  const frozen = frozenOf(node);
  const allIns = inputsOf(doc, id);
  const skipIns = unmentionedInputs(node, allIns);
  const expandedIns = expandGroupInputs(doc, allIns.filter((x) => x.node.kind !== "table" && !skipIns.has(x.edge.id)));
  const expandedSkip = unmentionedInputs(node, expandedIns, allIns);
  const ins = expandedIns.filter((x) => !expandedSkip.has(x.edge.id));
  const notReady = frozen ? [] : ins.filter((x) => isGenKind(x.node.kind) && !outOf(x.node) && !store.state.runtime[x.node.id]);
  if (notReady.length && !opts.chain) { store.toast(`上游「${genOf(notReady[0].node).title}」还没有结果。右键选「运行到此（含上游）」可以一起跑`); return false; }
  if (!frozen && !g.prompt.trim() && !ins.length && !(node.kind === "text" && g.manual)) {
    // 连了输入却一个都不发（提示词里只 @ 了别人 / 全被引用模式挡掉）：说清楚是「没引用」，别说成没连
    store.toast(allIns.length
      ? `已连接的 ${allIns.length} 个输入都没在提示词里 @ 引用，这次不会发送。点面板里的「全部引用」，或把提示词里的 @ 删掉`
      : "先写一句提示词，或者连一个上游节点");
    return false;
  }
  // 首次触发人物形象替换时先弹一次使用协议（签署一次后永久免弹；放新建结果节点前，取消不留空节点）
  if (node.kind === "image" && !opts.chain && store.backend.kind === "bridge") {
    const previewReq = requestForNode(store, node, undefined, { excludeSelfRefs, ...(opts.referenceImages?.length ? { referenceImages: opts.referenceImages } : {}) });
    if (previewReq && !(await ensurePortraitAckBeforeRun(previewReq.resolvedPrompt))) return false;
  }
  // 自动种子的候选版本快照：必须在下面「切到已有结果节点 / 新建结果节点」之前取
  const seedVersions = seedVersionsOf(store, id);
  const seedCurrent = outOf(node);
  let selfSrcSeed: string | null | undefined; let selfSrcBox: { w: number; h: number } | null | undefined; let madeResult = false;
  // 已有结果：默认先找「由它生成的结果节点」（data.sourceNodeId），有就在它上面覆盖生成；
  // 还没有就新建一个结果节点（原名 · N）。节点自己就是结果节点时原地覆盖，避免无限往下套娃。
  // 换比例后不覆盖旧比例的结果节点：按 data.sourceNodeId + 同比例找，找不到就新建一个本次比例的节点。
  // chain / inPlace / autorun（Agent）保持原地追加版本，不新建。
  if (outOf(node) && !opts.chain && !opts.inPlace && !(node.kind === "text" && g.manual)) {
    const sourceId = (node.data as { sourceNodeId?: unknown } | undefined)?.sourceNodeId;
    if (typeof sourceId !== "string" || !sourceId) {
      const srcId = node.id;
      const want = ratioOf((g.params as { ratio?: string }).ratio);
      // 源→结果的那条边被删掉后就不再认这个结果节点（文本节点没有这条边，维持原逻辑）
      const needEdge = node.kind !== "text";
      const links = store.state.doc.edges;
      const results = store.state.doc.nodes.filter((n) => {
        if ((n.data as { sourceNodeId?: unknown } | undefined)?.sourceNodeId !== srcId) return false;
        return !needEdge || links.some((e) => e.from === srcId && e.to === n.id);
      });
      const result = want == null ? results[0] : results.find((n) => {
        const r = ratioOf((genOf(n).params as { ratio?: string }).ratio) ?? (n.w / Math.max(1, n.h));
        return Math.abs(r - want) <= Math.max(r, want) * 0.02;
      });
      if (result) {
        if (store.state.runtime[result.id]) return false;
        // 切到同比例的结果节点前，把原节点当前的提示词 / 参数 / 引用模式同步过去再组请求（图片 / 视频同一段）。
        // 结果节点自己的历史版本保留，照旧在后面追加。
        const src = node; const srcGen = genOf(src);
        const hasSelfMention = mentionedIds(srcGen.prompt).has(src.id);
        const cur = outOf(src);
        // 参考图按原节点算（同新建分支的 selfSrcSeed）：同步新提示词后结果节点的 autoSelfUrl
        // 会判成「提示词改过」而把它自己的上一版当参考带进去，那是错的。
        const seed = hasSelfMention ? selfSourceOf(src) : autoSelfUrl(store, src);
        const seedBox = selfBoxOf(src, seed) || (cur && Number(cur.w) > 0 && Number(cur.h) > 0 ? { w: Number(cur.w), h: Number(cur.h) } : null);
        store.patchGen(result.id, { prompt: srcGen.prompt, params: JSON.parse(JSON.stringify(srcGen.params)), refMode: srcGen.refMode }, { history: false });
        node = store.node(result.id)!; id = result.id;
        if (hasSelfMention) {
          // 原节点提示词 @ 了它自己：结果节点里这个 @ 指的是上游（原节点），原样保留；
          // 只剩这一个 @ 时去掉引用模式，其它已连接的上游照旧全部发送（同新建分支）。
          const others = mentionedIds(srcGen.prompt); others.delete(src.id);
          if (!others.size && genOf(node).refMode) { store.patchGen(id, { refMode: undefined }, { history: false }); node = store.node(id)!; }
        } else {
          selfSrcSeed = seed;
          selfSrcBox = seedBox;
        }
      } else {
        // 用户把节点拖大后再生成：新结果节点沿用当前宽度，只按比例改高（不缩回 360×640 的默认盒）
        const box = want ? refitNodeBox(node, want, 1) : null;
        const from = node.id;
        const hasSelfMention = mentionedIds(genOf(node).prompt).has(from);
        const cur = outOf(node);
        // @本节点用这一版记录的源图；其余按「只带原始素材」：模型生成的上一版结果不再当 seed，
        // 只有提示词相对出这一版改过时才带当前结果（mentions.autoSelfUrl 的同一套规则）
        const seed = hasSelfMention ? selfSourceOf(node) : autoSelfUrl(store, node);
        const seedBox = selfBoxOf(node, seed) || (cur && Number(cur.w) > 0 && Number(cur.h) > 0 ? { w: Number(cur.w), h: Number(cur.h) } : null);
        const srcTitle = genOf(node).title;
        node = regenAsNew(store, node, box ? { w: box.w, h: box.h } : undefined, { linkSelf: false, quiet: true }); id = node.id;
        // 源节点 → 结果节点补一条连线：画布上看得到上游，下次生成也靠这条边找回这个结果节点。
        // 文本节点不连（文本本身是提示词，连过去只会变成上下文）；表格冻结行不连（这条边不会进请求）。
        const linked = node.kind !== "text" && !frozenOf(store.node(from)!);
        if (linked && !store.state.doc.edges.some((e) => e.from === from && e.to === id)) {
          store.addNodes([], [{ id: uid("e"), from, to: id }], { history: false });
          // 只有来源视频真的会作为输入发送（提示词 @ 了来源节点，或 keepSourceInput）才切生成方式；
          // 否则保留用户选的方式 —— 不能把「参考生视频」第二次悄悄改成首帧 / 首尾帧。
          const keepsSourceInput = (node.data as { keepSourceInput?: unknown } | undefined)?.keepSourceInput === true;
          if (node.kind === "video" && (hasSelfMention || keepsSourceInput)) preferSourceVideoMode(store, id);
          node = store.node(id)!;
        }
        store.toast(linked ? `已在右边新建「${genOf(node).title}」重新生成，并把「${srcTitle}」连成它的上游，原结果保留` : `已在右边新建「${genOf(node).title}」重新生成，原结果保留`);
        if (hasSelfMention && linked) {
          // 源节点现在是结果节点的上游：提示词里的 @源节点 原样保留，在新节点里显示成「@上游」胶囊，
          // 请求里也按上游输入发出它的图（不再改写成 @本节点）。原来只 @ 了它自己时，按「本节点不算引用」的旧语义
          // 其它已连接的上游照旧全部发送：去掉引用模式，免得这次 @ 了上游反而把别的输入挡掉。
          const others = mentionedIds(genOf(node).prompt); others.delete(from);
          if (!others.size && genOf(node).refMode) { store.patchGen(id, { refMode: undefined }, { history: false }); node = store.node(id)!; }
        } else {
          if (hasSelfMention) {
            const prompt = remapMention(genOf(node).prompt, from, id);
            store.patchGen(id, { prompt }, { history: false });
            node = store.node(id)!;
          }
          selfSrcSeed = seed;
          selfSrcBox = seedBox;
        }
        madeResult = true;
      }
    }
  }
  const req = requestForNode(store, node, undefined, { excludeSelfRefs, ...(selfSrcSeed !== undefined ? { selfSrcSeed } : {}), ...(selfSrcBox !== undefined ? { selfSrcBox } : {}), ...(opts.referenceImages?.length ? { referenceImages: opts.referenceImages } : {}) });
  if (!req) return false;
  // 新建结果节点时把这次请求实际用的 params（含原图比例 sourceSize）写回，和源节点面板最终值一致
  if (madeResult) { store.patchGen(node.id, { params: JSON.parse(JSON.stringify(req.params)) }, { history: false }); node = store.node(node.id)!; }
  // 自动种子：caps.seed 为真的视频模型、用户没填固定种子时，由客户端挑一个真发出去（不写回 params.seed）。
  // 先看「被点节点 + 它的结果节点」里有没有同 genKey 的版本：有同 paramKey 的（同参数再抽）→ 新种子；
  // 没有同 paramKey 的（只改比例 / 时长）→ 沿用被点节点当前版本的种子，它不匹配时用最近的匹配版本。
  if (seedEligible(req) && fixedSeedOf(req) === undefined && req.autoSeed === undefined) {
    const genKey = videoGenKey(req), paramKey = videoParamKey(req);
    const reused = reusedSeedOf(seedVersions, seedCurrent, genKey, paramKey);
    req.autoSeed = reused !== null ? reused : randomSeedInt();
  }
  return execute(store, node, req);
}

/** 执行一次请求并写回（单节点 / 批量行共用） */
async function execute(store: CanvasStore, node: CanvasNode, req: GenRequest, label?: string,
  opts: { onStart?: (taskId: string) => void } = {}): Promise<boolean> {
  const id = node.id; const abort = new AbortController(); const t0 = performance.now();
  // 表格批量行由 journal 续跑，不把 taskId 记到行节点上（否则回来接结果和 journal 会各写一遍）
  const batchRow = !!(node.data as { batchOf?: unknown } | undefined)?.batchOf;
  store.patchGen(id, { err: undefined, errCode: undefined });
  // 生成中的占位（加载动效）先按面板选的比例摆好，不要等结果回来才变形；没选比例 / 拿不到原图尺寸的保持原样
  // 原图比例（自适应）也要能摆正：按 params.sourceSize 的显式 WxH，或直接按源图真实像素
  // 用共享的最大盒等比缩放：9:16 这种高比例不会被单边夹扁
  const want = wantedRatio(store.state.doc, node, node.kind as GenKind, req.params);
  // 占位也按节点当前尺寸摆正：用户拖大的节点不能在点生成的一瞬间被缩回默认最大盒
  const wantBox = want && (node.kind === "image" || node.kind === "video") ? refitNodeBox(node, want, 1) : null;
  if (wantBox) store.updateNode(id, (n) => ({ ...n, w: wantBox.w, h: wantBox.h }));
  store.setRun(id, { status: "running", progress: .02, abort, startedAt: Date.now() });
  // 表格批量等其它入口不走 runNode 的种子选择：这里兜底给 seed 能力模型一个随机种子（同样不写回 params.seed）
  if (seedEligible(req) && fixedSeedOf(req) === undefined && req.autoSeed === undefined) req.autoSeed = randomSeedInt();
  try {
    const res = await store.backend.generate(req, (e) => {
      if (e.type === "progress") store.patchRun(id, { progress: clamp(e.progress, .02, 1) });
      else if (e.type === "provider") store.patchRun(id, { submitted: e.submitted !== false });
      else if (e.type === "started") {
        store.patchRun(id, { runId: e.runId });
        // 任务 id 落进文档：离开画布 / 切到别的画布后回来靠它接上（完成 / 失败后清掉）
        if (e.runId && !batchRow) store.patchGen(id, { taskId: e.runId });
        // 表格批量行不把 taskId 记在节点上，但要交给批量 journal（每行出问题能定位到具体任务）
        if (e.runId && batchRow) opts.onStart?.(e.runId);
        // 点停止时任务 id 还没回来（刚发出请求）：拿到 id 立刻补一次取消，别让已经在排队的任务白扣钱
        if (e.runId && abort.signal.aborted) void store.backend.cancelTask?.(e.runId).catch(() => undefined);
      } else if (e.type === "text") store.patchRun(id, { stream: e.text });
      else if (e.type === "preview") store.patchRun(id, { previewUrl: e.url, previewExpiresAt: e.expiresAt });
      else if (e.type === "stage") store.patchRun(id, { label: e.label, ...(typeof e.progress === "number" ? { stageProgress: e.progress } : {}) });
    }, abort.signal);
    // 生成期间节点被删除 / 撤销掉：结果无处可写，按「已停止」记录，不当成报错
    if (!store.node(id)) throw new GenError("STOPPED", "节点已被删除或撤销，生成结果未写回");
    const isDraft = req.kind === "video" && !!(req.params as VideoParams).draft;
    // 每一版 meta 记 seed / genKey / paramKey（次数 > 1 时每条各自 meta.seed 由后端写好，这里不覆盖）
    const measured = await applyRunResult(store, id, req.kind, withVideoSeedMeta(req, res.outputs), { draft: isDraft, selfSrc: req.selfSrc, prompt: req.prompt });
    store.patchGen(id, { taskId: undefined });
    store.setRun(id, null);
    const cur = store.node(id)!;
    store.logRun({ node: id, title: label || genOf(cur).title, type: cur.kind as GenKind, model: req.model.name, status: "done", secs: Math.round((performance.now() - t0) / 1000), thumb: outOf(cur)?.url && cur.kind === "image" ? outOf(cur)!.url : outOf(cur)?.frame, out: runOut(outOf(cur)), prompt: plainPrompt(req.prompt, store.state.doc) });
    return true;
  } catch (err) {
    store.setRun(id, null);
    const stopped = err instanceof GenError && err.code === "STOPPED";
    // 主行只写人话；原始码留给 gen.errCode（弹层里以「代码：…」展示，便于排查）
    const { err: msg, errCode } = nodeError(err);
    // 只有任务真的结束（失败 / 用户停止）才清 taskId；网络抖动 / 超时留着，下次进画布还能接上
    if (store.node(id)) {
      const patch: { err?: string; errCode?: string; taskId?: string } = {};
      if (!stopped) { patch.err = msg; patch.errCode = errCode; }
      if (stopped || errCode === "FAILED") patch.taskId = undefined;
      if (Object.keys(patch).length) store.patchGen(id, patch);
    }
    store.logRun({ node: id, title: label || genOf(node).title, type: node.kind as GenKind, model: req.model.name, status: stopped ? "stopped" : "error", secs: Math.round((performance.now() - t0) / 1000), error: errCode ? errCode + " " + msg : msg });
    if (errCode === "HTTP_402" && msg) store.toast(msg);
    return false;
  } finally {
    void refreshCloudAccount().then(() => notifyParentCloudUpdated());
  }
}

/** 结果的写回（首次生成 / 回到画布续跑共用）：落资源库 → 量真实尺寸 → 追加版本 */
async function applyRunResult(store: CanvasStore, id: string, kind: GenKind, outputs: GenOutput[], opts: { draft?: boolean; /** 这次请求实际发出去的自我参考图（字符串 / 明确没有 = null）；缺失 = 旧请求快照，不写记录 */ selfSrc?: string | null; /** 出这一版时用的提示词：下次按它判断「提示词改没改」（决定还带不带当前这一版当参考） */ prompt?: string } = {}): Promise<GenOutput[]> {
  if (!store.node(id)) throw new GenError("STOPPED", "节点已被删除或撤销，生成结果未写回");
  const before = store.node(id)!;
  // 新版本记下这次请求实际发出去的「@ 本节点」源图（null = 没发），下次重新生成优先读它，
  // 不拿这一版的结果再喂回去。旧请求快照没有这个字段时不写，读取时按旧数据回退。
  const selfSrc = kind === "image" || kind === "video" ? opts.selfSrc : undefined;
  // 同时记下出这一版时的提示词（meta.prompt）：同提示词重复生成不再带这一版；改过提示词才把这一版当第一参考。
  const prompt = typeof opts.prompt === "string" ? opts.prompt : undefined;
  const outs = (await persistOutputs(store, outputs, genOf(before).title)).map((o) => (opts.draft ? { ...o, draft: true } : o))
    .map((o) => (selfSrc !== undefined || prompt !== undefined ? { ...o, meta: { ...o.meta, ...(selfSrc !== undefined ? { selfSrc } : {}), ...(prompt !== undefined ? { prompt } : {}) } } : o));
  if (!store.node(id)) throw new GenError("STOPPED", "节点已被删除或撤销，生成结果未写回");
  // 后端没返回像素宽高时用真实文件兜底（失败 / 超时都只是原样返回，不阻塞写回）
  const measured = await Promise.all(outs.map((o) => measureOutput(store, kind, o)));
  applyOutputs(store, id, measured);
  // 图层组里的图片层按这次写回的类别落位：扩图 / 重新抠图 / 替换（reshape）用结果自己的尺寸和 alpha 重算 bbox，
  // 其余（keep：无损改图 / 局部重绘 / 重新生成，以及没打标记的老路径）仍按旧 alpha 裁回原 bbox。
  const writeback = takeLayerWriteback(id);
  const applied = (store.node(id) ? outOf(store.node(id)!) : null) || measured[measured.length - 1];
  if (kind === "image" && layerMetaOf(store.node(id))) {
    if (writeback === "reshape") void applyLayerReshapeResult(store, id, { w: Number(applied?.w) || 0, h: Number(applied?.h) || 0 }, { history: false });
    else void applyLayerAlphaToResult(store, id);
  }
  // 后端提示尺寸被收敛（如 GIF 每帧尺寸按拼版上限缩小）：写回成功后 toast 一次，别让用户以为「选了 2K 却拿到小图」
  const sizeNotice = measured.map((o) => String(o.meta?.notice || "").trim()).find(Boolean) || "";
  // 后端旧文案「已按 X 生成（原请求 Y）」统一改成「面板所选 Y · 最终 X」
  if (sizeNotice) store.toast(formatSizeNotice(sizeNotice), 6000);
  return measured;
}

/** data URL 存进资源库，文档里只留引用（真后端）；模拟后端原样返回 */
async function persistOutputs(store: CanvasStore, outs: GenOutput[], name: string): Promise<GenOutput[]> {
  const be = store.backend; const cid = store.state.canvasId;
  // data URL 存进资源库；服务商返回的 https 结果由主进程下载进资源库（外链会过期，画布页也不直接显示外链）
  const keep = async (u: string | undefined, label: string) => !u ? u : u.startsWith("data:") ? (label.endsWith("封面") && be.kind !== "bridge" ? u : be.importAsset(cid, u, label)) : /^https?:\/\//i.test(u) && be.importRemote ? be.importRemote(cid, u, label) : u;
  return Promise.all(outs.map(async (o) => ({ ...o, url: await keep(o.url, name), frame: await keep(o.frame, name + " 封面") })));
}

/** 解码图片真实像素；加载失败 / 超时返回 null（不能卡住生成写回） */
const SIZE_WAIT_MS = 4000;
function decodeImageSize(url: string): Promise<{ w: number; h: number } | null> {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: { w: number; h: number } | null) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => finish(null), SIZE_WAIT_MS);
    const img = new Image();
    img.onload = () => finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? { w: img.naturalWidth, h: img.naturalHeight } : null);
    img.onerror = () => finish(null);
    try { img.src = url; } catch { finish(null); }
  });
}
/** 视频没有封面图时，用视频元数据取真实画面尺寸 */
function decodeVideoSize(url: string): Promise<{ w: number; h: number } | null> {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false; const video = document.createElement("video");
    const finish = (v: { w: number; h: number } | null) => {
      if (done) return; done = true; clearTimeout(timer);
      try { video.removeAttribute("src"); video.load(); } catch { /* 释放解码 */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), SIZE_WAIT_MS);
    video.preload = "metadata"; video.muted = true; video.playsInline = true;
    video.onloadedmetadata = () => finish(video.videoWidth > 0 && video.videoHeight > 0 ? { w: video.videoWidth, h: video.videoHeight } : null);
    video.onerror = () => finish(null);
    try { video.src = url; } catch { finish(null); }
  });
}
/** 资源库引用换成能直接加载的地址（普通地址原样返回；解析失败 / 超时返回空串） */
async function decodableUrl(store: CanvasStore, url: string): Promise<string> {
  if (!url) return "";
  if (!/^(novai-asset:|openarc-asset:|openarc-resource:|resource:)/.test(url)) return url;
  try {
    const resolved = await Promise.race([
      store.backend.resolveAsset?.(url) || Promise.resolve(""),
      new Promise<string>((r) => setTimeout(() => r(""), SIZE_WAIT_MS)),
    ]);
    return resolved || "";
  } catch { return ""; }
}
/** 结果缺 w/h 时用图片 / 视频封面的真实像素兜底；拿不到就原样返回（调用方再用所选比例兜底） */
async function measureOutput(store: CanvasStore, kind: GenKind, o: GenOutput): Promise<GenOutput> {
  if (kind !== "image" && kind !== "video") return o;
  if (o.w && o.h && o.w > 0 && o.h > 0) return o;
  const cover = kind === "video" ? o.frame : o.url;
  if (cover) {
    const size = await decodeImageSize(await decodableUrl(store, cover));
    if (size) return { ...o, w: size.w, h: size.h };
  }
  if (kind === "video") {
    const size = await decodeVideoSize(await decodableUrl(store, o.url || ""));
    if (size) return { ...o, w: size.w, h: size.h };
  }
  return o;
}

function applyOutputs(store: CanvasStore, id: string, outs: GenOutput[]) {
  const node = store.node(id)!; const g = genOf(node);
  // 优先真实像素；解码失败时用面板选的比例兜底（自适应不兜底，保持原尺寸）。宽高一起缩放，比例不变。
  const fit = (n: CanvasNode, o: GenOutput): CanvasNode => {
    if (n.kind !== "image" && n.kind !== "video") return n;
    const box = o.w && o.h ? refitNodeBox(n, o.w, o.h) : null;
    const fallback = box ? null : ratioOf((genOf(n).params as { ratio?: string }).ratio);
    const sized = box || (fallback ? refitNodeBox(n, fallback, 1) : null);
    return sized ? { ...n, w: sized.w, h: sized.h } : n;
  };
  if (outs.length > 1 && store.state.ui.batchMode === "spread" && node.kind === "image") {
    const reserveRight = panelRightOfNode(store, node);
    store.mutate((d) => {
      const added: CanvasNode[] = [];
      const baseX = Math.max(node.x + node.w + 30, reserveRight ?? -Infinity);
      const baseY = node.y;
      const extra = outs.slice(1).map((o, i) => {
        const cand = fit(withGen({ ...node, id: uid("n"), x: baseX + i * (node.w + 30), y: baseY }, { ...g, params: cloneParams(g.params), title: g.title + " · " + (i + 2), hist: [o], hi: 0, order: [] }), o);
        // 新铺开的结果同样避开已有节点（含本轮前面刚铺开的）与来源节点下方编辑器预留区
        let yy = cand.y;
        const overlaps = (v: number) => [...d.nodes, ...added].some((q) => q.id !== id && q.x < cand.x + cand.w + 20 && q.x + q.w + 20 > cand.x && q.y < v + cand.h + 20 && q.y + q.h + 20 > v);
        for (let n = 0; n < 30 && overlaps(yy); n++) yy = Math.max(...[...d.nodes, ...added].filter((q) => q.id !== id && q.x < cand.x + cand.w + 20 && q.x + q.w + 20 > cand.x && q.y < yy + cand.h + 20 && q.y + q.h + 20 > yy).map((q) => q.y + q.h + 24)) + 20;
        const placed = { ...cand, y: yy };
        added.push(placed);
        return placed;
      });
      const edges = inputsOf(d, id).flatMap((x) => extra.map((c) => ({ id: uid("e"), from: x.node.id, to: c.id })));
      const withOrder = extra.map((c) => withGen(c, { order: edges.filter((e) => e.to === c.id).map((e) => e.id) }));
      return { ...d, nodes: [...d.nodes.map((n) => (n.id === id ? fit(withGen(n, { hist: [...g.hist, outs[0]], hi: g.hist.length }), outs[0]) : n)), ...withOrder], edges: [...d.edges, ...edges] };
    });
    return;
  }
  const hist = [...g.hist, ...outs];
  store.updateNode(id, (n) => fit(withGen(n, { hist, hi: hist.length - 1, ...(n.kind === "text" ? { manual: false } : {}) }), outs[outs.length - 1]));
}

/**
 * 视频节点按当前输入重选生成方式——和 actions.afterInputsChanged 是同一条规则（都用纯函数 autoVideoMode），
 * 这里不 import actions：engine 只依赖纯模块，引 UI 层会把 engine 从 node 测试里踢出去。
 */
function syncVideoMode(store: CanvasStore, id: string) {
  const n = store.node(id); const m = n ? store.modelOf(n) : null; if (!n || !m || n.kind !== "video") return;
  const mode = autoVideoMode(store.state.doc, id, m);
  if (mode && mode !== (genOf(n).params as VideoParams).mode) store.patchGen(id, (g) => ({ params: { ...(g.params as VideoParams), mode } }));
}

/** 视频结果节点连着来源视频时：autoVideoMode 优先「视频延长」，多数模型没有这一档会退回「文生视频」，等于把来源视频丢掉。
 *  显式选「参考视频生视频」（提示词照旧驱动，来源视频当参考），模型没有就依次退到「视频编辑」「视频延长」。 */
export function preferSourceVideoMode(store: CanvasStore, id: string) {
  const n = store.node(id); if (!n || n.kind !== "video") return;
  const m = store.modelOf(n); const modes = m?.modes || [];
  const mode = (["参考视频生视频", "视频编辑", "视频延长"] as VideoMode[]).find((x) => modes.includes(x));
  if (mode && (genOf(n).params as VideoParams).mode !== mode) store.patchGen(id, (gg) => ({ params: { ...(gg.params as VideoParams), mode } }));
}

/**
 * 「再来一张 / 再来一条」的输入：不复制与来源节点的那条连线（结果只表示来源，不当上游），
 * 改为复制来源节点自己的输入（展开、去重）。被点的节点没有来源时保持它自己的输入。
 */
function freshInputsOf(doc: CanvasDoc, n: CanvasNode): InputRef[] {
  const src = sourceIdOf(n);
  const own = inputsOf(doc, n.id);
  // 自己标了 keepSourceInput（出成片 / 重拍 / 延长）：来源是真实输入，照抄，不当「只表示来源」剔掉
  if (!src || (n.data as { keepSourceInput?: unknown } | undefined)?.keepSourceInput === true) return own;
  const out: InputRef[] = []; const used = new Set<string>();
  const push = (x: InputRef) => { if (used.has(x.node.id)) return; used.add(x.node.id); out.push(x); };
  for (const x of own) if (x.node.id !== src) push(x);
  for (const x of sourceInputsOf(doc, src)) push(x);
  return out;
}

/** 已有结果的节点再生成：右侧新建「原名 · N」，复制提示词、参数和全部输入连线 */
export function regenAsNew(store: CanvasStore, n: CanvasNode, size?: { w: number; h: number }, opts: { linkSelf?: boolean; quiet?: boolean; /** 「再来一张 / 再来一条」：不复制来源连线，改为复制来源节点自己的输入 */ fresh?: boolean } = {}): CanvasNode {
  const linkSelf = opts.linkSelf !== false;
  const fresh = opts.fresh === true;
  const doc = store.state.doc; const g = genOf(n);
  const { x, y } = freeSpotRight(doc, n, n.w, n.h, { minX: panelRightOfNode(store, n) });
  const base = g.title.replace(/ · \d+$/, "");
  const sibs = doc.nodes.filter((o) => { const t = isGenKind(o.kind) ? genOf(o).title : ""; return t === base || t.startsWith(base + " · "); }).length;
  const frozen = (n.data as { frozen?: unknown } | undefined)?.frozen; const rowText = (n.data as { rowText?: string } | undefined)?.rowText;
  // sourceNodeId 记着「点生成的那个节点」：全屏查看的「对比原图」靠它找到生成前的那张图
  // 提示词复制过去，引用模式（refMode）也要一起复制：否则新节点不认 @ 过滤，已连接但没 @ 的图也会发出去
  // keepSourceInput：linkSelf 分支真的把来源节点当输入（出成片 / 时间线重拍 / 视频延长），请求里不能把它当「只表示来源」剔掉
  const c = withGen({ id: uid("n"), kind: n.kind, x, y, w: size?.w ?? n.w, h: size?.h ?? n.h, text: "", data: { ...(frozen ? { frozen, ...(rowText ? { rowText } : {}) } : {}), sourceNodeId: n.id, ...(linkSelf ? { keepSourceInput: true } : {}) } }, { title: `${base} · ${sibs + 1}`, prompt: g.prompt, params: JSON.parse(JSON.stringify(g.params)), hist: [], hi: 0, order: [], ...(g.refMode ? { refMode: g.refMode } : {}) });
  // fresh（再来一张 / 再来一条）：不复制来源那条边，改为复制来源节点自己的输入；其余保持原样复制输入连线
  const edges = (fresh ? freshInputsOf(doc, n) : inputsOf(doc, n.id)).map((x) => ({ id: uid("e"), from: x.node.id, to: c.id }));
  // 被点的这个图片 / 视频 / 音频节点自己也是新节点的输入（媒体当参考 / 来源）。三种情况不连：
  // 文本节点（文本本身是提示词，连过去只会变成上下文）、没有结果的节点（留下一条取不到东西的空边）、
  // 表格批量行节点（请求由冻结的行输入决定，这条媒体边不会进请求，连上只会显示成一条不生效的输入）。
  const selfEdge = linkSelf && n.kind !== "text" && isGenKind(n.kind) && !frozen && outOf(n) ? { id: uid("e"), from: n.id, to: c.id } : null;
  store.addNodes([c], selfEdge ? [...edges, selfEdge] : edges, { select: true });
  // addNodes 会把不可用的 model 悄悄换成同类型默认模型；再来一次必须沿用原模型，linkSelf=false 时还原成原 params
  if (!linkSelf) store.patchGen(c.id, { params: JSON.parse(JSON.stringify(g.params)) }, { history: false });
  if (linkSelf) syncVideoMode(store, c.id);
  // 视频从视频结果再生成：autoVideoMode 优先「视频延长」，大多数模型没有这一档、会退回「文生视频」，
  // 等于把来源视频整个丢掉。这里显式选「参考视频生视频」（提示词照旧驱动，来源视频当参考），
  // 模型没有就依次退到「视频编辑」「视频延长」。
  if (linkSelf && selfEdge && c.kind === "video") preferSourceVideoMode(store, c.id);
  if (!opts.quiet) store.toast(selfEdge ? `已在右边新建「${genOf(c).title}」重新生成，并把「${g.title}」连成它的输入，原结果保留` : `已在右边新建「${genOf(c).title}」重新生成，原结果保留`);
  return store.node(c.id)!;
}

/** 拆分停止：上游已经出的图仍按实际扣费，只有积分模式才需要说这一句 */
function splitStopToast(node?: CanvasNode): string {
  if (!node || !splitPlaceholderOf(node)) return "";
  const account = getCloudAccount();
  return account.loggedIn && account.mode === "credits" ? "已停止；上游已经出的图仍按实际扣费" : "";
}

/**
 * 停止生成。只有「本次 run 开始 10 秒内 + 还没提交上游」才真的能省钱：
 * 其它情况按钮是灰的（GenPanel 三处入口都按 stopGate 渲染），点进来也只给一句说明，不做安慰剂。
 * 停止本身的行为不变：本机不再等，后端任务收敛为 cancelled。
 */
export function stopNode(store: CanvasStore, id: string) {
  if (!store.state.runtime[id]) return;
  const gate = stopGate(store.state.runtime[id]);
  if (!gate.allowed) { store.toast(gate.reason, 3600); return; }
  const node = store.node(id);
  // 用户明确停止 = 任务不要了：后端任务一起取消（离开画布 / 切画布不走这里，任务留着回来续跑）
  store.stopRun(id);
  store.patchGen(id, { taskId: undefined });
  store.toast(splitStopToast(node) || "已停止生成");
}

/** 同一节点的「重试本地保存」同时只跑一份（连点不会重复 POST） */
const retryingLocalSave = new Set<string>();

/**
 * 本地落盘失败的重试：POST /resave → 轮询任务体 → 把这一版的地址换成结果里的本地地址。
 * 失败时文案不变，只把后端给的人话原因 toast 出来。
 */
export async function retryLocalSave(store: CanvasStore, id: string): Promise<void> {
  if (retryingLocalSave.has(id)) { store.toast("正在重试保存，稍等…", 2200); return; }
  const node = store.node(id); const out = node ? outOf(node) : null;
  const taskId = String(out?.meta?.runId || "").trim();
  if (!out || !taskId) { store.toast("找不到这次生成的任务：重新生成一次就会保存到本地", 4200); return; }
  if (!store.backend.resaveTask) { store.toast("当前 Shotpad 不支持重试本地保存", 4200); return; }
  retryingLocalSave.add(id);
  store.toast("正在重试保存到本地…", 2200);
  try {
    const res = await store.backend.resaveTask(taskId);
    if (res.localSaveFailed) { store.toast("还是没能保存到本地：" + (res.localSaveError || "稍后再点一次重试"), 6000); return; }
    const row = Array.isArray(res.result?.videos) ? res.result.videos[0] : null;
    const url = String((row && typeof row === "object" ? row.url || row.dataUrl || row.value : row) || "").trim();
    const frame = row?.poster || row?.thumbnail || undefined;
    store.patchGen(id, (g) => ({
      hist: g.hist.map((v, i) => (i === g.hi
        ? { ...v, ...(url ? { url, ...(frame ? { frame } : {}) } : {}), meta: { ...v.meta, localSaveFailed: undefined, localSaveError: undefined } }
        : v)),
    }));
    store.toast("已保存到本地", 2600);
  } catch (error) {
    store.toast("重试保存失败：" + (error instanceof Error ? error.message : "未知错误"), 6000);
  } finally {
    retryingLocalSave.delete(id);
  }
}

/* ---------- 离开画布后回来续跑 ---------- */
/**
 * 回到画布后接上没写完的任务（store.load 完成后调）：还在跑就继续轮询，已经跑完就直接写回。
 * 有 taskId 的按 taskId 找；没记上 taskId 的（保存还没来得及落盘就离开了）按 node_id + 节点还没结果认领（任务可能在离开期间跑完）。
 * 全程不新建任务、不重发生成请求，所以不会重复扣费；已在文档里的结果不再写一遍。
 */
export async function resumeCanvasTasks(store: CanvasStore): Promise<void> {
  const backend = store.backend;
  if (!store.state.loaded || !backend.listCanvasTasks || !backend.resumeTask) return;
  // 生成中删掉、上游后来才出片的结果：打开画布先补一次（和节点续跑互不影响）
  await restoreDeletedRuns(store).catch(() => 0);
  const tasks = await backend.listCanvasTasks(store.state.canvasId).catch(() => [] as CanvasTask[]);
  if (!tasks.length) return;
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  for (const node of [...store.state.doc.nodes]) {
    if (!isGenKind(node.kind) || store.state.runtime[node.id]) continue;
    // 表格批量的行由 journal 管（runTableBatch 续跑时对账接任务）：这里跳过，同一个任务不会被两边各写一遍结果
    if ((node.data as { batchOf?: unknown } | undefined)?.batchOf) continue;
    const taskId = genOf(node).taskId;
    // 没记 taskId 时按 node_id 认领：节点还没有结果、任务不是失败态（成功也要认，结果可能是在离开期间跑完的）
    const task = taskId ? byId.get(taskId) : tasks.find((t) => t.nodeId === node.id && t.status !== "failed" && !outOf(node));
    if (!task) { if (taskId) store.patchGen(node.id, { taskId: undefined }); continue; }
    // 任务已经写过一次（taskId 没清干净）：只清记录，不再追加一遍结果
    if (genOf(node).hist.some((out) => out.meta?.runId === task.taskId)) { if (taskId) store.patchGen(node.id, { taskId: undefined }); continue; }
    void resumeRun(store, node, task);
  }
}

/** 再点生成时节点上还记着没写完的任务：在跑就接上并返回 true（别再建一个重复任务） */
async function adoptPendingTask(store: CanvasStore, node: CanvasNode): Promise<boolean> {
  const taskId = genOf(node).taskId; if (!taskId) return false;
  const tasks = await store.backend.listCanvasTasks?.(store.state.canvasId).catch(() => undefined);
  if (!tasks) return false;                                   // 老后端查不到任务：照旧新建
  const fresh = store.node(node.id); if (!fresh || genOf(fresh).taskId !== taskId) return false;
  const task = tasks.find((t) => t.taskId === taskId);
  // 任务记录没了（服务重装 / 清过任务库）：清掉记录，按新任务走
  if (!task || task.status === "failed") { store.patchGen(node.id, { taskId: undefined }); return false; }
  if (task.status !== "succeeded") store.toast("这张还在生成中，等它出结果");
  void resumeRun(store, fresh, task);
  return true;
}

/**
 * 接上一个后端任务：还在跑就继续等（进度照旧），已经跑完 / 失败的直接按结果收尾。
 * 写回走 applyRunResult，和首次生成同一条路径。
 */
async function resumeRun(store: CanvasStore, node: CanvasNode, task: CanvasTask): Promise<boolean> {
  const backend = store.backend;
  if (!backend.resumeTask) return false;
  const id = node.id; const kind = node.kind as GenKind;
  const abort = new AbortController(); const t0 = performance.now();
  store.patchGen(id, { err: undefined, errCode: undefined });
  // resumed：这是离开画布前就跑着的任务，冻结退回窗口已经过去，停止按钮按「已超过 10 秒」置灰
  store.setRun(id, { status: "running", progress: .02, abort, startedAt: Date.now(), runId: task.taskId, resumed: true, submitted: task.submitted === true });
  try {
    const outputs = await backend.resumeTask(task, (e) => {
      if (e.type === "progress") store.patchRun(id, { progress: clamp(e.progress, .02, .99) });
      else if (e.type === "preview") store.patchRun(id, { previewUrl: e.url, previewExpiresAt: e.expiresAt });
      else if (e.type === "stage") store.patchRun(id, { label: e.label, ...(typeof e.progress === "number" ? { stageProgress: e.progress } : {}) });
    }, abort.signal);
    const cur = store.node(id); if (!cur) throw new GenError("STOPPED", "节点已被删除或撤销，生成结果未写回");
    const nowParams = genOf(cur).params as VideoParams;
    const draft = cur.kind === "video" && draftActive(nowParams, store.modelOf(cur));
    // 续跑拿不到当初的请求对象：按同一条组装路径以节点当前状态重建（任务发起后结果还没写回，口径一致），
    // 让新版本记录当初实际发出去的自我参考图，而不是等写回时从结果反推。
    // 提示词取节点当前值（任务发起后没改过，同一条组装路径），和首次生成写回的口径一致。
    const curReq = requestForNode(store, cur);
    const selfSrc = curReq?.selfSrc;
    // 离开画布期间跑完的草稿：后端结果里的 task_id 就是出成片要用的草稿任务 id，补到版本上
    const upstreamDraftTask = draft ? String(task.result?.task_id || "") : "";
    const outputsWithDraft = upstreamDraftTask && !outputs.some((out) => out.draftTaskId)
      ? outputs.map((out) => ({ ...out, draftTaskId: upstreamDraftTask }))
      : outputs;
    // 续跑也补写 meta.seed：当初真发出去的种子在任务记录的 parameters.seed 里（重新挑一个新种子会记错）
    const taskSeed = typeof task.parameters?.seed === "number" ? task.parameters.seed : undefined;
    const seededOutputs = curReq ? withVideoSeedMeta(curReq, outputsWithDraft, taskSeed) : outputsWithDraft;
    await applyRunResult(store, id, kind, seededOutputs, { draft, selfSrc, prompt: genOf(cur).prompt });
    store.patchGen(id, { taskId: undefined });
    store.setRun(id, null);
    const done = store.node(id)!;
    store.logRun({ node: id, title: genOf(done).title, type: kind, model: store.modelOf(done)?.name || task.model || "", status: "done", secs: Math.round((performance.now() - t0) / 1000), thumb: outOf(done)?.url && kind === "image" ? outOf(done)!.url : outOf(done)?.frame, out: runOut(outOf(done)), prompt: plainPrompt(genOf(done).prompt, store.state.doc) });
    store.toast(`「${genOf(done).title}」已经生成好了`);
    return true;
  } catch (err) {
    store.setRun(id, null);
    const stopped = err instanceof GenError && err.code === "STOPPED";
    const { err: msg, errCode } = nodeError(err);
    // 任务真的结束了（失败 / 取消 / 已完成但结果没法写回）才清 taskId；网络抖动留着，下次进画布还能接上
    if (store.node(id) && !stopped) {
      const patch: { err?: string; errCode?: string; taskId?: string } = { err: msg, errCode };
      if (errCode === "FAILED" || task.status === "succeeded") patch.taskId = undefined;
      store.patchGen(id, patch);
    }
    store.logRun({ node: id, title: genOf(node).title, type: kind, model: task.model || "", status: stopped ? "stopped" : "error", secs: Math.round((performance.now() - t0) / 1000), error: errCode ? errCode + " " + msg : msg });
    return false;
  }
}

/* ---------- 生成中删掉的节点：上游真出片后放回画布 ---------- */
/**
 * 把「生成中删掉、但上游后来还是出了片」的结果补回画布：
 *   · 位置 / 类型 / 尺寸 / 标题 / 参数沿用被删节点的快照，产物作为最新一版追加；
 *   · 每条结果只认领一次（后端 claim 是原子操作），对补回来的节点再删一次不会又回来；
 *   · 画布关着的情况：下次打开这张画布时同一条路径补回（不依赖长连接推送）。
 */
export async function restoreDeletedRuns(store: CanvasStore): Promise<number> {
  const be = store.backend;
  if (store.disposed || !store.state.loaded || !be.listRestores || !be.claimRestore) return 0;
  const items = await be.listRestores(store.state.canvasId).catch(() => []);
  if (!items.length) return 0;
  let restored = 0;
  for (const item of items) {
    if (!item.restoreId) continue;
    const snapshot = item.node || {};
    // 文档里已经有这次补回 / 同名节点：只认领，不再补一个
    const present = store.state.doc.nodes.some((n) => n.id === snapshot.id || ((n.data as { restoreId?: unknown } | undefined)?.restoreId === item.restoreId));
    const claimed = await be.claimRestore(item.restoreId).catch(() => null);
    if (!claimed || present) continue;
    const node = restoredNodeFromSnapshot(claimed.node, claimed.outputs, claimed.restoreId);
    if (!node) continue;
    if (store.state.doc.nodes.some((n) => n.id === node.id)) continue;
    store.addNodes([node], [], { history: true });
    store.toast("刚才删掉的生成已完成，已放回画布", 4200);
    restored++;
  }
  return restored;
}

/** 画布开着时每 12 秒看一眼有没有要补回的（关掉画布不轮询，下次打开再补） */
export function watchDeletedRestores(store: CanvasStore): () => void {
  if (typeof setInterval !== "function" || !store.backend.listRestores) return () => undefined;
  const timer = setInterval(() => {
    if (store.disposed) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void restoreDeletedRuns(store).catch(() => undefined);
  }, 12_000);
  return () => clearInterval(timer);
}

export async function runChain(store: CanvasStore, id: string, dir: "up" | "down") {
  const doc = store.state.doc; const order: string[] = []; const seen = new Set<string>();
  const up = (x: string) => { if (seen.has(x)) return; seen.add(x); expandGroupInputs(doc, inputsOf(doc, x)).forEach((i) => up(i.node.id)); order.push(x); };
  const down = (x: string) => { const q = [x]; const vis = new Set<string>(); while (q.length) { const c = q.shift()!; if (vis.has(c)) continue; vis.add(c); order.push(c); outputsOf(doc, c).forEach((o) => q.push(o.id)); } };
  dir === "up" ? up(id) : down(id);
  const todo = order.filter((x) => { const n = store.node(x)!; if (!isGenKind(n.kind)) return false; const g = genOf(n); if (dir === "up" && outOf(n) && x !== id) return false; if (g.manual || g.uploaded) return false; return g.prompt.trim() || inputsOf(doc, x).length; });
  if (!todo.length) { store.toast("没有需要运行的节点"); return; }
  store.toast(`按依赖顺序运行 ${todo.length} 个节点`);
  for (const x of todo) { const ok = await runNode(store, x, { chain: true }); if (!ok && store.node(x) && genOf(store.node(x)!).err) break; }
}

/* ---------- 文本 → 多维表格 ---------- */
export async function runTextToTable(store: CanvasStore, id: string): Promise<boolean> {
  const node = store.node(id)!; const g = genOf(node); const m = store.modelOf(node)!;
  const mode = (g.params as TextParams).output === "storyboard" ? "storyboard" : "table";
  const existingBefore = store.state.doc.nodes.find((n) => n.kind === "table" && tableOf(n).sourceId === id);
  if (existingBefore) {
    const busyDown = downstreamGens(store.state.doc, existingBefore.id).some((dg) => !!store.state.runtime[dg.id] || batchOf(dg).journal?.rows.some((row) => row.status === "running"));
    if (busyDown) { store.toast("下游批量任务正在运行；为避免迟到结果回填错行，请先等运行结束或停止任务，再重新出表", 5600); return false; }
  }
  const ins = inputsOf(store.state.doc, id);
  // 每个素材来源（分组 / 堆叠 / 单个素材节点）＝ 一条输入通道；通道数与素材数决定表格宽度和提示词
  const sources = tableChannels(store.state.doc, id);
  const media = sources.reduce((n, ch) => n + ch.items.length, 0);
  const ctx = ins.filter((x) => x.node.kind === "text").map((x) => `【${genOf(x.node).title}】\n${textOf(x.node)}`).join("\n\n");
  const intent = mode === "storyboard" ? "video" : tableGenKindOf(g.prompt.trim() || ctx);
  // 分组的输入通道编号（= 提示词 / 表格列里的「输入 N」），让模型在每行里写对组号
  const groupChannel = new Map(sources.map((ch, i) => [ch.sourceId, i + 1]));
  const groups = groupInputs(store.state.doc, id, intent).map((gr) => ({ ...gr, channel: groupChannel.get(gr.groupId) }));
  const base0 = buildRequest(store, node); if (!base0) return false;
  const seeImages = !!m.vision && groups.some((x) => x.images.length);
  const groupRefs = seeImages ? groups.flatMap((gr) => gr.images.map((im, k) => ({ nodeId: im.nodeId, title: `${gr.name} 第 ${k + 1} 张`, kind: "image" as const, role: "reference" as const, url: im.url }))).slice(0, 24) : [];
  const base = { ...base0, inputs: [...base0.inputs, ...groupRefs.filter((r) => !base0.inputs.some((i) => i.nodeId === r.nodeId)).map((r, k) => ({ ...r, order: base0.inputs.length + k + 1 }))] };
  if (!g.prompt.trim() && !ins.length) { store.toast("LLM 表格工作流需要拆分任务的文字要求。"); return false; }
  // 文本节点的提示词里 @ 到图片 / 分组时，不能把 @{节点id} 原样发给模型：
  // 用这次真正附上的图片顺序展开成「图N」；分组展开成成员图号（没有成员图时回落组名）。
  // 只做提示词展开，不改输入通道（通道仍然只看连线，@ 不会新增输入列）。
  const sentRefs = base.inputs.filter((x) => x.kind === "image").map((x) => ({ nodeId: x.nodeId, kind: "image" as const }));
  const opened = resolveMentions(g.prompt, store.state.doc, sentRefs);
  const taskPrompt = opened.text;
  // @ 到的文本节点正文已经内联进提示词，就不再作为上下文重复附一遍
  const ctxForModel = ins.filter((x) => x.node.kind === "text" && !opened.usedText.has(x.node.id)).map((x) => `【${genOf(x.node).title}】\n${textOf(x.node)}`).join("\n\n");
  const task = [ctxForModel, taskPrompt, groupNote(groups, seeImages, intent)].filter(Boolean).join("\n\n");
  const taskWithoutImages = [ctxForModel, taskPrompt, groupNote(groups, false, intent)].filter(Boolean).join("\n\n");
  const abort = new AbortController(); const t0 = performance.now();
  store.patchGen(id, { err: undefined, errCode: undefined });
  store.setRun(id, { status: "running", progress: .02, abort, startedAt: Date.now() });
  let requestBase = base;
  // 结构化出表走非流式（preferNonStream）：整份 JSON 本来就要等齐，非流式才能稳定拿到上游 usage，
  // 不会因为流式尾包没收全让网关按兜底估价结算。
  // textOnly = 这一遍只发文字（规划 / 格式修复 / 补行）：把图片从请求里剔掉，不顺带把整组素材再传一遍。
  const send = async (prompt: string, opts: { textOnly?: boolean } = {}) => {
    const inputs = (opts.textOnly ? requestBase.inputs.filter((x) => x.kind !== "image") : requestBase.inputs).filter((x) => x.kind !== "text");
    return (await store.backend.generate({ ...requestBase, preferNonStream: true, resolvedPrompt: prompt, inputs }, (e) => { if (e.type === "progress") store.patchRun(id, { progress: clamp(e.progress, .02, .98) }); if (e.type === "text") store.patchRun(id, { stream: "正在整理表格…\n" + e.text.slice(-400) }); }, abort.signal)).outputs[0]?.text || "";
  };
  const call = async (prompt: string, withoutImagesPrompt = prompt, opts: { textOnly?: boolean } = {}) => {
    try { return await send(prompt, opts); }
    catch (err) {
      const code = err instanceof GenError ? err.code : String((err as { code?: unknown })?.code || "");
      if (code !== "PROVIDER_PROTOCOL_ERROR" || opts.textOnly || abort.signal.aborted || !requestBase.inputs.some((x) => x.kind === "image")) throw err;
      requestBase = { ...requestBase, inputs: requestBase.inputs.filter((x) => x.kind !== "image") };
      store.patchRun(id, { stream: "供应商未接受图片输入，正在改用文字出表…" });
      return send(withoutImagesPrompt, { textOnly: true });
    }
  };
  try {
    // 把每个素材来源（= 输入通道）连同张数告诉模型
    const sourceBrief = sources.map((ch) => ({ name: ch.title, count: ch.items.length }));
    // 规划遍（旧版 buildListPlanPrompt）：先单独要一份「每组怎么用」。这一遍只发文字（组名 + 张数够了），
    // 且不再发规划修复提示词做二次重试：一次没解析出来就直接按单遍出表（模式交给行文本证据推断），
    // 少一次带整组图的请求就少一次独立扣费。
    let plan: ListPlan | null = null;
    if (sources.length) {
      try { plan = parseListPlan(await call(planPrompt(task, mode, sourceBrief), planPrompt(taskWithoutImages, mode, sourceBrief), { textOnly: true })); }
      catch { plan = null; }
      if (!plan) store.patchRun(id, { stream: "规划没拿到，按单遍出表…" });
    }
    const planText = plan ? planTextOf(plan, sourceBrief) : "";
    const askPrompt = tablePrompt(task, mode, media, sourceBrief, planText);
    const askPromptWithoutImages = tablePrompt(taskWithoutImages, mode, media, sourceBrief, planText);
    let raw = await call(askPrompt, askPromptWithoutImages);
    let t: TableData; let plans: InputGroupPlan[] = plan ? plan.inputGroups : [];
    const parseReply = (text: string) => parseTableReply(text);
    try {
      const reply = parseReply(raw);
      t = reply.table;
      // 两遍 inputGroups 按 group 合并：生成遍优先、缺的保留规划遍（整体替换会丢掉规划遍对其它组的判断）
      plans = mergeInputGroups(reply.inputGroups, plans);
    } catch {
      store.patchRun(id, { stream: "表格格式校验未通过，正在修复…" });
      // 整轮只修一次、且修复遍只发纯文本（不把图片再发一遍）；修完还解析不出来就报清楚，不继续级联补发
      raw = await call(repairPrompt(raw), undefined, { textOnly: true });
      try {
        const reply = parseReply(raw);
        t = reply.table;
        plans = mergeInputGroups(reply.inputGroups, plans);
      } catch {
        throw new GenError("TABLE_FORMAT_INVALID", "模型返回的表格格式两次都没通过校验：请重试一次，或换一个更稳的文本模型");
      }
    }
    const doc = store.state.doc;
    const existing = doc.nodes.find((n) => n.kind === "table" && tableOf(n).sourceId === id);
    const existingTable = existing ? tableOf(existing) : null;
    const sourceIds = new Set(sources.map((ch) => ch.sourceId));
    // 每个素材来源直接连到表格（旧版 materializeLlmTable 的「素材 --toPort--> 表格」），文本节点那条边保留
    const ensureSourceEdges = (tableId: string) => {
      const have = new Set(store.state.doc.edges.filter((e) => e.to === tableId).map((e) => e.from));
      const add = sources.map((ch) => ch.sourceId).filter((sid) => !have.has(sid)).map((sid) => ({ id: uid("e"), from: sid, to: tableId }));
      if (add.length) store.addNodes([], add);
    };
    if (existing) ensureSourceEdges(existing.id);
    // 通道编号 = 提示词组号：把表格的 gen.order 固定成「文本节点 → 各素材来源」的边顺序。
    // 表格上多出来的旧通道不删边（用户可能手连），按 inputsOf 的规则排在最后，由常驻告警说明。
    const pinSourceOrder = (tableId: string) => {
      const d = store.state.doc;
      const tn = d.nodes.find((n) => n.id === tableId); if (!tn) return;
      const edgeTo = (fromId: string) => d.edges.find((e) => e.to === tableId && e.from === fromId);
      const textEdge = edgeTo(id);
      const srcEdges = sources.map((ch) => edgeTo(ch.sourceId)).filter((e): e is CanvasEdge => !!e);
      const order = [...(textEdge ? [textEdge.id] : []), ...srcEdges.map((e) => e.id)];
      const cur = genOf(tn).order;
      if (order.length && (order.length !== cur.length || order.some((x, i) => cur[i] !== x))) store.updateNode(tableId, (n) => withGen(n, { order }));
    };
    if (existing) pinSourceOrder(existing.id);
    const baseChannels: TableChannel[] = existing ? tableChannels(store.state.doc, existing.id) : sources;
    // 通道模式**逐通道**解析：声明（模型/规划遍）> 行文本「输入 N 整组 / 第 k 张」推断 > 缺省沿用。
    // 有声明不代表其它通道不用推断：真实模型只回报 group1 时，2-4 组必须继续从行文本推断。
    // 用户手点表头改过的模式（不在 inputModesAuto 里）永远优先，重新出表不覆盖。
    const inferredModes: Record<string, ChannelMode> = mode === "table" ? inferChannelModesFromRows(t, baseChannels) : {};
    const sourceGroup = new Map(sources.map((ch, i) => [ch.sourceId, i + 1]));
    const wanted = new Map<string, ChannelMode>();
    baseChannels.forEach((ch) => {
      if (!sourceIds.has(ch.sourceId)) return;
      const declared = plannedChannelMode(sourceGroup.get(ch.sourceId) || 0, plans);
      const wantMode = declared || inferredModes[ch.id];
      if (wantMode) wanted.set(ch.sourceId, wantMode);
    });
    const inputModes = channelModesOf(existingTable?.inputModes);
    // 迁移口径：inputModesAuto 缺失 = 旧版本写的文档，里面的模式是旧系统自动写的 → 本次出表允许按规划/推断覆盖，
    // 并补写 inputModesAuto；字段存在（哪怕是空数组）= 新格式，列表外的模式算用户手点，保护起来。
    // 旧版本本来就是每次出表覆盖所有声明通道，所以把 legacy 当 auto 不会吃掉用户手设（用户手设只能来自本版本的表头点击）。
    const legacyModes = !!existingTable && !Array.isArray(existingTable.inputModesAuto);
    const autoModes = new Set<string>(legacyModes ? Object.keys(inputModes) : (existingTable?.inputModesAuto || []));
    for (const ch of baseChannels) {
      if (!sourceIds.has(ch.sourceId)) continue;                          // 用户手连的额外通道：模式不动
      if (!legacyModes && inputModes[ch.id] && !autoModes.has(ch.id)) continue; // 新格式里列表外 = 用户手设：不覆盖
      const wantMode = wanted.get(ch.sourceId);
      if (wantMode) { inputModes[ch.id] = wantMode; autoModes.add(ch.id); }
      else { delete inputModes[ch.id]; autoModes.delete(ch.id); }
    }
    const legacyMode = existingTable?.inputMode;
    const finalChannels: TableChannel[] = baseChannels.map((ch) => ({ ...ch, mode: inputModes[ch.id] || (ch.id === "input-1" && legacyMode === "sequence" ? "sequence" : "shared") }));
    // 行数只由「逐行」的输入通道决定（这些通道的最大张数）；「全部」每行带整组、不增加行数。
    // 用户手连的额外通道沿用旧口径（不算进行数）。分镜表的行数 = 镜头数，由提示词定，永远不补不裁。
    const needChannels = finalChannels.filter((ch) => sourceIds.has(ch.sourceId));
    const need = perRowRowCount(needChannels, needChannels.flatMap((ch, i) => (ch.mode === "sequence" ? [{ group: i + 1, rowMode: "per-row" as const }] : [])));
    let paddedRows = 0; let trimmed = false;
    if (mode === "table" && need > 0) {
      if (t.rows.length > need) { t = trimTableRows(t, need); trimmed = true; }
      else if (t.rows.length < need) {
        store.patchRun(id, { stream: `行数比素材少，正在补到 ${need} 行…` });
        try {
          const fixed = parseReply(await call(growRowsPrompt(t, need), undefined, { textOnly: true }));
          if (fixed.table.rows.length > t.rows.length) t = fixed.table;
        } catch { /* 补行修复失败就按素材补空行，不阻断出表 */ }
        if (t.rows.length > need) { t = trimTableRows(t, need); trimmed = true; }
        else if (t.rows.length < need) { paddedRows = need - t.rows.length; t = padTableRows(t, need); }
      }
    }
    if (mode === "storyboard") t = withStoryboardMedia({ ...t, columns: t.columns.length ? t.columns : STORYBOARD_COLUMNS });
    const title = mode === "storyboard" ? "分镜表" : (genOf(node).title && genOf(node).title !== "文本" ? genOf(node).title : "多维表格");
    // 重新出表：手动放进首帧 / 尾帧等图片列的图按行保留（列名相同才算）；组里的图不进数据列，只走输入通道
    const channelIds = new Set(baseChannels.map((ch) => ch.id));
    const autoList = [...autoModes].filter((x) => channelIds.has(x) && inputModes[x]);
    // 一律写 inputModesAuto（空数组也算）：标成新格式，下次出表才能区分「系统写」和「用户手点」
    const modesData = { ...(Object.keys(inputModes).length ? { inputModes } : {}), inputModesAuto: autoList };
    const base: TableData = keepMediaCells({ ...t, title: existingTable ? existingTable.title : title, sourceId: id, ...modesData }, existingTable);
    let tableId: string; let table: TableData;
    if (existing) {
      // 重出表会换掉全部行身份：下游独立行选择要求重新核对（不清 journal，不改任务 / 扣费 / 续跑协议）
      let clearedManual = 0;
      for (const dg of downstreamGens(store.state.doc, existing.id)) {
        const { settings: ds } = batchOf(dg);
        if (ds.manual && ds.selected.length) {
          clearedManual += 1;
          store.updateNode(dg.id, (n) => withBatch(n, { settings: { manual: true, selected: [], selectedRowIds: [], selectedTableId: undefined } }));
        }
      }
      if (clearedManual) store.toast(`表格已重新出表，已清空 ${clearedManual} 个下游的独立行选择；请重新核对范围（运行记录保留）`, 5000);
      table = base;
      // 高度按「写完模式后」每行真正取到的素材数算：全部模式的整组会占更多行高
      const size = tableAutoSize(table, finalChannels);
      store.updateNode(existing.id, (n) => ({ ...withTable(n, table), w: Math.max(n.w, size.w), h: size.h }), { history: true });
      tableId = existing.id;
    } else {
      table = base;
      const size = tableAutoSize(table, finalChannels);
      const pos = spotRightOf(doc, node, size.h);
      const tn: CanvasNode = withTable({ id: uid("t"), kind: "table", x: pos.x, y: pos.y, w: size.w, h: size.h, text: title }, table);
      // 先连文本节点（上下文），再按顺序连每个素材来源 → 通道编号就是 输入 1 / 2 / 3…
      store.addNodes([tn], [{ id: uid("e"), from: id, to: tn.id }, ...sources.map((ch) => ({ id: uid("e"), from: ch.sourceId, to: tn.id }))]);
      tableId = tn.id;
    }
    const channels = tableChannels(store.state.doc, tableId);
    const placed = channels.filter((ch) => ch.items.length).map((ch) => `「${ch.title}」${ch.items.length} 张 → 输入 ${channelIndexFromId(ch.id) + 1}（${CHANNEL_MODE_LABEL[ch.mode]}）`).join("，");
    const notes: string[] = [];
    if (paddedRows) notes.push(`已按素材补到 ${need} 行，空的提示词列请手动补`);
    if (trimmed) notes.push(`按素材把行数对齐到 ${need} 行`);
    // 「输入 N」编号对不上 / 多出来的旧通道：常驻告警（表格节点和批量面板也会显示），并写进历史与 toast
    notes.push(...tableInputWarnings(store.state.doc, tableId, channels));
    const alignNote = notes.join("；");
    const summary = `已生成${title}：${table.rows.length} 行 × ${table.columns.length} 列\n列：${table.columns.join("、")}` + (placed ? `\n输入列：${placed}` : "") + (alignNote ? `\n${alignNote}` : "");
    const hist = [...genOf(store.node(id)!).hist, { text: summary, meta: { model: m.name, at: Date.now() } }];
    store.patchGen(id, { hist, hi: hist.length - 1, manual: false });
    store.setRun(id, null);
    store.logRun({ node: id, title: g.title, type: "text", model: m.name, status: "done", secs: Math.round((performance.now() - t0) / 1000) });
    store.toast((existing ? `已更新「${table.title}」：${table.rows.length} 行` : `已新建「${title}」并连好线：${table.rows.length} 行`) + (alignNote ? `；${alignNote}` : ""));
    return true;
  } catch (err) {
    store.setRun(id, null);
    const stopped = err instanceof GenError && err.code === "STOPPED";
    const { err: msg, errCode } = nodeError(err);
    if (!stopped) store.patchGen(id, { err: msg, errCode });
    store.logRun({ node: id, title: g.title, type: "text", model: m.name, status: stopped ? "stopped" : "error", secs: 0, error: errCode ? errCode + " " + msg : msg });
    return false;
  } finally {
    // 出表这一轮只要发过请求就可能扣费：结束（成功 / 失败 / 中止）都刷一次云端余额，顶部积分即时更新
    void refreshCloudAccount().then(() => notifyParentCloudUpdated());
  }
}

/* ---------- 表格 → 逐行批量生成 ---------- */
/**
 * 续跑前对账 journal 里带 taskId 的行：上次已经建过后端任务的行不能再生成一遍（重复扣费）。
 * succeeded / running / queued → 交给 adopt（写回 / 接上，不新建任务）；failed 或后端查不到 → 清掉 taskId 重跑。
 * 批量行不往节点上写 taskId，resumeCanvasTasks 认不到它们，所以同一个任务只会在这一处被接。
 */
const sameBatchTask = (r: BatchJournal["rows"][number], t: BatchRow) => (r.shotId && t.shotId ? r.shotId === t.shotId : r.row === t.row);
async function adoptableRows(store: CanvasStore, jr: BatchJournal, scope: BatchRow[]): Promise<Map<number, CanvasTask>> {
  const adopt = new Map<number, CanvasTask>();
  const rows = jr.rows.filter((r) => r.taskId && r.status !== "completed" && scope.some((t) => sameBatchTask(r, t)));
  if (!rows.length) return adopt;
  const backend = store.backend;
  if (!backend.listCanvasTasks || !backend.resumeTask) return adopt;   // 老后端查不到任务：照旧重跑
  const tasks = await backend.listCanvasTasks(store.state.canvasId).catch(() => undefined);
  if (!tasks) return adopt;
  for (const r of rows) {
    const task = tasks.find((t) => t.taskId === r.taskId);
    if (task && task.status !== "failed") { adopt.set(r.row, task); continue; }
    r.taskId = undefined;
  }
  return adopt;
}

/** 同一节点的批量入口共用这一把锁：连点 / 面板与底栏同时点都不会发第二批请求 */
const batchInflight = new Set<string>();
export async function runTableBatch(store: CanvasStore, id: string, opts: RunOpts = {}): Promise<boolean> {
  if (batchInflight.has(id) || store.state.runtime[id]) return false;
  batchInflight.add(id);
  try {
    return await runTableBatchNow(store, id, opts);
  } finally {
    batchInflight.delete(id);
  }
}
async function runTableBatchNow(store: CanvasStore, id: string, opts: RunOpts = {}): Promise<boolean> {
  const gen = store.node(id)!; const g = genOf(gen); const m = store.modelOf(gen)!;
  const { settings, journal } = batchOf(gen);
  // 图片批量回填（分镜「首帧图」）：自动选中的列第一次运行时记下来，重跑仍填同一列
  const fill = fillTargetOf(store.state.doc, id, settings);
  if (fill && settings.fill === undefined) store.updateNode(id, (n) => withBatch(n, { settings: { fill } }));
  // 通用表格首次运行前确保每行都有稳定身份并落盘（脚本节点用 shotId，不参与）
  for (const up of inputsOf(store.state.doc, id)) {
    if (up.node.kind !== "table" || isScriptNode(up.node)) continue;
    if (!rowIdsOf(tableOf(up.node))) store.updateNode(up.node.id, (n) => isScriptNode(n) ? n : withTable(n, ensureRowIds(tableOf(n))));
  }
  const rows = batchRows(store.state.doc, id, fill);
  /** 行稳定身份：脚本 = shotId，通用表 = rowId（缺省按原行号） */
  const keyOfRow = (r: BatchRow) => r.shotId || r.rowId || ("row:" + r.row);
  const onlySet = Array.isArray(opts.onlyKeys) && opts.onlyKeys.length ? new Set(opts.onlyKeys) : null;
  const todoAll = rowsToRun(rows, settings);
  const todo = onlySet ? todoAll.filter((r) => onlySet.has(keyOfRow(r))) : todoAll;
  if (!todo.length) { store.toast(onlySet ? "所选项目没有可执行的内容" : emptyRunHint(rows, settings)); return false; }
  const chain = gen.kind === "video" && !!settings.chain;
  const hasScriptRows = rows.some((r) => !!r.shotId && !!r.tableId && isScriptNode(store.node(r.tableId)));
  // 通用表格 manual/selected 若记录了原行身份，结构变化后对不上就要求重新核对，绝不静默按新行号跑
  if (!hasScriptRows && settings.manual && settings.selected.length && Array.isArray(settings.selectedRowIds) && settings.selectedTableId) {
    const tnode = store.node(settings.selectedTableId);
    const ids = tnode && tnode.kind === "table" && !isScriptNode(tnode) ? rowIdsOf(tableOf(tnode)) : null;
    const mismatch = !ids || settings.selectedRowIds.length !== settings.selected.length || settings.selected.some((row, i) => ids[row - 1] !== settings.selectedRowIds![i]);
    if (mismatch) { store.toast("表格结构已变化，之前勾选的行已无法对应，请重新核对运行范围（运行记录保留）", 5600); return false; }
  }
  // 脚本节点：续跑 journal 按稳定镜头 ID 重新对齐当前顺序；镜头已删除的旧行不再参与；输入版本变了的行回到待跑。
  // 只跑部分镜头（onlyKeys）时，其它仍在当前稿里的镜头记录原样保留，避免重跑单镜把整批历史记录冲掉。
  const mapScriptJournalRow = (match: BatchRow) => {
    const jr = journal!.rows.find((r) => sameBatchTask(r, match));
    if (!jr) return { row: match.row, ...(match.shotId ? { shotId: match.shotId } : {}), ...(match.inputVersion ? { inputVersion: match.inputVersion } : {}), status: "pending" as const };
    const forced = !!onlySet && onlySet.has(keyOfRow(match));
    const changed = forced || (!!jr.inputVersion && !!match.inputVersion && jr.inputVersion !== match.inputVersion);
    return { ...jr, row: match.row, ...(match.shotId ? { shotId: match.shotId } : {}), ...(match.inputVersion ? { inputVersion: match.inputVersion } : {}), ...(changed ? { status: "pending" as const, taskId: undefined, error: undefined } : {}) };
  };
  const priorJournal = journal && hasScriptRows
    ? (() => {
      const mapped = todo.map(mapScriptJournalRow);
      if (!onlySet) return { ...journal, rows: mapped };
      const byShot = new Map(rows.filter((r) => !!r.shotId).map((r) => [r.shotId as string, r]));
      const kept = journal.rows.filter((r) => !!r.shotId && byShot.has(r.shotId) && !onlySet.has(r.shotId)).map((r) => {
        const cur = byShot.get(r.shotId as string)!;
        return { ...r, row: cur.row, ...(cur.inputVersion ? { inputVersion: cur.inputVersion } : {}) };
      });
      return { ...journal, rows: [...kept, ...mapped].sort((a, b) => a.row - b.row) };
    })()
    : journal;
  // 续跑：上次 journal 里没完成的行（且仍在本次范围内）
  const resumable = priorJournal && priorJournal.rows.some((r) => r.status !== "completed") ? priorJournal : null;
  // 上次整表已经全部跑完、这次又点了生成（resumable == null 且有旧 journal 全 completed）：
  // 以前是静默清空 journal 全量重跑，误触就会把整张表重新扣一遍费。这里先中文确认，
  // 取消直接返回 false 且不发任何请求；确认（或调用方显式传 allowFullRerun）才继续。
  // 有未完成 / 失败行时走续跑，照旧自动接上，不弹确认。
  if (!resumable && priorJournal && priorJournal.rows.length && priorJournal.rows.every((r) => r.status === "completed") && !opts.allowFullRerun) {
    const ok = await store.confirmAction(`这 ${todo.length} 行已全部生成完成，重新生成将消耗对应积分，是否全部重跑？`);
    if (!ok) { store.toast("已取消：没有重新生成，积分未消耗"); return false; }
  }
  // 每行复制一份再改：下面按 taskId 对账要改 status / taskId，不能改到文档里那份 journal
  const freshRows = todo.map((r) => ({ row: r.row, ...(r.shotId ? { shotId: r.shotId } : {}), ...(r.inputVersion ? { inputVersion: r.inputVersion } : {}), status: "pending" as const }));
  const forcedRows = onlySet ? new Set(todo.map((r) => r.row)) : null;
  const jr: BatchJournal = resumable
    ? { ...resumable, rows: resumable.rows.map((r) => {
      const forced = !!forcedRows && forcedRows.has(r.row);
      return { ...r, status: (forced || r.status === "running") ? "pending" as const : r.status, ...(forced ? { taskId: undefined, error: undefined } : {}) };
    }) }
    : { runId: uid("b"), rows: onlySet && journal
      ? [...journal.rows.filter((r) => !todo.some((t) => sameBatchTask(r, t))), ...freshRows]
      : freshRows };
  // 续跑对账：带 taskId 的行上次已经建过后端任务——成功的直接写回、还在跑的接上，失败的才重跑。
  // 不新建任务就不会重复扣费（以前重进画布会把这些行整行重新生成一遍）。
  const adopt = await adoptableRows(store, jr, todo);
  const pending = jr.rows.filter((r) => r.status !== "completed" && todo.some((t) => sameBatchTask(r, t))).sort((a, b) => a.row - b.row);
  if (!pending.length) { store.updateNode(id, (n) => withBatch(n, { journal: null })); return await runTableBatchNow(store, id, opts); }
  const conc = chain ? 1 : Math.min(settings.concurrency, pending.length);
  // 每行的参数（时长 / 比例 / 方式）和要提醒的地方，开跑前算一遍
  const reservedRefs = ownRefCount(store.state.doc, id, gen.kind as GenKind);
  const plans = new Map(todo.map((r) => [r.row, planRow(gen.kind as GenKind, g.params, m, r, reservedRefs)]));
  // 每行的提醒（参考图超上限被截 / 降级）落进 journal，跑完还能在批量面板复查，不只靠 toast
  jr.rows = jr.rows.map((x) => { const w = plans.get(x.row)?.warnings; return w && w.length ? { ...x, warn: w.join("；") } : x; });
  const notes = new Map<string, number[]>();
  for (const r of pending) for (const w of plans.get(r.row)?.warnings || []) notes.set(w, [...(notes.get(w) || []), r.row]);
  const noteText = [...notes].slice(0, 2).map(([w, rs]) => `第 ${rs.slice(0, 6).join("、")}${rs.length > 6 ? " 等" : ""} 行：${w}`).join("；");
  store.toast((resumable ? `继续上次未完成的 ${pending.length} 行，已完成的行跳过` : `已开始批量生成：${pending.length} 行，${chain ? "镜头串联逐行生成" : "并发 " + conc}`) + (fill ? "，结果会填回表格" : "") + (noteText ? "。" + noteText : ""), noteText ? 6000 : 2600);
  // 结果节点：每行一个，排在生成节点右侧一列；首次自动放置时为节点下方展开的编辑器预留空间（按当前缩放换算世界坐标），并避开已有节点
  const doc = store.state.doc;
  const colX = Math.max(gen.x + gen.w + 120, panelRightOfNode(store, gen) ?? -Infinity);
  const existingY = doc.nodes.filter((n) => (n.data as any)?.batchOf === id).map((n) => n.y + n.h + 24 + 40);
  let y = Math.max(gen.y, ...existingY);
  const created: CanvasNode[] = []; const edges = [];
  const overlapsAny = (xx: number, yy: number, ww: number, hh: number) => [...doc.nodes, ...created].some((o) => o.id !== id && o.x < xx + ww + 20 && o.x + o.w + 20 > xx && o.y < yy + hh + 20 && o.y + o.h + 20 > yy);
  // 按（这一行的）比例预估出图后的尺寸来排行间距（出图后节点会按比例长高，按原高度排会互相压住）
  const boxOf = (ratio: unknown) => (gen.kind === "image" || gen.kind === "video") ? fitMediaBox(gen.w, ratioOf(ratio) ?? 0, 1) : null;
  for (const r of pending) {
    const row = todo.find((t) => sameBatchTask(r, t))!;
    // 已有结果节点就复用：脚本按 shotId；通用表必须 tableRowId 与当前行身份一致，旧结果缺身份不覆盖也不顶替
    const matchesRow = (n: CanvasNode) => {
      const d = (n.data || {}) as { batchOf?: unknown; tableRow?: unknown; tableId?: unknown; tableRowId?: unknown; scriptOf?: { shotId?: unknown } };
      if (d.batchOf !== id) return false;
      if (r.shotId) return d.scriptOf?.shotId === r.shotId;
      return Number(d.tableRow) === r.row && !!row.rowId && d.tableRowId === row.rowId && d.tableId === row.tableId;
    };
    let reused = r.nodeId ? store.node(r.nodeId) : undefined;
    if (reused && !matchesRow(reused)) reused = undefined;
    if (!reused) reused = doc.nodes.find(matchesRow);
    if (reused) { r.nodeId = reused.id; continue; }
    const params = plans.get(row.row)?.params || g.params; const box = boxOf((params as { ratio?: string }).ratio);
    const rowW = box ? box.w : gen.w; const rowH = box ? box.h : gen.h;
    const rowPlanWarn = plans.get(row.row)?.warnings;
    const rowSig = r.shotId ? "" : rowRequestKey(store.state.doc, id, row);
    let rowY = y;
    for (let tries = 0; tries < 60 && overlapsAny(colX, rowY, rowW, rowH); tries++) {
      const hits = [...doc.nodes, ...created].filter((o) => o.id !== id && o.x < colX + rowW + 20 && o.x + o.w + 20 > colX && o.y < rowY + rowH + 20 && o.y + o.h + 20 > rowY);
      rowY = Math.max(...hits.map((o) => o.y + o.h + 24 + 40));
    }
    const c = withGen({ id: uid("n"), kind: gen.kind, x: colX, y: rowY, w: rowW, h: rowH, text: "", data: { batchOf: id, tableRow: r.row, ...(r.shotId ? { scriptOf: { tableId: row.tableId, shotId: r.shotId, inputVersion: r.inputVersion, runId: jr.runId } } : { tableId: row.tableId, ...(row.rowId ? { tableRowId: row.rowId } : {}), ...(rowSig ? { rowSig } : {}) }), ...(row.text ? { rowText: row.text } : {}), ...(rowPlanWarn && rowPlanWarn.length ? { rowWarn: rowPlanWarn.join("；") } : {}) } }, { title: `${g.title} · ${row.label || "行" + r.row}`, prompt: g.prompt, params: JSON.parse(JSON.stringify(params)), hist: [], hi: 0, order: [] });
    y = rowY + rowH + 24 + 40; r.nodeId = c.id; created.push(c); edges.push({ id: uid("e"), from: id, to: c.id });
  }
  if (created.length) store.addNodes(created, edges);
  store.updateNode(id, (n) => withBatch(n, { journal: jr }));
  const abort = new AbortController(); let done = 0; let stop = false; const failed: number[] = [];
  store.setRun(id, { status: "running", progress: .02, abort, startedAt: Date.now(), batch: { done: 0, total: pending.length } });
  const setRow = (row: number, patch: Partial<BatchJournal["rows"][number]>) => { jr.rows = jr.rows.map((x) => (x.row === row ? { ...x, ...patch } : x)); store.updateNode(id, (n) => withBatch(n, { journal: { ...jr } })); };
  let cursor = 0;
  /**
   * 上游限流（429）的处理：这一行退避重试最多 2 次，并把后面每一行的开跑时间往后推（批量自动限并发）。
   * 以前一行撞 429 直接就判失败，11 行并发 3 打免费模型时最容易「8 行图 + 3 行限流」整批废掉。
   */
  const RATE_LIMIT_RETRIES = 2;
  const RATE_LIMIT_PACE_MS = 6000;
  const rateLimited = (node: CanvasNode | undefined) => {
    const gg = node ? genOf(node) : null;
    return String(gg?.errCode || "") === "RATE_LIMITED" || /429|限流|rate.?limit/i.test(String(gg?.err || ""));
  };
  let nextStartAt = 0;
  const pace = async () => {
    const left = nextStartAt - Date.now();
    if (left > 0) await new Promise((r) => setTimeout(r, left));
  };
  /** 接上这一行上次的后端任务（不新建任务）：结果已经在文档里就只补状态 */
  const adoptRow = async (target: CanvasNode, task: CanvasTask): Promise<string | undefined> => {
    if (genOf(target).hist.some((out) => out.meta?.runId === task.taskId)) return undefined;
    const resumeTask = store.backend.resumeTask;
    if (!resumeTask) return "当前后端不支持接任务，请重新生成";
    const rowAbort = new AbortController();
    const onParentAbort = () => rowAbort.abort();
    abort.signal.addEventListener("abort", onParentAbort);
    store.setRun(target.id, { status: "running", progress: .02, abort: rowAbort, startedAt: Date.now(), runId: task.taskId });
    try {
      const outputs = await resumeTask(task, (e) => {
        if (e.type === "progress") store.patchRun(target.id, { progress: clamp(e.progress, .02, .99) });
        else if (e.type === "preview") store.patchRun(target.id, { previewUrl: e.url, previewExpiresAt: e.expiresAt });
        else if (e.type === "stage") store.patchRun(target.id, { label: e.label, ...(typeof e.progress === "number" ? { stageProgress: e.progress } : {}) });
      }, rowAbort.signal);
      const cur = store.node(target.id); if (!cur) return "这一行的结果节点已被删除";
      const draft = cur.kind === "video" && draftActive(genOf(cur).params as VideoParams, store.modelOf(cur));
      await applyRunResult(store, target.id, cur.kind as GenKind, outputs, { draft, prompt: genOf(cur).prompt });
      store.patchGen(target.id, { taskId: undefined });
      return undefined;
    } catch (err) {
      // 任务失败 / 写回失败：错误记在这一行；taskId 留着，下次进来先对账，不会白花一次生成
      const { err: msg, errCode } = nodeError(err);
      return msg || errCode || "接上次的任务失败";
    } finally {
      abort.signal.removeEventListener("abort", onParentAbort);
      store.setRun(target.id, null);
    }
  };
  /**
   * 跑一行：成功返回 undefined，失败返回人话错误。绝不往外抛——一行出错不能拖垮整批
   * （以前 Promise.all 直接 reject，收尾的 setRun(null) 与 journal 落盘全被跳过，
   * 这一行永远停在 running，重进画布又按 running 重新生成一遍＝白花积分）。
   */
  const runRow = async (jrow: BatchJournal["rows"][number]): Promise<string | undefined> => {
    const found = todo.find((t) => sameBatchTask(jrow, t));
    const target = jrow.nodeId ? store.node(jrow.nodeId) : undefined;
    if (!found || !target) return "这一行的结果节点已被删除";
    let row: BatchRow = found;
    const scriptRowValid = () => {
      if (!found.shotId) return { ok: true, row: found };
      const nowRows = batchRows(store.state.doc, id);
      const cur = nowRows.find((t) => t.shotId === found.shotId);
      return cur && cur.inputVersion === found.inputVersion ? { ok: true, row: cur } : { ok: false, row: null };
    };
    const genericRowValid = () => {
      if (found.shotId) return true;
      const tn = store.node(found.tableId);
      const ids = tn ? rowIdsOf(tableOf(tn)) : null;
      return !!found.rowId && !!ids && ids[found.row - 1] === found.rowId;
    };
    if (found.shotId) {
      const valid = scriptRowValid();
      if (!valid.ok) return "镜头已删除或输入已变更，本次未生成";
    }
    const histLenBefore = target ? genOf(target).hist.length : 0;
    await pace();
    setRow(jrow.row, { status: "running" });
    // 续跑：这一行上次已经建过后端任务 → 先接任务，绝不重新生成
    const next = adopt.get(jrow.row);
    if (next) return adoptRow(target, next);
    // 通用表：发新请求前核对当前表同一位置仍是原行身份，结构变了就不发这次请求
    if (!genericRowValid()) return "表格结构已变化，原行无法确认，本次未生成";
    // 镜头串联：这一行没有首帧时，接上一行（已完成）视频的最后一帧
    if (chain && !rowHasFirst(row)) { const tail = await chainFrame(store, jr, todo, row.row); if (tail) row = { ...row, media: [...row.media, tail] }; }
    // 原图比例但这一行没有可量尺寸的图：在 journal 里留一句提醒（不静默按 1:1 生成）
    if (gen.kind === "image" && isAdaptiveRatio((plans.get(row.row)?.params as { ratio?: string; }).ratio)) {
      const rowImage = (row.media || []).find((x) => x.kind === "image");
      const upstreamBox = sourceBoxInDoc(store.state.doc, gen, gen.kind);
      if (!rowImage && !upstreamBox) setRow(jrow.row, { warn: "这一行没有参考图，原图比例按 1:1 生成" });
    }
    const req = buildRequest(store, gen, row, { excludeSelfRefs: opts.excludeSelfRefs }); if (!req) return "无法组装请求";
    const rowReq = { ...req, nodeId: target.id };
    const rowSig = found.shotId ? "" : rowRequestKey(store.state.doc, id, row);
    store.updateNode(target.id, (n) => ({ ...n, data: { ...(n.data as object), frozen: rowReq, ...(found.shotId ? {} : { tableId: found.tableId, ...(found.rowId ? { tableRowId: found.rowId } : {}), ...(rowSig ? { rowSig } : {}) }) } }));
    const onParentAbort = () => store.stopRun(target.id); abort.signal.addEventListener("abort", onParentAbort);
    try {
      const runOne = () => execute(store, store.node(target.id)!, rowReq, `${g.title} · ${row.label || "行" + jrow.row}`,
        { onStart: (taskId) => setRow(jrow.row, { taskId }) });
      let ok = await runOne(); let attempts = 0;
      const waitMs = () => RATE_LIMIT_PACE_MS * Math.max(1, attempts);
      while (!ok && attempts < RATE_LIMIT_RETRIES && !abort.signal.aborted && rateLimited(store.node(target.id))) {
        attempts += 1;
        setRow(jrow.row, { status: "running", retry: attempts, error: undefined });
        nextStartAt = Math.max(nextStartAt, Date.now() + waitMs());
        store.toast(`第 ${jrow.row} 行被上游限流，${Math.round(waitMs() / 1000)} 秒后重试（${attempts}/${RATE_LIMIT_RETRIES}），后面的行也放慢`, 3600);
        await new Promise((r) => setTimeout(r, waitMs()));
        ok = await runOne();
      }
      if (ok) {
        // 脚本镜头：迟到 / 换序 / 删行后按稳定 shotId + 输入版本核对；不匹配就绝不写回当前稿
        if (found.shotId) {
          const valid = scriptRowValid();
          if (!valid.ok) return "镜头已删除或输入已变更，本次结果未写回当前稿";
          const after = store.node(target.id);
          if (after) {
            const freshOuts = genOf(after).hist.slice(histLenBefore);
            // 视频结果：urls 只放真实视频地址；封面 frame 单独存 posters（与 urls 同下标），只作 poster / 缩略图
            let urls: string[] = []; let posters: string[] | undefined;
            if (gen.kind === "video") {
              const pairs: Array<{ url: string; poster: string }> = [];
              for (const o of freshOuts) { const u = String(o.url || "").trim(); if (!u || pairs.some((p) => p.url === u)) continue; pairs.push({ url: u, poster: String(o.frame || "").trim() }); }
              urls = pairs.map((p) => p.url);
              if (pairs.some((p) => p.poster)) posters = pairs.map((p) => p.poster);
            } else urls = freshOuts.map((o) => o.url || "").filter(Boolean);
            const tableNode = store.node(found.tableId);
            if (urls.length && tableNode && isScriptNode(tableNode)) {
              store.updateNode(found.tableId, (n) => withScriptGenerator(n, applyScriptBatchResult(scriptOf(n), { shotId: found.shotId!, kind: gen.kind as "image" | "video", inputVersion: found.inputVersion || "", nodeId: target.id, runId: jr.runId, ...(jrow.taskId ? { taskId: jrow.taskId } : {}), urls, ...(posters ? { posters } : {}), at: Date.now() })));
            }
          }
        }
        // 通用表：迟到结果写回前再核一次行身份；结构已变只保留在画布结果节点，不污染当前表格
        if (!found.shotId && !genericRowValid()) {
          setRow(jrow.row, { warn: "表格结构已变化，结果只保留在画布结果节点，未回填当前表格" });
          return undefined;
        }
        // 重跑复用同一结果节点时刷新运行时行文本：原行改过再成功后不再被标成「上次结果」
        store.updateNode(target.id, (n) => ({ ...n, data: { ...(n.data as object), rowText: row.text } }));
        return undefined;
      }
      const after = store.node(target.id);
      return (after ? genOf(after).err : "") || "生成失败";
    } finally {
      abort.signal.removeEventListener("abort", onParentAbort);
    }
  };
  const worker = async () => {
    while (cursor < pending.length && !stop && !abort.signal.aborted) {
      const jrow = pending[cursor++];
      // 单行异常只判这一行失败：记录进 journal 后继续跑别的行
      let rowError: string | undefined;
      try { rowError = await runRow(jrow); }
      catch (err) { rowError = nodeError(err).err || "生成失败"; }
      done += 1; store.patchRun(id, { progress: done / pending.length, batch: { done, total: pending.length } });
      if (!rowError) {
        setRow(jrow.row, { status: "completed", error: undefined });
        if (fill && jrow.nodeId) {
          const tr = todo.find((t) => sameBatchTask(jrow, t));
          const filled = fillBack(store, fill, jrow.row, jrow.nodeId, tr?.rowId);
          const tnNow = store.node(fill.table);
          const idsNow = tnNow ? rowIdsOf(tableOf(tnNow)) : null;
          if (!filled && tr?.rowId && idsNow?.[jrow.row - 1] !== tr.rowId) setRow(jrow.row, { warn: "表格结构已变化，结果只保留在画布结果节点，未回填当前表格" });
        }
      } else {
        failed.push(jrow.row);
        setRow(jrow.row, { status: "failed", error: rowError });
        if (settings.failure === "stop") stop = true;
      }
    }
  };
  try {
    // 兜一层：worker 万一还是抛了，也不能让 Promise.all 把后面的收尾全跳过
    await Promise.all(Array.from({ length: conc }, () => worker().catch(() => undefined)));
  } finally {
    // 正常跑完 / 用户停止 / 中途异常：运行态一定收干净，journal 一定落盘
    store.setRun(id, null);
    store.updateNode(id, (n) => withBatch(n, { journal: { ...jr } }));
  }
  store.toast(abort.signal.aborted ? `已停止：完成 ${done - failed.length} 行，剩下的行再点生成会接着跑` : failed.length ? `批量生成未全部完成：计划 ${pending.length}，成功 ${pending.length - failed.length}，失败 ${failed.length}（第 ${failed.join("、")} 行）。再点生成只重跑失败的行` : `批量生成完成：${pending.length} 行` + (fill ? "，已填回表格" : ""), 4200);
  return !failed.length;
}

/** 图片批量：把这一行的结果写进表格的回填列（首帧列）；rowId 对不上时不写，绝不把迟到结果回填错行 */
function fillBack(store: CanvasStore, fill: FillTarget, row: number, resultId: string, rowId?: string): boolean {
  const url = outOf(store.node(resultId)!)?.url; const tn = store.node(fill.table);
  if (!url || !tn) return false;
  let wrote = false;
  store.updateNode(fill.table, (n) => {
    const t = tableOf(n); if (fill.col >= t.columns.length) return n;
    const ids = rowIdsOf(t);
    if (rowId && ids?.[row - 1] !== rowId) return n;
    const rows = t.rows.map((r) => [...r]); while (rows.length < row) rows.push(t.columns.map(() => "")); rows[row - 1][fill.col] = url;
    wrote = true;
    return withTable(n, { ...t, rows });
  });
  return wrote;
}

/** 镜头串联：上一行（本次范围内、已完成）视频的最后一帧，存进资源库后作为这一行的首帧 */
async function chainFrame(store: CanvasStore, jr: BatchJournal, todo: BatchRow[], row: number) {
  const prev = todo.filter((t) => t.row < row).pop(); if (!prev) return null;
  const j = jr.rows.find((r) => r.row === prev.row); const pn = j?.status === "completed" ? store.node(j.nodeId) : undefined;
  const po = pn ? outOf(pn) : null; if (!pn || !(po?.url || po?.frame)) return null;
  const data = store.grabFrame ? await store.grabFrame(pn.id, "last").catch(() => "") : "";
  if (!data) return null;
  const url = data.startsWith("data:") ? await store.backend.importAsset(store.state.canvasId, data, `${genOf(pn).title} · 尾帧`) : data;
  return { nodeId: `chain:${pn.id}`, kind: "image" as const, title: `${genOf(pn).title} · 尾帧`, src: url, url, as: "first" as const };
}

/* ---------- 分组运行（TapNow Run Group） ---------- */
export type GroupPlan = {
  /** 按依赖分层：同一层互不依赖，可以并行 */
  levels: string[][];
  total: number;
  /** 预计调用次数（张数 / 次数都算进去）、按类型、按模型 */
  calls: number;
  byKind: Record<GenKind, number>;
  byModel: Array<{ name: string; calls: number }>;
  /** 预计耗时（秒，按每层最慢的节点累加） */
  secs: number;
  /** 跳过的节点及原因（手写 / 上传 / 没提示词 / 组外上游没结果 / 没模型） */
  skipped: Array<{ id: string; title: string; why: string }>;
  /** 范围里已经有结果的节点数（确认框里决定要不要显示「只跑没结果的」） */
  hasOut: number;
};

/** 节点一次运行会产出几份结果（图片张数 / 视频次数），用于预估消耗 */
export function callsOf(n: CanvasNode): number {
  const p = genOf(n).params as Partial<ImageParams & VideoParams>;
  if (n.kind === "image") return Math.max(1, Number(p.count) || 1);
  if (n.kind === "video") return Math.max(1, Number(p.times) || 1);
  return 1;
}

export type PlanOpts = {
  /** 只运行还没有结果的节点（已有结果的直接给下游用） */
  onlyMissing?: boolean;
};

export function planGroup(store: CanvasStore, ids: string[], opts: PlanOpts = {}): GroupPlan {
  const doc = store.state.doc; const inGroup = new Set(ids);
  const skipped: GroupPlan["skipped"] = []; const run = new Set<string>(); let hasOut = 0;
  for (const id of ids) {
    const n = store.node(id); if (!n || !isGenKind(n.kind)) continue;
    const g = genOf(n); const ins = expandGroupInputs(doc, inputsOf(doc, id));
    if (g.manual || g.uploaded) continue; // 手写文本 / 上传素材本身就是结果，不算跳过
    if (outOf(n)) { hasOut++; if (opts.onlyMissing) continue; }
    if (!g.prompt.trim() && !ins.length) { skipped.push({ id, title: g.title, why: "没有提示词也没有输入" }); continue; }
    if (!store.modelOf(n)) { skipped.push({ id, title: g.title, why: "没有可用模型" }); continue; }
    run.add(id);
  }
  // 组外上游没结果：这个节点和它在组内的下游都跑不了
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of [...run]) {
      const bad = expandGroupInputs(doc, inputsOf(doc, id)).find((x) => isGenKind(x.node.kind) && !outOf(x.node) && !(inGroup.has(x.node.id) && run.has(x.node.id)));
      if (bad) { run.delete(id); skipped.push({ id, title: genOf(store.node(id)!).title, why: `上游「${genOf(bad.node).title}」还没有结果` }); changed = true; }
    }
  }
  // 分层（Kahn）：只看组内、要运行的节点之间的依赖
  const levels: string[][] = []; const done = new Set<string>(); let left = [...run];
  while (left.length) {
    const lv = left.filter((id) => expandGroupInputs(doc, inputsOf(doc, id)).every((x) => !run.has(x.node.id) || done.has(x.node.id)));
    if (!lv.length) break; // 不会成环（连线时已禁止），保险起见
    levels.push(lv); lv.forEach((id) => done.add(id)); left = left.filter((id) => !done.has(id));
  }
  const byKind: Record<GenKind, number> = { text: 0, image: 0, video: 0, audio: 0 }; const models = new Map<string, number>(); let calls = 0; let secs = 0;
  for (const lv of levels) {
    let slow = 0;
    for (const id of lv) { const n = store.node(id)!; const c = callsOf(n); const m = store.modelOf(n)!; calls += c; byKind[n.kind as GenKind] += c; models.set(m.name, (models.get(m.name) || 0) + c); slow = Math.max(slow, m.secs || 10); }
    secs += slow;
  }
  return { levels, total: done.size, calls, byKind, byModel: [...models].map(([name, c]) => ({ name, calls: c })).sort((a, b) => b.calls - a.calls), secs, skipped, hasOut };
}

/** 按计划逐层运行：同层并行；某个节点失败时，它在组内的下游不再运行。
 *  key 用来登记进度（分组头 / 顶部进度条显示），stopGroup(key) 可以中途停下 */
export async function runGroup(store: CanvasStore, plan: GroupPlan, meta: { key?: string; label?: string } = {}): Promise<{ ok: number; failed: number; skipped: number; stopped: boolean }> {
  const key = meta.key || "run:" + Date.now();
  const failed = new Set<string>(); let ok = 0; let skippedDown = 0;
  const all = plan.levels.flat();
  store.setBatch(key, { key, label: meta.label || "分组", total: all.length, done: 0, failed: 0, queued: all, stopped: false, startedAt: Date.now() });
  const blocked = (id: string) => expandGroupInputs(store.state.doc, inputsOf(store.state.doc, id)).some((x) => failed.has(x.node.id));
  const stopped = () => !!store.state.batches[key]?.stopped;
  const tick = (id: string) => { const b = store.state.batches[key]; if (b) store.patchBatch(key, { done: ok, failed: failed.size - skippedDown, queued: b.queued.filter((x) => x !== id) }); };
  let st = false;
  try {
    for (const lv of plan.levels) {
      if (stopped()) break;
      await Promise.all(lv.map(async (id) => {
        if (!store.node(id) || stopped()) return;
        if (blocked(id)) { failed.add(id); skippedDown++; tick(id); return; }
        const res = await runNode(store, id, { chain: true }).catch(() => false);
        if (!res) failed.add(id); else ok++;
        tick(id);
      }));
    }
  } finally {
    st = stopped(); store.setBatch(key, null);
  }
  return { ok, failed: failed.size - skippedDown, skipped: skippedDown, stopped: st };
}

/** 停止一键运行：正在跑的节点中止，后面的不再开始 */
export function stopGroup(store: CanvasStore, key: string) {
  const b = store.state.batches[key]; if (!b) return;
  store.patchBatch(key, { stopped: true });
  for (const id of b.queued) store.stopRun(id);
}
