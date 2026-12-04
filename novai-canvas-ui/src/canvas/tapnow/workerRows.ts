/**
 * 多 agent 行（worker 事件）的显示口径：状态文字、已用时、静默提示、完成后的一行摘要。
 * 从 AgentPanel 抽出来的纯函数，单测直接跑这一份（不渲染、不依赖 DOM / React）。
 *
 * 数据来源只有快照：taskWorkers(snapshot) 已经把 id / title / status / line / started_at 归并好。
 * 「多少秒没有新动作」不是后端字段：后端只在动作开始 / 结束发 worker 事件，一次长生成中间没有事件；
 * 面板按「这一行的 (status|line|stage) 签名多久没变」自己数，签名一变就重新计时。
 */
import type { AgentWorker } from "../canvas-next/agent/state";

/** 超过这个时长没有新动作 → 明说「仍在执行」，不让面板看起来停住 */
export const WORKER_QUIET_MS = 20000;

export type WorkerStatusKey = "queued" | "waiting" | "running" | "done" | "failed" | "stopped";

export type WorkerClockEntry = {
    /** 上一次看到的 (status|line|stage) 签名：变了就说明有动作 */
    sig: string;
    /** 签名最后一次变化的时间（epoch ms） */
    at: number;
    /** 第一次看到这个 agent 的时间（epoch ms）：没有 started_at 时的兜底起点 */
    first: number;
};

export type WorkerClock = Map<string, WorkerClockEntry>;

export type WorkerView = {
    id: string;
    /** 从 1 开始的显示序号 */
    index: number;
    title: string;
    line: string;
    statusKey: WorkerStatusKey;
    /** 排队 / 执行中 / 等待 / 完成 / 失败 / 已停止 */
    statusText: string;
    /** 还在跑（排队 / 等待 / 执行中都算「没结束」） */
    active: boolean;
    /** 失败：单独标红 */
    bad: boolean;
    /** 已用时（ms）：运行中按 started_at 起算，结束时按 ended_at 收口；都没有就按第一次看到算 */
    elapsedMs: number;
    /** 距离上一次有新动作（签名变化）过了多久（ms） */
    quietMs: number;
    /** 运行中且超过 WORKER_QUIET_MS 没有新动作 */
    quiet: boolean;
};

const STATUS: Record<string, { key: WorkerStatusKey; text: string; active: boolean; bad?: boolean }> = {
    queued: { key: "queued", text: "排队", active: true },
    pending: { key: "queued", text: "排队", active: true },
    blocked: { key: "waiting", text: "等待", active: true },
    waiting: { key: "waiting", text: "等待", active: true },
    approval: { key: "waiting", text: "等待", active: true },
    done: { key: "done", text: "完成", active: false },
    completed: { key: "done", text: "完成", active: false },
    succeeded: { key: "done", text: "完成", active: false },
    ok: { key: "done", text: "完成", active: false },
    failed: { key: "failed", text: "失败", active: false, bad: true },
    error: { key: "failed", text: "失败", active: false, bad: true },
    cancelled: { key: "stopped", text: "已停止", active: false },
    canceled: { key: "stopped", text: "已停止", active: false },
    stopped: { key: "stopped", text: "已停止", active: false },
    aborted: { key: "stopped", text: "已停止", active: false },
};

/** 后端原始状态 → 面板文字；未知状态按「执行中」算（不能把还在跑的 agent 显示成结束） */
export function workerStatusOf(status: unknown): { key: WorkerStatusKey; text: string; active: boolean; bad: boolean } {
    const raw = String(status || "").trim().toLowerCase();
    const hit = STATUS[raw];
    if (hit) return { key: hit.key, text: hit.text, active: hit.active, bad: hit.bad === true };
    return { key: "running", text: "执行中", active: true, bad: false };
}

/** 时长 → 0:07 / 1:23 / 1:02:03（不足 1 秒也显示 0:00，不跳字） */
export function formatSpan(ms: number): string {
    const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (value: number) => (value < 10 ? "0" + value : String(value));
    return hours > 0 ? hours + ":" + pad(minutes) + ":" + pad(seconds) : minutes + ":" + pad(seconds);
}

const signatureOf = (worker: AgentWorker): string => [worker.status, worker.line, worker.stage || ""].join("|");

/**
 * 生成每个 agent 的一行显示数据，并顺手维护「签名多久没变」的计时表。
 * clock 由调用方持有（组件里放 ref），跨渲染保留；workers 换了（新的任务）时钟会从头算。
 */
export function buildWorkerViews(workers: AgentWorker[], clock: WorkerClock, now: number): WorkerView[] {
    const at = Number.isFinite(now) ? now : Date.now();
    const seen: WorkerClock = clock;
    const live = new Set<string>();
    const views = workers.map((worker, index) => {
        const id = worker.id;
        live.add(id);
        const sig = signatureOf(worker);
        const hit = seen.get(id);
        if (!hit) seen.set(id, { sig, at, first: at });
        else if (hit.sig !== sig) { hit.sig = sig; hit.at = at; }
        const entry = seen.get(id)!;
        const status = workerStatusOf(worker.status);
        const startedAt = Number(worker.startedAt) > 0 ? Number(worker.startedAt) : 0;
        const endedAt = Number(worker.endedAt) > 0 ? Number(worker.endedAt) : 0;
        const base = startedAt || entry.first;
        const end = status.active ? at : (endedAt || at);
        const elapsedMs = Math.max(0, end - base);
        const quietMs = Math.max(0, at - entry.at);
        return {
            id,
            index: index + 1,
            title: worker.title,
            line: worker.line,
            statusKey: status.key,
            statusText: status.text,
            active: status.active,
            bad: status.bad,
            elapsedMs,
            quietMs,
            quiet: status.active && quietMs >= WORKER_QUIET_MS,
        };
    });
    // 已经不在这一轮里的 agent（换了任务 / 事件被裁掉）不再占着计时表
    for (const key of Array.from(seen.keys())) if (!live.has(key)) seen.delete(key);
    return views;
}

export type WorkerSummary = {
    total: number;
    active: number;
    done: number;
    failed: number;
    stopped: number;
    /** 全部结束（没有排队 / 执行 / 等待的了） */
    settled: boolean;
    /** 一行摘要：「3 个 agent 已完成」/「2 个完成 · 1 个失败」/「1 个 agent 正在执行（2 个排队）」 */
    text: string;
    /** 这一批里最长的已用时（ms）：有的话摘要后面跟「· 用时 1:23」 */
    elapsedMs: number;
};

/** 一批 agent 的汇总：全部结束就收成一行；失败的单独计数，不并进「已完成」 */
export function summarizeWorkers(views: WorkerView[]): WorkerSummary {
    const total = views.length;
    const active = views.filter((view) => view.active).length;
    const done = views.filter((view) => view.statusKey === "done").length;
    const failed = views.filter((view) => view.statusKey === "failed").length;
    const stopped = views.filter((view) => view.statusKey === "stopped").length;
    const elapsedMs = views.reduce((max, view) => Math.max(max, view.elapsedMs), 0);
    const settled = active === 0;
    let text = "";
    if (!total) text = "";
    else if (!settled) {
        const queued = views.filter((view) => view.statusKey === "queued").length;
        const waiting = views.filter((view) => view.statusKey === "waiting").length;
        const running = Math.max(0, active - queued - waiting);
        const parts = [running + " 个执行中"];
        if (queued) parts.push(queued + " 个排队");
        if (waiting) parts.push(waiting + " 个等待");
        text = total + " 个 agent：" + parts.join(" · ");
    } else if (failed === total) text = total + " 个 agent 失败";
    else {
        const parts: string[] = [];
        if (done) parts.push(done + " 个完成");
        if (failed) parts.push(failed + " 个失败");
        if (stopped) parts.push(stopped + " 个已停止");
        text = (done === total ? total + " 个 agent 已完成" : parts.join(" · "));
    }
    return { total, active, done, failed, stopped, settled, text, elapsedMs };
}
