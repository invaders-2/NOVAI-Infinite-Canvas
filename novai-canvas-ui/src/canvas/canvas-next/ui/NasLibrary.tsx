/**
 * 网盘素材源：目录树懒加载 + 面包屑 + 缩略图墙 + 搜索。
 *
 * 这是画布抽屉里的第三个来源，只依赖同源 /api/nas，不依赖桌面通道（window.novai.canvas.command）。
 * 点文件 = 用 placeNasAssets 落成引用节点（source: "nas" / nasPath / thumbUrl），批量的错位排布。
 * 缩略图只认后端返回的 thumb_url：null 代表压缩包等没有缩略图，这里显示文件占位，绝不自己拼地址。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { libraryNodeBox } from "../libraryAssets";
import { genOf, outOf } from "../model";
import { useCtl, useS, type Ctl } from "./ctx";
import { Icon, type IconName } from "./Icon";
import { NAS_ASSET_MIME, placeNasAssets, type NasAsset } from "./nasDrop";
import "./nas-library.css";

type NasStatus = {
    enabled: boolean;
    /** 后端 200 + configured=false = 还没添加任何网盘（不是接口不存在，也不是离线） */
    configured?: boolean;
    root: string;
    reachable: boolean;
    writable: boolean;
    source_id?: string;
    source_name?: string;
    search_roots?: Array<{ name?: string; path?: string }>;
    /** /api/nas/status 的索引进度（新版后端才有；老接口缺省时按 null 处理） */
    index?: {
        running?: boolean;
        scanned_files?: number;
        scanned_dirs?: number;
        files?: number;
        directories?: number;
        complete?: boolean;
        error?: string;
    };
};
type NasCrumb = { name: string; path: string };
type NasEntry = {
    name: string;
    path: string;
    isdir: boolean;
    size: number;
    mtime: number;
    type: string;
    thumb_url?: string | null;
    width?: number;
    height?: number;
    /** 搜索跨共享盘后新增：所在盘 / 相对该盘的路径 / 所在目录的 rel 路径。老后端没有这些字段。 */
    share?: string;
    rel?: string;
    dir?: string;
};
type BrowseResult = {
    path?: string;
    parent?: string;
    crumbs?: NasCrumb[];
    total?: number;
    entries?: NasEntry[];
};
type SearchResult = {
    entries?: NasEntry[];
    total?: number;
    source?: string;
    index?: unknown;
    scan?: unknown;
    progress?: unknown;
    index_status?: unknown;
    scan_status?: unknown;
    index_state?: unknown;
    indexing?: unknown;
    scanning?: unknown;
    scanned_files?: number;
    files_scanned?: number;
    scanned?: number;
    indexed_files?: number;
    indexed?: number;
    scanned_dirs?: number;
    dirs_scanned?: number;
    directories_scanned?: number;
    total_files?: number;
    files_total?: number;
};
type IndexProgress = { running: boolean; files: number; dirs: number; total: number };
type SearchSession = { query: string; entries: NasEntry[]; total: number; error: string };
type ImportState = "busy" | "ok";
type LibraryItem = {
    url?: string;
    name?: string;
    kind?: string;
    nas_path?: string;
    natural_w?: number;
    natural_h?: number;
    width?: number;
    height?: number;
};
type ImportResult = { ok?: boolean; url?: string; item?: LibraryItem };
type AssetLibraryResponse = {
    library?: { libraries?: Array<{ categories?: Array<{ items?: LibraryItem[] }> }> };
};
type UploadFileResult = { ok?: boolean; name?: string; path?: string; original?: string; renamed?: boolean; error?: string; size?: number };
type UploadResponse = { ok?: boolean; dir?: string; files?: UploadFileResult[]; detail?: unknown; message?: string };
type UploadProgress = { total: number; percent: number };
type TreeChild = { name: string; path: string };
type TreeState = {
    expanded: Record<string, boolean>;
    loaded: Record<string, boolean>;
    loading: Record<string, boolean>;
    order: Record<string, TreeChild[]>;
};
type NasError = Error & { nasKind?: string };

const PAGE = 100;
const EMPTY_TREE: TreeState = { expanded: {}, loaded: {}, loading: {}, order: {} };
/** 素材库选中的网盘源，和 web 素材库共用同一个 key；读不到就由后端按账号取默认源 */
const SOURCE_KEY = "novai_nas_source_v1";
const readStoredSource = () => {
    try { return String(localStorage.getItem(SOURCE_KEY) || ""); } catch { return ""; }
};
const clearStoredSource = () => {
    try { localStorage.removeItem(SOURCE_KEY); } catch { /* 隐私模式忽略 */ }
};
const withSource = (url: string, source: string) => {
    if (!source) return url;
    return url + (url.includes("?") ? "&" : "?") + "source=" + encodeURIComponent(source);
};
const shareRootsOf = (data: { search_roots?: Array<{ name?: string; path?: string }> }): string[] =>
    (Array.isArray(data.search_roots) ? data.search_roots : [])
        .map((item) => String((item && item.path) || "").replace(/\/+$/, ""))
        .filter(Boolean);
const ERROR_TEXT: Record<string, string> = {
    offline: "网盘离线或连接失败，请检查内网连接与 NAS 电源后再试",
    denied: "没有权限访问这个目录，请联系管理员开通网盘账号权限",
    missing: "这个目录在网盘上已经不存在了",
    badpath: "目录路径不合法",
    net: "连不上后端网盘服务，请确认服务已启动",
    error: "网盘操作失败",
};

const isDir = (entry: NasEntry) => entry.isdir === true || String(entry.type || "").toLowerCase() === "dir";
const baseName = (path: string) => String(path || "").split("/").filter(Boolean).pop() || "";
const extOf = (name: string) => {
    const match = /\.([^./]+)$/.exec(String(name || ""));
    return match ? match[1].toUpperCase().slice(0, 4) : "";
};
const kindOf = (entry: NasEntry): "image" | "video" | "audio" | "file" => {
    const declared = String(entry.type || "").toLowerCase();
    if (declared === "image" || declared === "video" || declared === "audio") return declared;
    const name = String(entry.name || entry.path || "");
    if (/\.(mp4|webm|mov|m4v|mkv|avi|flv|wmv|mpe?g)(\?|#|$)/i.test(name)) return "video";
    if (/\.(mp3|wav|flac|ogg|m4a|aac|aiff|ape)(\?|#|$)/i.test(name)) return "audio";
    if (/\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?|svg)(\?|#|$)/i.test(name)) return "image";
    return "file";
};
const iconOf = (entry: NasEntry): IconName => {
    if (isDir(entry)) return "folder";
    const kind = kindOf(entry);
    return kind === "image" ? "image" : kind === "video" ? "video" : kind === "audio" ? "audio" : "text";
};
const entryThumb = (entry: NasEntry) => {
    if (!entry || isDir(entry)) return "";
    return entry.thumb_url ? String(entry.thumb_url) : "";
};
const entryKindLabel = (entry: NasEntry) => {
    if (isDir(entry)) return "文件夹";
    const kind = kindOf(entry);
    if (kind === "image") return "图片";
    if (kind === "video") return "视频";
    if (kind === "audio") return "音频";
    return extOf(entry.name) || "文件";
};
const formatSize = (size: number) => {
    const value = Number(size) || 0;
    if (!value) return "";
    const units = ["B", "KB", "MB", "GB", "TB"];
    const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
    return (value / Math.pow(1024, index)).toFixed(index ? 1 : 0) + " " + units[index];
};
const formatEntryTip = (entry: NasEntry) => [entry.name, entryKindLabel(entry), formatSize(entry.size)].filter(Boolean).join(" · ");
const textOf = (value: unknown) => typeof value === "string" ? value.trim() : "";
const numberOf = (value: unknown): number | null => {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
};
const recordOf = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const isUnderRootPath = (target: string, root: string) => {
    const base = String(root || "").replace(/\/+$/, "");
    return !!base && (target === base || target.startsWith(base + "/"));
};

/**
 * 搜索结果定位：优先用后端新增的 share / dir，老接口则从绝对 path 里认出共享盘。
 * 卡片很窄，显示“盘 + 首层目录 … 最后一层目录”，完整路径放 title / data 属性，避免同名分不清。
 */
type EntryLocation = { full: string; head: string; tail: string; more: boolean };
function entryLocation(entry: NasEntry, shareRoots: string[]): EntryLocation {
    let share = textOf(entry.share);
    let dir = textOf(entry.dir);
    const rel = textOf(entry.rel);
    if (!dir && rel) {
        const cut = rel.lastIndexOf("/");
        dir = cut > 0 ? rel.slice(0, cut) : "";
    }
    const path = String(entry.path || "");
    if (!share) {
        // 盘名 / 搜索范围都来自 /api/nas/status 的 search_roots，不再写死内置共享盘
        const hit = shareRoots.find((root) => path === root || path.startsWith(root + "/"));
        if (hit) {
            share = baseName(hit);
            if (!dir) {
                const relative = path.slice(hit.length).replace(/^\/+/, "");
                const cut = relative.lastIndexOf("/");
                dir = cut > 0 ? relative.slice(0, cut) : "";
            }
        }
    }
    const segments = dir.split("/").filter(Boolean);
    const parts = share ? [share, ...segments] : (segments.length ? segments : path.split("/").filter(Boolean));
    if (!parts.length) parts.push("网盘");
    const headCount = parts.length >= 3 ? 2 : 1;
    return {
        full: parts.join(" / "),
        head: parts.slice(0, headCount).join(" / "),
        tail: parts[parts.length - 1],
        more: parts.length > headCount + 1,
    };
}

/** 兼容不同后端字段形状；没有索引进度字段时返回 null（老接口不报错）。 */
function indexProgressOf(data: unknown): IndexProgress | null {
    const root = (data || {}) as SearchResult & Partial<NasStatus> & Record<string, unknown>;
    const candidates = [root.index, root.scan, root.progress, root.index_status, root.scan_status, root.index_state, root.indexing, root.scanning]
        .map(recordOf)
        .filter((item): item is Record<string, unknown> => !!item);
    const raw: Record<string, unknown> = candidates.find((item) => (
        "running" in item || "scanning" in item || "active" in item || "scanned_files" in item ||
        "files_scanned" in item || "scanned" in item || "indexed_files" in item || "indexed" in item
    )) || candidates[0] || {};
    const pick = (...keys: string[]): unknown => {
        for (const key of keys) {
            if (raw[key] !== undefined && raw[key] !== null) return raw[key];
            if (root[key] !== undefined && root[key] !== null) return root[key];
        }
        return undefined;
    };
    const files = numberOf(pick("scanned_files", "files_scanned", "scanned", "indexed_files", "indexed", "files"));
    const dirs = numberOf(pick("scanned_dirs", "dirs_scanned", "directories_scanned", "directories", "dirs")) ?? 0;
    const total = numberOf(pick("total_files", "files_total")) ?? (raw.total !== undefined ? numberOf(raw.total) : null) ?? 0;
    const runningValue = pick("running", "scanning", "active", "indexing");
    const stateText = String(pick("status", "state") || "").toLowerCase();
    const running = runningValue === true || Number(runningValue) === 1
        || String(runningValue || "").toLowerCase() === "true"
        || ["running", "scanning", "indexing", "active"].includes(stateText);
    if (!running && files === null) return null;
    return { running, files: files ?? 0, dirs, total };
}

function fail(kind: string, message: string): NasError {
    const error = new Error(message) as NasError;
    error.nasKind = kind;
    return error;
}
function kindOfStatus(status: number) {
    if (status === 401 || status === 403) return "denied";
    if (status === 404) return "missing";
    if (status === 400) return "badpath";
    if (status === 502 || status === 503 || status === 504) return "offline";
    return "error";
}
function messageOf(error: unknown) {
    if (error instanceof Error && error.message) return error.message;
    return ERROR_TEXT.error;
}
async function nasRequest<T>(url: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
        const headers = new Headers(init?.headers);
        if (!headers.has("Accept")) headers.set("Accept", "application/json");
        response = await fetch(url, { ...init, credentials: "same-origin", headers });
    } catch {
        throw fail("net", ERROR_TEXT.net);
    }
    let data: Record<string, unknown> | null = null;
    try {
        if (String(response.headers.get("content-type") || "").includes("json")) {
            data = await response.json();
        }
    } catch {
        data = null;
    }
    if (!response.ok) {
        const detail = data && (typeof data.detail === "string" ? data.detail : (data.detail as { message?: string } | undefined)?.message || data.message);
        const kind = kindOfStatus(response.status);
        throw fail(kind, typeof detail === "string" && detail ? detail : ERROR_TEXT[kind]);
    }
    return (data || {}) as T;
}
function normalizedCrumbs(data: BrowseResult, root: string, path: string, shareRoots: string[]): NasCrumb[] {
    // 搜索范围之外的目录（内置源的共享盘）面包屑从搜索根开始，不沿用素材根的那一份。
    if (root && path !== root && !isUnderRootPath(path, root)) {
        const shareRoot = shareRoots.find((item) => path === item || path.startsWith(item + "/"));
        if (shareRoot) {
            const out: NasCrumb[] = [{ name: baseName(shareRoot), path: shareRoot }];
            let current = shareRoot;
            path.slice(shareRoot.length).split("/").filter(Boolean).forEach((segment) => {
                current += "/" + segment;
                out.push({ name: segment, path: current });
            });
            return out;
        }
    }
    if (Array.isArray(data.crumbs) && data.crumbs.length) {
        return data.crumbs.map((crumb) => ({ name: String(crumb.name || baseName(crumb.path)), path: String(crumb.path || "") })).filter((crumb) => crumb.path);
    }
    if (!root || !path.startsWith(root)) return [{ name: baseName(path) || "素材", path }];
    const out: NasCrumb[] = [{ name: baseName(root) || "素材", path: root }];
    let current = root;
    path.slice(root.length).split("/").filter(Boolean).forEach((segment) => {
        current = current.replace(/\/$/, "") + "/" + segment;
        out.push({ name: segment, path: current });
    });
    return out;
}
function dirsOf(entries: NasEntry[]): TreeChild[] {
    const seen = new Set<string>();
    const out: TreeChild[] = [];
    for (const entry of entries) {
        const path = String(entry.path || "");
        if (!path || !isDir(entry) || seen.has(path)) continue;
        seen.add(path);
        out.push({ name: String(entry.name || baseName(path)), path });
    }
    return out;
}
function assetOf(entry: NasEntry, source: string): NasAsset {
    const kind = kindOf(entry);
    return {
        nasPath: String(entry.path || ""),
        // 字段永远带上：后端明确给 null（压缩包等）时就是空字符串，不落回自己拼的 thumb 地址
        thumbUrl: entryThumb(entry),
        url: withSource("/api/nas/file?p=" + encodeURIComponent(String(entry.path || "")), source),
        name: String(entry.name || baseName(entry.path) || "网盘素材"),
        kind: kind === "file" ? "file" : kind,
        size: Number(entry.size) || 0,
        mtime: Number(entry.mtime) || 0,
        width: Number(entry.width) > 0 ? Number(entry.width) : null,
        height: Number(entry.height) > 0 ? Number(entry.height) : null,
    };
}

function measureCopied(url: string, kind: "image" | "video"): Promise<{ w: number; h: number } | null> {
    if (!url) return Promise.resolve(null);
    if (kind === "image") {
        return new Promise((ok) => {
            const image = new Image();
            image.onload = () => ok(image.naturalWidth > 0 && image.naturalHeight > 0 ? { w: image.naturalWidth, h: image.naturalHeight } : null);
            image.onerror = () => ok(null);
            image.src = url;
        });
    }
    return new Promise((ok) => {
        const video = document.createElement("video");
        video.preload = "metadata";
        video.onloadedmetadata = () => ok(video.videoWidth > 0 && video.videoHeight > 0 ? { w: video.videoWidth, h: video.videoHeight } : null);
        video.onerror = () => ok(null);
        video.src = url;
    });
}

async function findImportedCopy(path: string): Promise<LibraryItem | null> {
    try {
        const data = await nasRequest<AssetLibraryResponse>("/api/asset-library");
        for (const library of data.library?.libraries || []) {
            for (const category of library.categories || []) {
                for (const item of category.items || []) {
                    if (item && String(item.nas_path || "") === path && String(item.url || "")) return item;
                }
            }
        }
    } catch {
        /* 老后端 / 临时读不到素材库时不挡 import，交给后端自己去重 */
    }
    return null;
}

/** 复制入库成功后落一个普通本地素材节点（没有 source:nas，URL 是 /assets/library/...）。 */
async function placeCopiedAsset(ctl: Ctl, entry: NasEntry, url: string, item: LibraryItem | null): Promise<void> {
    const kind = kindOf(entry);
    if (kind !== "image" && kind !== "video" && kind !== "audio") return;
    let width = Number(item?.natural_w || item?.width) || 0;
    let height = Number(item?.natural_h || item?.height) || 0;
    if ((!width || !height) && kind !== "audio") {
        const measured = await measureCopied(url, kind);
        if (measured) { width = measured.w; height = measured.h; }
    }
    const box = libraryNodeBox(width, height, kind);
    const center = ctl.center();
    const node = ctl.store.newNode(kind, center.x - box.w / 2, center.y - box.h / 2, {
        title: String(item?.name || entry.name || "素材").slice(0, 120),
        uploaded: true,
        w: box.w,
        h: box.h,
        hist: [{ url, ...(width && height ? { w: width, h: height } : {}) }],
    });
    ctl.store.addNodes([node], [], { select: true });
}

const MIME_EXT: Record<string, string> = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif",
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv",
    "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a",
};

function uploadExtension(blob: Blob, url: string, kind: string): string {
    const byType = MIME_EXT[String(blob.type || "").split(";")[0].trim().toLowerCase()];
    if (byType) return byType;
    const byUrl = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase();
    return byUrl || (kind === "video" ? "mp4" : "png");
}

function uploadFileName(title: string, blob: Blob, url: string, kind: string): string {
    const ext = uploadExtension(blob, url, kind);
    const base = String(title || "画布素材")
        .replace(/[\\/:*?"<>|]+/g, "_")
        .replace(/\.[^.]+$/, "")
        .trim()
        .slice(0, 60) || "画布素材";
    return base + "." + ext;
}

function uploadToNas(dir: string, files: File[], source: string, onProgress: (percent: number) => void): Promise<{ status: number; data: UploadResponse | null }> {
    return new Promise((resolve, reject) => {
        const form = new FormData();
        form.append("dir", dir);
        if (source) form.append("source", source);
        files.forEach((file) => form.append("files", file, file.name));
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "/api/nas/upload");
        xhr.withCredentials = true;
        xhr.upload.onprogress = (event) => {
            if (event.lengthComputable && event.total > 0) onProgress(Math.round(event.loaded / event.total * 100));
        };
        xhr.onload = () => {
            let data: UploadResponse | null = null;
            try { data = JSON.parse(xhr.responseText || "{}") as UploadResponse; } catch { data = null; }
            resolve({ status: xhr.status, data });
        };
        xhr.onerror = () => reject(fail("net", ERROR_TEXT.net));
        xhr.onabort = () => reject(fail("error", "上传已取消"));
        xhr.send(form);
    });
}

/** 单张缩略图坏了只换它自己，不让整面墙出现破图 */
function NasCard({ entry, selected, multi, showLocation, shareRoots, importState, onOpen, onToggle, onPlace, onImport, onDragStart }: {
    entry: NasEntry;
    selected: boolean;
    multi: boolean;
    showLocation: boolean;
    shareRoots: string[];
    importState?: ImportState;
    onOpen: (entry: NasEntry) => void;
    onToggle: (entry: NasEntry) => void;
    onPlace: (entry: NasEntry) => void;
    onImport: (entry: NasEntry) => void;
    onDragStart: (event: ReactDragEvent<HTMLDivElement>, entry: NasEntry) => void;
}) {
    const [broken, setBroken] = useState(false);
    const dir = isDir(entry);
    const kind = kindOf(entry);
    const thumb = entryThumb(entry);
    const location = showLocation ? entryLocation(entry, shareRoots) : null;
    const showThumb = !dir && !broken && !!thumb && (kind === "image" || kind === "video");
    const choose = (modifier: boolean) => {
        if (dir) onOpen(entry);
        else if (modifier || multi) onToggle(entry);
        else onPlace(entry);
    };
    const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        if (dir) onOpen(entry);
        else if (multi) onToggle(entry);
        else onPlace(entry);
    };
    return <div
        role="button"
        tabIndex={0}
        className={"lib-nas-card" + (dir ? " dir" : "") + (selected ? " on" : "")}
        data-nas-path={entry.path}
        data-nas-dir={dir ? "1" : "0"}
        data-nas-kind={dir ? "dir" : kind}
        data-nas-has-thumb={thumb ? "1" : "0"}
        data-nas-location={location?.full}
        title={[formatEntryTip(entry), location?.full].filter(Boolean).join("\n")}
        aria-pressed={selected}
        aria-label={(dir ? "打开文件夹 " : "放上画布 ") + entry.name}
        onClick={(event) => { event.stopPropagation(); choose(event.metaKey || event.ctrlKey || event.shiftKey); }}
        onDoubleClick={(event) => { event.stopPropagation(); if (dir) onOpen(entry); else onPlace(entry); }}
        onKeyDown={onKeyDown}
        draggable={!dir}
        onDragStart={(event) => { if (dir) { event.preventDefault(); return; } onDragStart(event, entry); }}
    >
        <span className="lib-nas-thumb">
            {showThumb ? <img src={thumb} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setBroken(true)} /> : <span className="lib-nas-ph" data-nas-placeholder>
                <Icon name={iconOf(entry)} size="s" />
                <em>{entryKindLabel(entry)}</em>
            </span>}
            {dir ? <span className="lib-nas-go" aria-hidden="true"><Icon name="right" size="xs" /></span> : null}
        </span>
        <span className="lib-nas-name">{entry.name}</span>
        {location ? <span className="lib-nas-loc" title={location.full}>
            <span className="lib-nas-loc-head">{location.head}</span>
            {location.tail !== location.head ? <>
                <span className="lib-nas-loc-sep">/</span>
                {location.more ? <><span className="lib-nas-loc-ell">…</span><span className="lib-nas-loc-sep">/</span></> : null}
                <span className="lib-nas-loc-tail">{location.tail}</span>
            </> : null}
        </span> : null}
        {dir ? null : <button type="button"
            className={"lib-nas-pin" + (importState ? " " + importState : "")}
            data-nas-import={entry.path}
            data-nas-import-state={importState || "idle"}
            title={importState === "busy" ? "正在复制入库…" : importState === "ok" ? "已复制到本地素材库" : "固定到画布（复制入库）"}
            aria-label={importState === "busy" ? "正在复制入库" : importState === "ok" ? "已复制到本地素材库" : "固定到画布（复制入库）"}
            disabled={importState === "busy" || importState === "ok"}
            draggable={false}
            onPointerDown={(event) => event.stopPropagation()}
            onDragStart={(event) => event.preventDefault()}
            onClick={(event) => { event.stopPropagation(); onImport(entry); }}>
            {importState === "busy" ? <span className="lib-nas-spin" aria-hidden="true" /> : <Icon name={importState === "ok" ? "check" : "pin"} size="xs" />}
        </button>}
    </div>;
}

export function NasLibrary() {
    const ctl = useCtl();
    const canvasSel = useS((state) => state.ui.sel);
    const canvasNodes = useS((state) => state.doc.nodes);
    const [status, setStatus] = useState<NasStatus | null>(null);
    const [statusLoading, setStatusLoading] = useState(true);
    const [statusError, setStatusError] = useState("");
    const [path, setPath] = useState("");
    const [crumbs, setCrumbs] = useState<NasCrumb[]>([]);
    const [entries, setEntries] = useState<NasEntry[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [error, setError] = useState("");
    const [query, setQuery] = useState("");
    const [searching, setSearching] = useState(false);
    const [searchEntries, setSearchEntries] = useState<NasEntry[]>([]);
    const [searchTotal, setSearchTotal] = useState(0);
    const [searchError, setSearchError] = useState("");
    const [searchSession, setSearchSession] = useState<SearchSession | null>(null);
    const [indexProgress, setIndexProgress] = useState<IndexProgress | null>(null);
    const [selected, setSelected] = useState<Set<string>>(() => new Set());
    const [importState, setImportState] = useState<Record<string, ImportState>>({});
    const [uploading, setUploading] = useState<UploadProgress | null>(null);
    const [mkdirOpen, setMkdirOpen] = useState(false);
    const [mkdirDraft, setMkdirDraft] = useState("");
    const [mkdirBusy, setMkdirBusy] = useState(false);
    const [dropActive, setDropActive] = useState(false);
    const [nodeDrop, setNodeDrop] = useState<{ dir: string; writable: boolean } | null>(null);
    const [multi, setMulti] = useState(false);
    const [tree, setTree] = useState<TreeState>(() => ({ ...EMPTY_TREE, expanded: {}, loaded: {}, loading: {}, order: {} }));
    const [treeError, setTreeError] = useState("");
    const [settingsTip, setSettingsTip] = useState("");
    const browseSeq = useRef(0);
    const statusSeq = useRef(0);
    const searchSeq = useRef(0);
    const restoredSearchRef = useRef("");
    const rootRef = useRef("");
    const shareRootsRef = useRef<string[]>([]);
    const sourceRef = useRef<string>(readStoredSource());
    const lastPlaced = useRef<{ path: string; at: number } | null>(null);
    const importedRef = useRef<Record<string, string>>({});
    const importingRef = useRef<Set<string>>(new Set());
    const uploadBusyRef = useRef(false);
    const dragDepthRef = useRef(0);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const browse = useCallback(async (target: string) => {
        const seq = ++browseSeq.current;
        setLoading(true);
        setError("");
        setQuery("");
        setSearchEntries([]);
        setSearchTotal(0);
        setSearching(false);
        setSearchError("");
        setSelected(new Set());
        try {
            const data = await nasRequest<BrowseResult>(withSource("/api/nas/browse?path=" + encodeURIComponent(target) + "&offset=0&limit=" + PAGE + "&sort=name", sourceRef.current));
            if (seq !== browseSeq.current) return;
            const resolved = String(data.path || target);
            const nextEntries = Array.isArray(data.entries) ? data.entries : [];
            const nextCrumbs = normalizedCrumbs(data, rootRef.current, resolved, shareRootsRef.current);
            setPath(resolved);
            setCrumbs(nextCrumbs);
            setEntries(nextEntries);
            setTotal(Number.isFinite(Number(data.total)) ? Number(data.total) : nextEntries.length);
            setTree((prev) => {
                const expanded = { ...prev.expanded };
                for (const crumb of nextCrumbs) expanded[crumb.path] = true;
                expanded[resolved] = true;
                return {
                    expanded,
                    loaded: { ...prev.loaded, [resolved]: true },
                    loading: { ...prev.loading, [resolved]: false },
                    order: { ...prev.order, [resolved]: dirsOf(nextEntries) },
                };
            });
            setTreeError("");
        } catch (err) {
            if (seq !== browseSeq.current) return;
            setEntries([]);
            setTotal(0);
            setError(messageOf(err));
        } finally {
            if (seq === browseSeq.current) setLoading(false);
        }
    }, []);

    const connect = useCallback(async () => {
        const seq = ++statusSeq.current;
        setStatusLoading(true);
        setStatusError("");
        setTreeError("");
        setSettingsTip("");
        try {
            const wanted = sourceRef.current;
            let data: Partial<NasStatus>;
            try {
                data = await nasRequest<Partial<NasStatus>>(withSource("/api/nas/status", wanted));
            } catch (err) {
                // 本机记着的源已被删 / 换了账号：清掉失效记录，退回后端默认源再拉一次
                if (wanted && (err as NasError).nasKind === "missing") {
                    clearStoredSource();
                    sourceRef.current = "";
                    data = await nasRequest<Partial<NasStatus>>("/api/nas/status");
                } else {
                    throw err;
                }
            }
            if (seq !== statusSeq.current) return;
            const configured = data.configured !== false;
            shareRootsRef.current = shareRootsOf(data);
            const root = String(data.root || "").trim();
            if (!configured) {
                // 还没添加网盘：正常空态，不抛 NAS_ROOT 错、不提管理员开关
                rootRef.current = "";
                setStatus({ enabled: data.enabled !== false, configured: false, root: "", reachable: false, writable: false });
                setIndexProgress(null);
                setEntries([]);
                setCrumbs([]);
                setPath("");
                setTotal(0);
                setSelected(new Set());
                setTree({ expanded: {}, loaded: {}, loading: {}, order: {} });
                return;
            }
            if (!root) throw fail("missing", "后端还没有返回网盘根目录（NAS_ROOT），这个来源暂时不可用");
            const next: NasStatus = {
                enabled: data.enabled !== false,
                configured: true,
                root,
                reachable: data.reachable !== false,
                writable: data.writable === true,
                // 搜索范围原样保留后端的名字（内置共享盘 / 自建源名），只用来展示，不再写死
                search_roots: Array.isArray(data.search_roots) ? data.search_roots : [],
                ...(typeof data.source_id === "string" && data.source_id ? { source_id: data.source_id } : {}),
                ...(typeof data.source_name === "string" && data.source_name ? { source_name: data.source_name } : {}),
            };
            rootRef.current = root;
            setStatus(next);
            setIndexProgress(indexProgressOf(data));
            if (!next.enabled) {
                setStatusError("网盘来源已关闭，请联系管理员开启 NAS_ENABLED");
                return;
            }
            if (!next.reachable) {
                setStatusError(ERROR_TEXT.offline);
                return;
            }
            setTree({ expanded: { [root]: true }, loaded: {}, loading: {}, order: {} });
            await browse(root);
        } catch (err) {
            if (seq !== statusSeq.current) return;
            setStatus(null);
            setStatusError(messageOf(err));
        } finally {
            if (seq === statusSeq.current) setStatusLoading(false);
        }
    }, [browse]);

    useEffect(() => { void connect(); }, [connect]);

    // 素材库换了网盘（另一个同源页面写 localStorage）或窗口重新获得焦点：立刻跟着切到新源
    const syncSource = useCallback(() => {
        const next = readStoredSource();
        if (next === sourceRef.current) return false;
        sourceRef.current = next;
        setStatus(null);
        setStatusError("");
        setEntries([]);
        setCrumbs([]);
        setPath("");
        setTotal(0);
        setSelected(new Set());
        setTree({ expanded: {}, loaded: {}, loading: {}, order: {} });
        void connect();
        return true;
    }, [connect]);
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key && event.key !== SOURCE_KEY) return;
            syncSource();
        };
        window.addEventListener("storage", onStorage);
        window.addEventListener("focus", syncSource);
        return () => {
            window.removeEventListener("storage", onStorage);
            window.removeEventListener("focus", syncSource);
        };
    }, [syncSource]);

    const shareRoots = useMemo(() => shareRootsOf(status || {}), [status]);
    // 未配置引导的主按钮：让外壳切到素材库并直接打开「添加网盘」；独立窗口里没有 parent 就只给提示
    const openNasSettings = () => {
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: "novai:open-nas-settings", add: true }, location.origin);
                return;
            }
        } catch {
            /* 跨域父窗口：退回提示 */
        }
        setSettingsTip("请到素材库「网盘」里添加网盘，回来点「刷新」即可");
    };

    // 索引扫描跑在后台；搜索接口不带进度，轮询 /status 让“已扫 N 个文件”持续往前走。
    const pollIndex = useCallback(async () => {
        try {
            const data = await nasRequest<Partial<NasStatus>>(withSource("/api/nas/status", sourceRef.current));
            const progress = indexProgressOf(data);
            if (progress) setIndexProgress(progress);
        } catch {
            /* 进度读不到不影响搜索；保持上一帧的提示 */
        }
    }, []);
    useEffect(() => {
        if (!indexProgress?.running) return;
        const timer = window.setInterval(() => { void pollIndex(); }, 2500);
        return () => window.clearInterval(timer);
    }, [indexProgress?.running, pollIndex]);

    const loadTree = useCallback(async (target: string) => {
        setTree((prev) => ({ ...prev, loading: { ...prev.loading, [target]: true } }));
        setTreeError("");
        try {
            const data = await nasRequest<BrowseResult>(withSource("/api/nas/browse?path=" + encodeURIComponent(target) + "&offset=0&limit=200&sort=name", sourceRef.current));
            const dirs = dirsOf(Array.isArray(data.entries) ? data.entries : []);
            setTree((prev) => ({
                expanded: { ...prev.expanded, [target]: true },
                loaded: { ...prev.loaded, [target]: true },
                loading: { ...prev.loading, [target]: false },
                order: { ...prev.order, [target]: dirs },
            }));
        } catch (err) {
            setTree((prev) => ({ ...prev, loading: { ...prev.loading, [target]: false } }));
            setTreeError(messageOf(err));
        }
    }, []);

    const navigate = useCallback((target: string, options?: { clearSearch?: boolean }) => {
        if (options?.clearSearch) setSearchSession(null);
        setQuery("");
        void browse(target);
    }, [browse]);

    const openSearchResult = useCallback((entry: NasEntry) => {
        if (!isDir(entry)) return;
        const word = query.trim();
        if (word) setSearchSession({ query: word, entries: searchEntries, total: searchTotal, error: searchError });
        void browse(entry.path);
    }, [browse, query, searchEntries, searchTotal, searchError]);

    const returnToSearch = useCallback(() => {
        const session = searchSession;
        if (!session) return;
        setSearchSession(null);
        restoredSearchRef.current = session.query;
        setQuery(session.query);
        setSearchEntries(session.entries);
        setSearchTotal(session.total);
        setSearchError(session.error);
        setSelected(new Set());
    }, [searchSession]);

    useEffect(() => {
        if (!searchSession) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            if (document.querySelector("[data-nas-mkdir-form], .modal, #pop")) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            returnToSearch();
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [searchSession, returnToSearch]);

    const toggleTree = useCallback((target: string) => {
        if (tree.expanded[target]) {
            setTree((prev) => ({ ...prev, expanded: { ...prev.expanded, [target]: false } }));
            return;
        }
        setTree((prev) => ({ ...prev, expanded: { ...prev.expanded, [target]: true } }));
        if (!tree.loaded[target]) void loadTree(target);
    }, [tree.expanded, tree.loaded, loadTree]);

    const runSearch = useCallback(async (word: string) => {
        const seq = ++searchSeq.current;
        setSearching(true);
        setSearchError("");
        try {
            const data = await nasRequest<SearchResult>(withSource("/api/nas/search?q=" + encodeURIComponent(word) + "&limit=200&include_dirs=true", sourceRef.current));
            if (seq !== searchSeq.current) return;
            const list = Array.isArray(data.entries) ? data.entries : [];
            setSearchEntries(list);
            setSearchTotal(Number.isFinite(Number(data.total)) ? Number(data.total) : list.length);
            const progress = indexProgressOf(data);
            if (progress) setIndexProgress(progress);
        } catch (err) {
            if (seq !== searchSeq.current) return;
            setSearchEntries([]);
            setSearchTotal(0);
            setSearchError(messageOf(err));
        } finally {
            if (seq === searchSeq.current) setSearching(false);
        }
    }, []);

    useEffect(() => {
        const word = query.trim();
        if (!word) {
            searchSeq.current += 1;
            restoredSearchRef.current = "";
            setSearchEntries([]);
            setSearchTotal(0);
            setSearching(false);
            setSearchError("");
            return;
        }
        if (restoredSearchRef.current === word) { restoredSearchRef.current = ""; return; }
        setSearchSession(null);
        const timer = window.setTimeout(() => { void runSearch(word); }, 320);
        return () => window.clearTimeout(timer);
    }, [query, runSearch]);

    const place = useCallback((rows: NasEntry[]) => {
        const files = rows.filter((entry) => !isDir(entry));
        if (!files.length) return;
        const now = Date.now();
        if (files.length === 1) {
            // 双击会先来一次 click 再来一次 dblclick：600ms 内同一张只落一次，避免画布上出现两个节点
            if (lastPlaced.current && lastPlaced.current.path === files[0].path && now - lastPlaced.current.at < 600) return;
            lastPlaced.current = { path: files[0].path, at: now };
        }
        placeNasAssets(ctl.store, ctl.center(), files.map((entry) => assetOf(entry, sourceRef.current)));
        setSelected(new Set());
        setMulti(false);
    }, [ctl]);

    const toggle = useCallback((entry: NasEntry) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(entry.path)) next.delete(entry.path);
            else next.add(entry.path);
            return next;
        });
    }, []);

    const clearSelection = useCallback(() => setSelected(new Set()), []);

    const copyToLibrary = useCallback(async (entry: NasEntry) => {
        const path = String(entry.path || "");
        if (!path || importingRef.current.has(path)) return;
        if (importedRef.current[path]) { ctl.store.toast("已经在素材库里了"); return; }
        const kind = kindOf(entry);
        if (kind === "file") { ctl.store.toast("该文件类型不能复制进素材库（只支持图片 / 视频 / 音频）", 4200); return; }
        importingRef.current.add(path);
        setImportState((prev) => ({ ...prev, [path]: "busy" }));
        try {
            const existing = await findImportedCopy(path);
            if (existing?.url) {
                importedRef.current[path] = String(existing.url);
                setImportState((prev) => ({ ...prev, [path]: "ok" }));
                ctl.store.toast("已经在素材库里了");
                return;
            }
            const data = await nasRequest<ImportResult>("/api/nas/import", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(sourceRef.current ? { path, source: sourceRef.current } : { path }),
            });
            const url = String(data.url || data.item?.url || "");
            if (!url) throw new Error("复制入库没有返回素材地址");
            importedRef.current[path] = url;
            setImportState((prev) => ({ ...prev, [path]: "ok" }));
            try {
                await placeCopiedAsset(ctl, entry, url, data.item || null);
                ctl.store.toast("已复制一份到本地素材库");
            } catch {
                ctl.store.toast("已复制到本地素材库，但放到画布失败，请到素材库手动添加", 6000);
            }
        } catch (err) {
            setImportState((prev) => {
                const next = { ...prev };
                delete next[path];
                return next;
            });
            ctl.store.toast("复制入库失败：" + messageOf(err), 6000);
        } finally {
            importingRef.current.delete(path);
        }
    }, [ctl]);

    const selectedEntries = useMemo(
        () => (query.trim() ? searchEntries : entries).filter((entry) => selected.has(entry.path) && !isDir(entry)),
        [query, searchEntries, entries, selected],
    );
    const pickedNodes = useMemo(() => canvasNodes.filter((node) => canvasSel.has(node.id)), [canvasNodes, canvasSel]);

    const startDrag = useCallback((event: ReactDragEvent<HTMLDivElement>, entry: NasEntry) => {
        const pool = selected.has(entry.path) && selected.size > 1
            ? (query.trim() ? searchEntries : entries).filter((row) => selected.has(row.path) && !isDir(row))
            : [entry];
        const assets = pool.filter((row) => !isDir(row)).map((row) => assetOf(row, sourceRef.current));
        if (!assets.length) return;
        const payload = assets.length === 1 ? assets[0] : assets;
        try {
            event.dataTransfer.effectAllowed = "copy";
            event.dataTransfer.setData(NAS_ASSET_MIME, JSON.stringify(payload));
            event.dataTransfer.setData("text/uri-list", assets.map((asset) => new URL(asset.url, location.origin).href).join("\n"));
            event.dataTransfer.setData("text/plain", assets.map((asset) => asset.name).join("\n"));
        } catch {
            /* 老浏览器允许忽略自定义 MIME，画布仍能按 URL 兜底 */
        }
    }, [selected, query, searchEntries, entries]);

    const loadMore = useCallback(async () => {
        if (loading || loadingMore || !path || entries.length >= total) return;
        setLoadingMore(true);
        setError("");
        try {
            const offset = entries.length;
            const data = await nasRequest<BrowseResult>(withSource("/api/nas/browse?path=" + encodeURIComponent(path) + "&offset=" + offset + "&limit=" + PAGE + "&sort=name", sourceRef.current));
            const nextRows = Array.isArray(data.entries) ? data.entries : [];
            setEntries((prev) => {
                const seen = new Set(prev.map((row) => row.path));
                return prev.concat(nextRows.filter((row) => !seen.has(row.path)));
            });
            setTotal(Number.isFinite(Number(data.total)) ? Number(data.total) : entries.length + nextRows.length);
            setTree((prev) => {
                const merged = (prev.order[path] || []).slice();
                const seen = new Set(merged.map((row) => row.path));
                for (const row of dirsOf(nextRows)) if (!seen.has(row.path)) { seen.add(row.path); merged.push(row); }
                return { ...prev, order: { ...prev.order, [path]: merged } };
            });
        } catch (err) {
            setError(messageOf(err));
        } finally {
            setLoadingMore(false);
        }
    }, [loading, loadingMore, path, entries, total]);

    const root = status?.root || "";
    const outsideRoot = !!path && !!root && !isUnderRootPath(path, root);
    const canWrite = !!status?.enabled && status.reachable && status.writable && !!path && !outsideRoot;
    const createFolder = useCallback(async () => {
        const name = mkdirDraft.trim();
        if (!name || !canWrite || mkdirBusy) return;
        const parent = path.replace(/\/+$/, "");
        const target = parent + "/" + name;
        setMkdirBusy(true);
        try {
            const body: Record<string, unknown> = { path: target };
            if (sourceRef.current) body.source = sourceRef.current;
            await nasRequest("/api/nas/mkdir", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            setMkdirOpen(false);
            setMkdirDraft("");
            ctl.store.toast("已新建文件夹「" + name + "」");
            await browse(path);
        } catch (err) {
            ctl.store.toast("新建文件夹失败：" + messageOf(err), 4200);
        } finally {
            setMkdirBusy(false);
        }
    }, [mkdirDraft, mkdirBusy, canWrite, path, ctl, browse]);
    const treeRows = useMemo(() => {
        if (!root) return [] as Array<{ name: string; path: string; depth: number }>;
        const out: Array<{ name: string; path: string; depth: number }> = [];
        const walk = (target: string, depth: number, name: string) => {
            out.push({ name, path: target, depth });
            if (!tree.expanded[target]) return;
            for (const child of tree.order[target] || []) walk(child.path, depth + 1, child.name);
        };
        walk(root, 0, baseName(root) || "素材");
        return out;
    }, [root, tree]);

    const uploadFiles = useCallback(async (files: File[]) => {
        if (!files.length) return;
        if (!canWrite) { ctl.store.toast("只读浏览，回到素材根再上传", 4200); return; }
        if (uploadBusyRef.current) { ctl.store.toast("正在上传，请稍候", 3200); return; }
        const dir = path;
        uploadBusyRef.current = true;
        setUploading({ total: files.length, percent: 0 });
        try {
            const { status: httpStatus, data } = await uploadToNas(dir, files, sourceRef.current, (percent) => {
                setUploading((prev) => prev ? { ...prev, percent } : { total: files.length, percent });
            });
            if (httpStatus < 200 || httpStatus >= 300) {
                const detail = data && (typeof data.detail === "string" ? data.detail : (data.detail as { message?: string } | undefined)?.message || data.message);
                const kind = kindOfStatus(httpStatus);
                throw fail(kind, typeof detail === "string" && detail ? detail : ERROR_TEXT[kind]);
            }
            const rows = Array.isArray(data?.files) ? data.files : [];
            const failedRows = rows.filter((row) => row.ok === false);
            const success = rows.length ? rows.filter((row) => row.ok !== false).length : files.length;
            if (!success) throw fail("error", failedRows[0]?.error || "上传失败");
            const renamed = rows.filter((row) => row.renamed === true
                || (!!row.path && !!row.original && baseName(row.path) !== row.original)).length;
            let message = "已上传 " + success + " 个文件到「" + (baseName(data?.dir || dir) || "当前目录") + "」";
            if (renamed) message += "，" + renamed + " 个重名已自动改名";
            if (failedRows.length) message += "，" + failedRows.length + " 个失败（" + (failedRows[0].error || "未知原因") + "）";
            ctl.store.toast(message, failedRows.length ? 6000 : 4200);
            await browse(dir);
        } catch (err) {
            ctl.store.toast("上传失败：" + messageOf(err), 6000);
        } finally {
            uploadBusyRef.current = false;
            setUploading(null);
        }
    }, [browse, canWrite, ctl, path]);

    const uploadNodes = useCallback(async (nodes: CanvasNode[]) => {
        if (uploadBusyRef.current) { ctl.store.toast("正在上传，请稍候", 3200); return; }
        if (!canWrite) { ctl.store.toast("只读浏览，回到素材根再上传", 4200); return; }
        const references = nodes.filter((node) => node.source === "nas");
        const media = nodes.filter((node) => node.source !== "nas" && (node.kind === "image" || node.kind === "video"));
        if (!media.length) {
            ctl.store.toast(references.length ? "该素材已在网盘中（引用节点）" : "选中的节点没有可上传的图片 / 视频", 5200);
            return;
        }
        const files: File[] = [];
        const failed: string[] = [];
        for (const node of media) {
            const output = outOf(node);
            const url = String(output?.url || "");
            const title = genOf(node).title || node.kind;
            if (!url) { failed.push(title); continue; }
            try {
                const response = await fetch(url, { credentials: "same-origin" });
                if (!response.ok) throw new Error("HTTP " + response.status);
                const blob = await response.blob();
                if (!blob.size) throw new Error("空文件");
                const name = uploadFileName(title, blob, url, node.kind);
                files.push(new File([blob], name, { type: blob.type || (node.kind === "video" ? "video/mp4" : "image/png") }));
            } catch {
                failed.push(title);
            }
        }
        if (!files.length) {
            ctl.store.toast(failed.length ? "读取选中素材失败：" + failed.slice(0, 3).join("、") : "选中的节点没有可上传的图片 / 视频", 6000);
            return;
        }
        await uploadFiles(files);
        if (failed.length) ctl.store.toast("有 " + failed.length + " 个节点读取失败：" + failed.slice(0, 3).join("、"), 6000);
        if (references.length) ctl.store.toast(references.length + " 个引用节点已在网盘中，已跳过", 4200);
    }, [canWrite, ctl, uploadFiles]);

    const saveSelectedNodes = useCallback(() => { void uploadNodes(pickedNodes); }, [pickedNodes, uploadNodes]);

    useEffect(() => {
        const onHover = (event: Event) => {
            const detail = (event as CustomEvent<{ over?: boolean; dir?: string; writable?: boolean }>).detail;
            if (!detail?.over) { setNodeDrop(null); return; }
            setNodeDrop({ dir: String(detail.dir || ""), writable: detail.writable !== false });
        };
        const onDrop = (event: Event) => {
            setNodeDrop(null);
            const detail = (event as CustomEvent<{ ids?: string[] }>).detail;
            const nodes = (detail?.ids || []).map((id) => ctl.store.node(id)).filter((node): node is CanvasNode => !!node);
            if (nodes.length) void uploadNodes(nodes);
        };
        window.addEventListener("cn:nas-node-hover", onHover);
        window.addEventListener("cn:nas-node-drop", onDrop);
        return () => {
            window.removeEventListener("cn:nas-node-hover", onHover);
            window.removeEventListener("cn:nas-node-drop", onDrop);
        };
    }, [ctl, uploadNodes]);

    const isFileDrag = (event: ReactDragEvent<HTMLDivElement>) => Array.from(event.dataTransfer?.types || []).includes("Files");
    const onPaneDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current += 1;
        setNodeDrop(null);
        setDropActive(true);
    };
    const onPaneDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = canWrite ? "copy" : "none";
    };
    const onPaneDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (!dragDepthRef.current) setDropActive(false);
    };
    const onPaneDrop = (event: ReactDragEvent<HTMLDivElement>) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current = 0;
        setDropActive(false);
        if (!canWrite) { ctl.store.toast("只读浏览，回到素材根再上传", 4200); return; }
        const files = Array.from(event.dataTransfer?.files || []);
        if (files.length) void uploadFiles(files);
    };

    const list = query.trim() ? searchEntries : entries;
    const shownTotal = query.trim() ? searchTotal : total;
    const currentName = query.trim() ? "搜索结果" : baseName(path) || "素材";
    const showSearchBack = !!searchSession;
    const canLoadMore = !query.trim() && entries.length < total;
    const statusLabel = status ? (!status.enabled ? "未开启" : status.configured === false ? "未配置" : !status.reachable ? "离线" : outsideRoot ? "只读" : status.writable ? "可写" : "只读") : "未接入";
    const searchScope = shareRoots.map((item) => baseName(item)).filter(Boolean).join(" + ") || String(status?.source_name || "");
    const treeCrumb = crumbs.length ? crumbs : root ? [{ name: baseName(root) || "素材", path: root }] : [];
    const dropReady = nodeDrop ? nodeDrop.writable : canWrite;
    const dropTitle = nodeDrop
        ? (nodeDrop.writable ? "松手存入网盘" : "只读浏览，回到素材根再上传")
        : (canWrite ? "松手上传到当前目录" : "只读浏览，回到素材根再上传");
    const dropSub = nodeDrop
        ? "当前目录 " + (baseName(nodeDrop.dir) || "素材")
        : (canWrite ? "「" + (baseName(path) || "素材") + "」" : "外部目录只读");

    if (statusLoading && !status) return <div className="lib-nas-pane" data-nas-pane><div className="lib-empty">正在连接网盘…</div></div>;

    // 还没有添加任何网盘：清晰的中文配置引导，不报"来源已关闭 / 联系管理员"
    if (status && status.configured === false) {
        return <div className="lib-nas-pane" data-nas-pane data-nas-unconfigured>
            <div className="lib-nas-onboard" data-nas-onboard>
                <Icon name="plug" size="s" />
                <b>还没有添加网盘</b>
                <span>支持 WebDAV 与群晖 DSM。去素材库添加网盘后，就能在画布里直接浏览、搜索和拖拽使用。</span>
                <div className="lib-nas-onboard-acts">
                    <button type="button" className="btn solid" data-nas-open-settings onClick={openNasSettings}>去添加网盘</button>
                    <button type="button" className="linkbtn" data-nas-retry onClick={() => { if (!syncSource()) void connect(); }}>刷新</button>
                </div>
                {settingsTip ? <em data-nas-onboard-tip>{settingsTip}</em> : null}
            </div>
        </div>;
    }

    return <div className={"lib-nas-pane" + (dropActive ? " drop" : "")} data-nas-pane data-nas-drop-zone
        data-nas-drop-target="" data-nas-dir={path} data-nas-writable={canWrite ? "1" : "0"}
        onDragEnter={onPaneDragEnter} onDragOver={onPaneDragOver} onDragLeave={onPaneDragLeave} onDrop={onPaneDrop}>
        <input ref={fileInputRef} type="file" multiple hidden data-nas-file-input
            onChange={(event) => {
                const files = Array.from(event.target.files || []);
                event.target.value = "";
                if (files.length) void uploadFiles(files);
            }} />
        {statusError ? <div className="lib-nas-state" data-nas-error>
            <Icon name="alert" size="s" />
            <span>{statusError}</span>
            <button className="btn solid" data-nas-retry onClick={() => void connect()}>重试</button>
        </div> : null}
        {!statusError && status ? <>
            <div className="lib-nas-bar">
                <span className={"lib-nas-state-dot" + (status.reachable ? " ok" : " off")} aria-hidden="true" />
                <span className="lib-nas-state-text" data-nas-status>{statusLabel}</span>
                <span className="sp" />
                <button type="button" className={"lib-nas-multi" + (multi ? " on" : "")} data-nas-multi aria-pressed={multi}
                    onClick={() => { setMulti((on) => { const next = !on; if (!next) clearSelection(); return next; }); }}>
                    {multi ? "退出多选" : "多选"}
                </button>
                {canWrite ? <button type="button" className="ib" title="新建文件夹" aria-label="新建文件夹" data-nas-mkdir-btn
                    disabled={!!uploading || mkdirBusy} onClick={() => { setMkdirDraft("新建文件夹"); setMkdirOpen(true); }}>
                    <Icon name="plus" size="xs" />
                </button> : null}
                {canWrite ? <button type="button" className="ib" title="上传到当前目录" aria-label="上传到当前目录" data-nas-upload-btn
                    disabled={!!uploading} onClick={() => fileInputRef.current?.click()}>
                    <Icon name="upload" size="xs" />
                </button> : null}
                <button type="button" className="ib" title="刷新网盘" aria-label="刷新网盘" onClick={() => { if (syncSource()) return; if (path) void browse(path); else void connect(); }}>
                    <Icon name="history" size="xs" />
                </button>
            </div>
            {mkdirOpen ? <form className="lib-nas-mkdir" data-nas-mkdir-form onSubmit={(event) => { event.preventDefault(); void createFolder(); }}>
                <Icon name="folder" size="xs" />
                <input autoFocus placeholder="文件夹名称" aria-label="文件夹名称" value={mkdirDraft}
                    onChange={(event) => setMkdirDraft(event.target.value)}
                    onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Escape") setMkdirOpen(false); }} />
                <button type="submit" className="btn solid" disabled={mkdirBusy || !mkdirDraft.trim()}>{mkdirBusy ? "创建中…" : "确定"}</button>
                <button type="button" className="ib" aria-label="取消新建文件夹" onClick={() => setMkdirOpen(false)}><Icon name="x" size="xs" /></button>
            </form> : null}
            <div className="lib-search lib-nas-search">
                <Icon name="search" size="xs" />
                <input value={query} placeholder="搜索网盘素材" aria-label="搜索网盘素材" data-nas-search
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => event.stopPropagation()} />
                {query ? <button className="ib" aria-label="清空搜索" onClick={() => setQuery("")}><Icon name="x" size="xs" /></button> : null}
            </div>
            {searchScope ? <div className="lib-nas-scope" data-nas-search-scope>搜索范围：{searchScope}</div> : null}
            {outsideRoot ? <div className="lib-nas-readonly" data-nas-readonly>
                <Icon name="eye" size="xs" />只读浏览，回到素材根再上传
            </div> : null}
            {uploading ? <div className="lib-nas-upload" data-nas-upload-progress>
                <div className="lib-nas-upload-txt"><span>正在上传 {uploading.total} 个文件…</span><em>{uploading.percent}%</em></div>
                <i><b style={{ width: uploading.percent + "%" }} /></i>
            </div> : null}
            {canWrite && pickedNodes.length ? <div className="lib-nas-nodesave" data-nas-save-row>
                <span>已选 {pickedNodes.length} 个画布节点</span>
                <button type="button" className="btn solid" data-nas-save-nodes disabled={!!uploading} onClick={() => void saveSelectedNodes()}>
                    {uploading ? "上传中…" : "存入网盘"}
                </button>
            </div> : null}
            {indexProgress?.running ? <div className="lib-nas-index" data-nas-index>
                <span className="lib-nas-index-dot" aria-hidden="true" />
                <span>正在建立搜索索引…</span>
                <em>已扫 {indexProgress.files} 个文件{indexProgress.total ? "（共 " + indexProgress.total + " 个）" : ""}</em>
            </div> : null}
            <div className="lib-nas-tree" role="tree" aria-label="网盘目录" data-nas-tree>
                {treeRows.map((row) => {
                    const open = !!tree.expanded[row.path];
                    const busy = !!tree.loading[row.path];
                    return <div key={row.path} role="treeitem" aria-expanded={open} aria-selected={row.path === path}
                        className={"lib-nas-trow" + (open ? " open" : "") + (row.path === path ? " on" : "")}
                        data-nas-tree-path={row.path} style={{ paddingLeft: 2 + row.depth * 14 }}>
                        <button type="button" className={"lib-nas-tchev" + (busy ? " busy" : "")} aria-label={open ? "收起目录" : "展开目录"}
                            onClick={(event) => { event.stopPropagation(); toggleTree(row.path); }}>
                            <Icon name="right" size="xs" />
                        </button>
                        <button type="button" className="lib-nas-tname" title={row.name} onClick={() => navigate(row.path, { clearSearch: true })}>
                            <Icon name="folder" size="xs" />
                            <span>{row.name}</span>
                        </button>
                    </div>;
                })}
                {treeError ? <div className="lib-nas-treeerr">{treeError}</div> : null}
            </div>
            <nav className="lib-nas-crumbs" aria-label="网盘位置">
                {showSearchBack ? <>
                    <button type="button" className="lib-nas-searchback" data-nas-search-back
                        aria-label="返回搜索结果" title="返回搜索结果" onClick={returnToSearch}>
                        <Icon name="back" size="xs" />
                    </button>
                    <span className="lib-nas-crumb">
                        <button type="button" className="search" data-nas-search-return
                            title="返回搜索结果" onClick={returnToSearch}>搜索结果</button>
                    </span>
                </> : null}
                {treeCrumb.map((crumb, index) => <span className="lib-nas-crumb" key={crumb.path + ":" + index}>
                    {index || showSearchBack ? <Icon name="right" size="xs" /> : null}
                    <button type="button" className={index === treeCrumb.length - 1 ? "on" : ""} data-nas-crumb={crumb.path}
                        title={crumb.name} onClick={() => navigate(crumb.path)}>{crumb.name}</button>
                </span>)}
            </nav>
            {outsideRoot ? <button type="button" className="lib-nas-rootback" data-nas-back-root onClick={() => navigate(root, { clearSearch: true })}>
                <Icon name="back" size="xs" />回到素材根
            </button> : null}
            {selectedEntries.length ? <div className="lib-nas-actions" data-nas-selection>
                <span>已选 {selectedEntries.length} 个</span>
                <span className="sp" />
                <button type="button" className="linkbtn" onClick={clearSelection}>清除</button>
                <button type="button" className="btn solid" data-nas-place onClick={() => place(selectedEntries)}>放上画布</button>
            </div> : null}
            <div className="lib-nas-gridhead">
                <b>{currentName}</b>
                <em>{shownTotal}</em>
                <span className="sp" />
                {query && searching ? <span className="lib-nas-tip">正在搜索…</span> : null}
            </div>
            {error ? <div className="lib-nas-state" data-nas-browse-error>
                <Icon name="alert" size="s" />
                <span>{error}</span>
                <button className="btn solid" data-nas-retry onClick={() => { if (path) void browse(path); else void connect(); }}>重试</button>
                {path && root && path !== root ? <button className="linkbtn" onClick={() => navigate(root, { clearSearch: true })}>回到根目录</button> : null}
            </div> : null}
            {searchError ? <div className="lib-nas-state" data-nas-search-error>
                <Icon name="alert" size="s" />
                <span>{searchError}</span>
                <button className="btn solid" data-nas-search-retry onClick={() => { const word = query.trim(); if (word) void runSearch(word); }}>重试</button>
            </div> : null}
            {loading && !entries.length ? <div className="lib-empty">正在读取网盘…</div> : null}
            <div className={"lib-nas-grid" + (query.trim() ? " search" : "")} data-nas-grid>
                {list.map((entry) => <NasCard key={entry.path} entry={entry} selected={selected.has(entry.path)} multi={multi}
                    showLocation={!!query.trim()} shareRoots={shareRoots} importState={importState[entry.path]}
                    onOpen={(row) => { if (query.trim()) openSearchResult(row); else navigate(row.path); }} onToggle={toggle} onPlace={(row) => place([row])}
                    onImport={(row) => void copyToLibrary(row)} onDragStart={startDrag} />)}
            </div>
            {!loading && !list.length && !error && !searchError ? <div className="lib-empty" data-nas-empty>
                {query.trim()
                    ? (indexProgress?.running
                        ? "搜索索引还在建立（已扫 " + indexProgress.files + " 个文件），请稍后再搜一次"
                        : "没有找到和「" + query.trim() + "」匹配的网盘素材")
                    : "这个文件夹是空的"}
            </div> : null}
            {canLoadMore && !query.trim() ? <button type="button" className="linkbtn lib-nas-more" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? "正在加载更多…" : "再加载 " + Math.min(PAGE, total - entries.length) + " 个"}
            </button> : null}
        </> : null}
        {nodeDrop || dropActive ? <div className={"lib-nas-dropmask" + (dropReady ? " ready" : " off")} data-nas-drop-mask>
            <Icon name="upload" size="s" />
            <b>{dropTitle}</b>
            <em>{dropSub}</em>
        </div> : null}
    </div>;
}
