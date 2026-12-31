/** 公共模型菜单：供应商 → 模型（支持搜索 / 能力标签 / 全部可用模型目录）。文本、图片、视频、音频与脚本共用。 */
import { TYPE_LABEL, videoDurationTagLabel, type GenKind, type ModelSpec } from "../model";
import type { Ctl } from "./ctx";
import { ComboMenu } from "./combo";
import { VendorLogo } from "./VendorLogo";
import { Icon } from "./Icon";
import { openPop } from "./overlay";
import { openModelCatalog } from "./ModelCatalog";

export type OpenModelMenuOptions = {
  ctl: Ctl;
  kind: GenKind;
  anchor: Element;
  currentId?: string;
  getCurrentId?: () => string | undefined;
  /** 选中模型后的落盘回调（调用方负责更新节点 / 脚本数据） */
  onPick: (spec: ModelSpec) => void;
  /** 从「全部可用模型」里移除当前节点正在用的模型时的回调 */
  onCurrentRemoved?: () => void;
  /** 模型项的补充说明（默认沿用文本 / 图片 / 视频的原说明） */
  itemNote?: (spec: ModelSpec) => string;
};

export function openModelMenu(opts: OpenModelMenuOptions) {
  const { ctl, kind, anchor } = opts; const store = ctl.store;
  const list = store.modelsOf(kind);
  const vendorOf = (x: ModelSpec) => x.vendor.trim() || "未命名供应商";
  const vendors = [...new Set(list.map(vendorOf))];
  const providerIdOf = (vendor: string) => { const hit = list.find((x) => vendorOf(x) === vendor); return hit ? String(hit.id).split("::")[0] : ""; };
  const currentModel = () => { const id = opts.getCurrentId ? opts.getCurrentId() : opts.currentId; return list.find((x) => x.id === id); };
  const showCatalog = (vendor: string) => {
    const providerId = providerIdOf(vendor);
    if (!providerId) return;
    openModelCatalog({
      anchor, providerId, providerName: vendor, kind, models: list,
      onBack: () => showModels(vendor),
      onPick: (pick) => {
        void (async () => {
          await store.reloadModels();
          if (pick.type === "remove") { opts.onCurrentRemoved?.(); return; }
          if (pick.kind !== kind) {
            store.toast("已加入" + TYPE_LABEL[pick.kind] + "模型清单：" + pick.model + "，换到" + TYPE_LABEL[pick.kind] + "节点就能选");
            return;
          }
          const spec = store.modelsOf(kind).find((x) => x.id === pick.provider + "::" + pick.model);
          if (!spec) return;
          store.rememberModel(kind, spec.id);
          opts.onPick(spec);
        })();
      },
    });
  };
  const defaultNote = (x: ModelSpec) => x.vendor
    + (kind === "image" ? ` · ${x.i2i ? "最多 " + x.maxRefs + " 张参考图" + (x.refsInferred ? "（上限未验证）" : "") : "仅文生图"}`
      : kind === "video" ? "" : kind === "text" ? (x.vision === false ? " · 不读图" : "") : "");
  const showModels = (vendor: string) => openPop(anchor, (close) => <ComboMenu
    autoFocus
    empty={<span>{list.filter((x) => vendorOf(x) === vendor).length ? "没有匹配的模型" : "这个供应商还没有模型"}</span>}
    footer={kind === "image" || kind === "video" ? <button className="mi" data-model-all onClick={() => showCatalog(vendor)}><Icon name="download" size="s" /><span style={{ flex: 1 }}>全部可用模型<span className="d">从 {vendor} 拉一份上游目录，只加进这台设备的可选清单</span></span></button> : undefined}
    header={<>
      <button className="mi" data-model-back aria-label="返回供应商列表" onClick={showProviders}><Icon name="left" size="s" /><span style={{ flex: 1 }}>{vendor}<span className="d">返回供应商列表</span></span></button>
      <div className="msep" />
    </>}
    itemAttrs={(x) => ({ "data-v": x.id })}
    itemClassName={(x) => "mi combo-item" + (x.id === currentModel()?.id ? " on" : "")}
    items={list.filter((x) => vendorOf(x) === vendor)}
    label={(x) => x.name}
    onPick={(x) => { close(); store.rememberModel(kind, x.id); opts.onPick(x); }}
    renderItem={(x) => <><VendorLogo name={x.vendor} model={x.name} size={14} /><span style={{ flex: 1 }}><span style={{ display: "flex", gap: 6, alignItems: "center" }}>{x.name}{x.tags.map((t) => <span key={t} className={"tag" + (t === "NEW" ? " new" : "")}>{t}</span>)}{x.specSource === "guess" ? <span className="tag" data-spec-source="guess" title="服务商没有提供该模型的参数规格，下面的比例 / 档位 / 选项是按模型名推断的，以实际生成为准">未验证</span> : null}{x.capsUnverified ? <span className="tag" data-spec-source="stale" title="能力表（/api/model-caps）这次超时没拿到：下面的参数是按模型名兜底的，后台拿到后会重载">能力未校验</span> : null}{x.refsInferred ? <span className="tag" data-refs-inferred title="服务商没有声明参考图上限：面板按保守值处理，实际能力以服务端为准">参考图未验证</span> : null}{x.extra ? <span className="tag" data-model-origin="extra" title="在这台设备的下拉里加的：设置里的模型清单没有它，删掉本地记录即还原">清单外</span> : x.unlisted ? <span className="tag" data-model-origin="builtin" title="后端有该模型的参数规格，但没登记进「设置 → API」的模型清单">内置</span> : null}</span>
      {kind === "video" ? <span className="mtags">{x.res?.length && !x.tags.some((t) => t.toLowerCase() === x.res![x.res!.length - 1].toLowerCase()) ? <span className="tag">{x.res[x.res.length - 1]}</span> : null}{x.durs?.length ? <span className="tag tnum">{videoDurationTagLabel(x.durs)}</span> : null}{x.audio ? <span className="tag"><Icon name="audio" size="xs" /></span> : null}<span className="tag">{(x.modes || []).length} 种方式</span></span> : null}
      <span className="d">{opts.itemNote ? opts.itemNote(x) : defaultNote(x)}{x.specSource === "guess" ? " · 参数按名字推断" : ""}</span></span></>}
    searchPlaceholder="搜索模型"
    searchable
  />, "up", "left", "model-pop combo-pop node-picker");
  const cur = currentModel(); const currentVendor = cur ? vendorOf(cur) : "";
  const showProviders = () => openPop(anchor, (close) => <ComboMenu
    autoFocus
    empty={<span>还没有配置{TYPE_LABEL[kind]}模型</span>}
    footer={ctl.host.openModelSettings ? <button className="mi" onClick={() => { close(); ctl.host.openModelSettings!(); }}><Icon name="settings" size="s" />模型设置</button> : undefined}
    header={<div className="mh">{TYPE_LABEL[kind]}模型 · 选择供应商</div>}
    itemAttrs={(vendor) => ({ "data-vendor": vendor })}
    itemClassName={(vendor) => "mi combo-item" + (vendor === currentVendor ? " on" : "")}
    items={vendors}
    label={(vendor) => vendor}
    onPick={(vendor) => showModels(vendor)}
    renderItem={(vendor) => <><VendorLogo name={vendor} size={16} /><span style={{ flex: 1 }}>{vendor}<span className="d">{list.filter((x) => vendorOf(x) === vendor).length} 个模型</span></span>{vendor === currentVendor ? null : <Icon name="right" size="s" />}</>}
    searchPlaceholder="搜索供应商"
    searchable
  />, "up", "left", "model-pop combo-pop node-picker");
  return showProviders();
}
