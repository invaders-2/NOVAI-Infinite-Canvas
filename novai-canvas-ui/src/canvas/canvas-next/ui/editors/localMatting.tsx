/**
 * 本地抠图（免费 · 离线）：组件和模型都按需装在本机，首次使用由用户自己下载。
 * 一个弹窗走完：缺组件 → 问一次 → 装 → 缺模型 → 下载（断点续传）→ 自动开始抠图。
 * 组件工装就是拆分图层那套 /api/split/deps*；失败和取消都留在弹窗里说原因，
 * 每一屏都给「改用云端」的出口（云端开箱即用、按张计费）。
 */
import { useEffect, useRef, useState } from "react";
import type { MattingModelStatus } from "../../backend/types";
import type { Ctl } from "../ctx";
import { Icon } from "../Icon";
import { ModalHead, openModal } from "../overlay";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function etaText(sec: number) {
  if (!(sec > 0)) return "";
  return sec < 60 ? `剩余约 ${Math.round(sec)} 秒` : `剩余约 ${Math.ceil(sec / 60)} 分钟`;
}

/** /api/split/deps 的响应（server/routes/pydeps.py）：missing 非空就说明还缺组件 */
type SplitDepsInfo = { missing?: string[]; installed?: string[]; total_mb?: number; sources_ready?: boolean; source?: string };

async function readDeps(): Promise<SplitDepsInfo> {
  let res: Response;
  try {
    res = await fetch("/api/split/deps", { cache: "no-store" });
  } catch {
    throw new Error("连不上后端，组件检查失败；可以改用云端抠图");
  }
  if (!res.ok) throw new Error(`组件检查失败（HTTP ${res.status}）；可以改用云端抠图`);
  const body = (await res.json().catch(() => null)) as SplitDepsInfo | null;
  if (!body) throw new Error("组件检查失败，稍后再试；可以改用云端抠图");
  return body;
}

type LocalHooks = {
  /** 组件和模型都齐了：真正发本地抠图（mode:'local'） */
  run: () => void;
  /** 用户放弃本地：改走云端抠图（按张计费） */
  cloud: () => void;
};

export function openLocalMatting(ctl: Ctl, hooks: LocalHooks) {
  openModal((close) => <LocalMattingFlow ctl={ctl} hooks={hooks} close={close} />, "mm");
}

/** 组件和模型分两屏，内容都放在同一个弹窗里，装完 / 下完自动往下走 */
function LocalMattingFlow({ ctl, hooks, close }: { ctl: Ctl; hooks: LocalHooks; close: () => void }) {
  const [stage, setStage] = useState<"deps" | "model">("deps");
  if (stage === "deps") return <LocalDepsStage cloud={hooks.cloud} close={close} onReady={() => setStage("model")} />;
  return <MattingModelModal ctl={ctl} run={hooks.run} cloud={hooks.cloud} close={close} />;
}

/** 组件安装：查 /api/split/deps → 缺就弹窗问一次 → POST /install → 轮询 /status；齐了交给模型那步 */
function LocalDepsStage({ onReady, cloud, close }: { onReady: () => void; cloud: () => void; close: () => void }) {
  const [phase, setPhase] = useState<"checking" | "ask" | "installing" | "error">("checking");
  const [deps, setDeps] = useState<SplitDepsInfo | null>(null);
  const [percent, setPercent] = useState(0);
  const [err, setErr] = useState("");
  const alive = useRef(true); const polling = useRef(false);
  /** 出错后「重试」该重做哪一步：检查失败就重查，安装失败就重装 */
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    alive.current = true;
    void check();
    return () => { alive.current = false; };
  }, []);

  async function check() {
    setPhase("checking"); setErr("");
    try {
      const next = await readDeps();
      if (!alive.current) return;
      if (!next.missing?.length) { onReady(); return; }
      setDeps(next); setPhase("ask");
    } catch (e) {
      if (!alive.current) return;
      setErr(e instanceof Error ? e.message : "组件检查失败，稍后再试；可以改用云端抠图");
      retry.current = () => void check();
      setPhase("error");
    }
  }

  async function install() {
    setPercent(0); setErr(""); setPhase("installing");
    try {
      const res = await fetch("/api/split/deps/install", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok === false) throw new Error(body.message || body.error || "组件下载失败，稍后重试；可以改用云端抠图");
    } catch (e) {
      if (!alive.current) return;
      setErr(e instanceof Error ? e.message : "组件下载失败，稍后重试；可以改用云端抠图");
      retry.current = () => void install();
      setPhase("error");
      return;
    }
    void poll();
  }

  /** 安装进度每秒不到一轮地轮询：done 直接进模型那步，error 留在弹窗里显示后端原因 */
  async function poll() {
    if (polling.current) return;
    polling.current = true;
    while (alive.current) {
      await wait(800);
      if (!alive.current) break;
      try {
        const res = await fetch("/api/split/deps/status", { cache: "no-store" });
        const s = await res.json();
        if (!alive.current) break;
        if (s.state === "done") { polling.current = false; onReady(); return; }
        if (s.state === "error") {
          polling.current = false;
          setErr(String(s.message || s.error || "组件安装失败，检查网络后重试；可以改用云端抠图"));
          retry.current = () => void install();
          setPhase("error");
          return;
        }
        setPercent(Number(s.percent) || 0);
      } catch { /* 轮询失败不改变状态，下一轮再试 */ }
    }
    polling.current = false;
  }

  const size = Math.max(1, Math.round(Number(deps?.total_mb) || 0));
  const missing = (deps?.missing || []).join("、");
  const noSource = deps?.sources_ready === false;
  return <><ModalHead title="本地抠图组件" /><div className="mbd">
    {phase === "checking" ? <p className="mm-text">正在检查本机组件…</p> : null}
    {phase === "ask" ? <>
      <p className="mm-text">本地抠图需要先把 AI 组件装到本机：约 {size} MB（{missing}）。</p>
      <p className="mm-text">只装一次，之后离线可用、不花积分；装完会接着下载抠图模型。</p>
      {noSource ? <p className="mm-err"><Icon name="alert" size="s" />当前安装包没有配置组件下载源，装不了；先改用云端抠图</p> : null}
    </> : null}
    {phase === "installing" ? <>
      <div className="mm-bar"><i style={{ width: Math.max(0, Math.min(100, percent)) + "%" }} /></div>
      <div className="mm-meta"><span>正在安装组件…</span><span>{percent}%</span></div>
      <p className="mm-text">安装期间可以点「后台继续」，装完再点「本地抠图」会接着往下走。</p>
    </> : null}
    {phase === "error" ? <p className="mm-err"><Icon name="alert" size="s" />{err}</p> : null}
    <div className="mm-acts">
      {phase !== "installing" ? <button className="btn" data-k="matting-cloud" onClick={() => { close(); cloud(); }}>改用云端</button> : null}
      {phase === "installing" ? <>
        <button className="btn" data-split-deps="close" onClick={close}>后台继续</button>
      </> : <>
        <button className="btn" data-split-deps="cancel" onClick={close}>取消</button>
        <button className="btn solid" data-split-deps="install" data-k="matting-deps-install" disabled={noSource}
          onClick={() => void (phase === "error" ? retry.current() : install())}>{phase === "error" ? "重试" : "现在安装"}</button>
      </>}
    </div>
  </div></>;
}

/**
 * 本地抠图模型（BiRefNet，约 928 MB）：复用旧的下载弹窗内容 —— 进度 / 速度 / 剩余时间 / 断点续传 / 取消 / 重试。
 * 下载完成自动开始抠图；正在下就直接显示进度，不用再点一次。
 */
export function MattingModelModal({ ctl, run, cloud, close }: { ctl: Ctl; run: () => void; cloud: () => void; close: () => void }) {
  const store = ctl.store;
  const [phase, setPhase] = useState<"checking" | "ask" | "downloading" | "error">("checking");
  const [st, setSt] = useState<MattingModelStatus>({ downloaded: false });
  const [err, setErr] = useState("");
  const alive = useRef(true); const polling = useRef(false);
  /** 出错后「重试」该重做哪一步：状态查不到就重查，下载失败就重新下 */
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    alive.current = true;
    void check();
    return () => { alive.current = false; };
  }, []);

  const sizeMb = Math.round(Number(st.model_size_mb || st.total_mb) || 928);
  const gotMb = Math.round(Number(st.downloaded_mb) || 0);
  const pct = Math.max(0, Math.min(100, Math.round(Number(st.progress) || 0)));
  const resume = gotMb > 1 && gotMb < sizeMb;
  const be = store.backend;
  const beginCutout = () => { close(); store.toast("本地抠图已就绪，开始抠图"); run(); };

  async function check() {
    setPhase("checking"); setErr("");
    // 没有这套模型接口的后端（老后端 / BEAT 桌面版）：直接跑，接口自己会把原因翻译成人话
    if (!be.mattingModelStatus) { beginCutout(); return; }
    try {
      const next = await be.mattingModelStatus();
      if (!alive.current) return;
      setSt(next);
      if (next.downloaded) { beginCutout(); return; }
      if (next.downloading || next.verifying) { setPhase("downloading"); void poll(); return; }
      setPhase("ask");
    } catch (e) {
      if (!alive.current) return;
      setErr(e instanceof Error ? e.message : "查不到本地模型状态，先改用云端抠图");
      retry.current = () => void check();
      setPhase("error");
    }
  }

  /** 下载中每秒轮询：完成自动抠图；中断留在弹窗里说原因（后端已经带了人话） */
  async function poll() {
    if (polling.current) return;
    polling.current = true;
    while (alive.current) {
      await wait(1000);
      if (!alive.current) break;
      if (!be.mattingModelStatus) break;
      const next = await be.mattingModelStatus().catch(() => null);
      if (!alive.current) break;
      if (!next) continue;
      setSt(next);
      if (next.downloaded) { polling.current = false; beginCutout(); return; }
      if (!next.downloading && !next.verifying) {
        polling.current = false;
        if (next.cancelled) { setErr("下载已取消，已下载的部分会保留，下次接着下"); setPhase("ask"); }
        else { setErr(next.error || next.load_error || "下载中断，已下载的部分会保留，点重试接着下"); retry.current = () => void start(); setPhase("error"); }
        return;
      }
    }
    polling.current = false;
  }

  async function start() {
    if (!be.mattingModelDownload) { beginCutout(); return; }
    setErr(""); setPhase("downloading");
    try {
      const r = await be.mattingModelDownload();
      if (!r.ok) { setErr(r.error || "下载启动失败，稍后重试；可以改用云端抠图"); retry.current = () => void start(); setPhase("error"); return; }
      if (r.downloaded) { beginCutout(); return; }
      setSt((s) => ({ ...s, downloading: true, progress: Number(s.progress) || 0 }));
      void poll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "下载启动失败，稍后重试；可以改用云端抠图");
      retry.current = () => void start();
      setPhase("error");
    }
  }

  /** 取消下载不关窗：回到「问」这一屏，保留已下载进度，二选一（继续 / 改用云端） */
  async function cancelDownload() {
    await be.mattingModelCancel?.().catch(() => undefined);
    const next = be.mattingModelStatus ? await be.mattingModelStatus().catch(() => null) : null;
    if (!alive.current) return;
    if (next) setSt(next);
    setErr("已取消下载，已下载的部分会保留，下次接着下");
    setPhase("ask");
  }

  return <><ModalHead title="本地抠图模型" /><div className="mbd">
    {phase === "checking" ? <p className="mm-text">正在检查本地抠图模型…</p> : null}
    {phase === "downloading" ? <>
      <div className="mm-bar"><i style={{ width: pct + "%" }} /></div>
      <div className="mm-meta">
        <span>{st.verifying ? "正在校验文件…" : `${pct}% · 已下载 ${gotMb} / ${sizeMb} MB`}</span>
        <span>{st.verifying ? "" : [st.speed_mbps ? `${Number(st.speed_mbps).toFixed(1)} MB/s` : "", etaText(Number(st.eta_seconds) || 0)].filter(Boolean).join(" · ")}</span>
      </div>
      {st.retrying && st.hint ? <p className="mm-hint">{st.hint}（第 {Number(st.attempt) || 1} 次尝试）</p> : null}
      <p className="mm-text">可以点「后台继续」，下完再点「本地抠图」会接着往下走。</p>
      <div className="mm-acts">
        <button className="btn" data-k="matting-cloud" onClick={() => { close(); cloud(); }}>改用云端</button>
        <button className="btn" onClick={close}>后台继续</button>
        <button className="btn" onClick={() => void cancelDownload()}>{st.verifying ? "取消" : "取消下载"}</button>
      </div>
    </> : null}
    {phase === "ask" ? <>
      <p className="mm-text">本地抠图模型约 {sizeMb} MB，只下这一次；下完离线可用，不花积分。</p>
      {resume ? <p className="mm-text">上次已下载 {gotMb} MB，这次会接着下。</p> : null}
      {st.load_error ? <p className="mm-err"><Icon name="alert" size="s" />{st.load_error}</p> : null}
      {err ? <p className="mm-err"><Icon name="alert" size="s" />{err}</p> : null}
      <div className="mm-acts">
        <button className="btn" data-k="matting-cloud" onClick={() => { close(); cloud(); }}>改用云端</button>
        <button className="btn" onClick={close}>取消</button>
        <button className="btn solid" data-k="matting-download" onClick={() => void start()}><Icon name="download" size="s" />{resume || err ? "继续下载并抠图" : "下载并抠图"}</button>
      </div>
    </> : null}
    {phase === "error" ? <>
      <p className="mm-err"><Icon name="alert" size="s" />{err || "下载中断，已下载的部分会保留，点重试接着下"}</p>
      <div className="mm-acts">
        <button className="btn" data-k="matting-cloud" onClick={() => { close(); cloud(); }}>改用云端</button>
        <button className="btn" onClick={close}>取消</button>
        <button className="btn solid" data-k="matting-download" onClick={() => void retry.current()}><Icon name="download" size="s" />重试下载</button>
      </div>
    </> : null}
  </div></>;
}
