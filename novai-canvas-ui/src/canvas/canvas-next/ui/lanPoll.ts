/**
 * 好友 / 好友申请轮询的公共调度（画布内模块级单例）。
 *
 * 背景：原来 LanChat 每 5 秒各拉一次 /api/cloud/friends 与 /api/cloud/friends/requests，
 * 每个画布实例一个定时器；画布被外壳藏起来时 document.hidden 还是 false，照样打网关。
 * 这里统一收口：
 * - 30 秒一轮；窗口 / iframe 不可见时完全停掉，重新可见立刻补一次；
 * - 同一时刻最多一个请求在途；失败按 2 倍指数退避，封顶 5 分钟；
 * - 云端模式下多个标签页共用一个「主轮询」（localStorage 租约选主），
 *   主标签拉到的结果通过 BroadcastChannel 广播给其它标签，不再每个画布各打一份网关；
 * - LanChat 的所有实例订阅同一份结果，组件卸载只退订，不各自起定时器。
 */

export const LAN_POLL_INTERVAL_MS = 30_000;
export const LAN_POLL_MAX_BACKOFF_MS = 5 * 60_000;

const LEASE_MS = 45_000;
const LEASE_WATCH_MS = 5_000;
const CHANNEL_NAME = "novai-lan-poll";
const LEASE_KEY = "novai-lan-poll.lease";
const PRESENCE_KEY = "novai-lan-poll.presence";
/** 在线心跳是账号级的：多个画布标签里只让一个真正发，避免每个实例都打一次 */
const PRESENCE_LEASE_MS = 60_000;
const TAB_ID = newTabId();

export type LanPollOutcome<T = any> = { ok: boolean; data: T | null };
export type LanPollSnapshot = { friends?: LanPollOutcome; requests?: LanPollOutcome };

export type LanPollFetchers = {
  friends: () => Promise<LanPollOutcome>;
  requests: () => Promise<LanPollOutcome>;
  /** 云端账号才需要跨标签页共用；局域网模式各标签拉自己的本机后端 */
  shared?: () => boolean;
};

export type LanPollBus = {
  post: (message: any) => void;
  subscribe: (handler: (message: any) => void) => () => void;
};

export type LanPollLease = {
  read: () => { id: string; until: number } | null;
  write: (value: { id: string; until: number }) => void;
  remove: () => void;
};

export type LanPollerOptions = {
  intervalMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => any;
  clearTimer?: (handle: any) => void;
  bus?: LanPollBus | null;
  lease?: LanPollLease | null;
  tabId?: string;
  /** false 时不挂 document / message 事件（单测用） */
  listen?: boolean;
};

export type LanPoller = {
  readonly intervalMs: number;
  readonly maxBackoffMs: number;
  setFetchers: (fetchers: LanPollFetchers | null) => void;
  subscribe: (handler: (snapshot: LanPollSnapshot) => void) => () => void;
  start: () => void;
  stop: () => void;
  /** 外部操作（加好友、同意申请等）之后想立刻刷新一次 */
  refresh: () => void;
  setFrameVisible: (visible: boolean) => void;
  observeTarget: (target: Element | null) => void;
  isVisible: () => boolean;
  dispose: () => void;
};

function newTabId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    /* 老浏览器没有 randomUUID */
  }
  return "t" + Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function defaultBus(): LanPollBus | null {
  // 只在浏览器里建通道：Node 单测里 import 这个模块不应该留下一个 BroadcastChannel 把进程吊住
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME);
    return {
      post: (message) => {
        try { channel.postMessage(message); } catch { /* 通道已关 */ }
      },
      subscribe: (handler) => {
        const listener = (event: MessageEvent) => handler(event.data);
        channel.addEventListener("message", listener);
        return () => {
          try { channel.removeEventListener("message", listener); } catch { /* 已卸载 */ }
          try { channel.close(); } catch { /* 通道已关 */ }
        };
      },
    };
  } catch {
    return null;
  }
}

type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

/**
 * 云端在线心跳用：返回 true 表示这次由本标签发心跳。
 * 租约 60 秒，发一次续一次；主心跳的标签关掉后，其它标签最多一分钟内接手。
 * localStorage 不可用（隐私模式 / 非浏览器）时退化为每个标签各发一次，行为与以前一致。
 */
export function claimPresenceBeat(nowMs: number = Date.now(), store?: KeyValueStore | null,
                                  tabId: string = TAB_ID): boolean {
  let storage: KeyValueStore | null = store === undefined ? null : store;
  if (store === undefined) {
    try { storage = typeof window === "undefined" ? null : window.localStorage; } catch { storage = null; }
  }
  if (!storage) return true;
  try {
    const raw = storage.getItem(PRESENCE_KEY);
    const current = raw ? JSON.parse(raw) : null;
    if (current && current.id !== tabId && Number(current.until) > nowMs) return false;
    storage.setItem(PRESENCE_KEY, JSON.stringify({ id: tabId, until: nowMs + PRESENCE_LEASE_MS }));
    return true;
  } catch {
    return true;
  }
}

function defaultLease(): LanPollLease | null {
  if (typeof window === "undefined") return null;
  try {
    const storage = window.localStorage;
    if (!storage) return null;
    return {
      read: () => {
        try {
          const raw = storage.getItem(LEASE_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed.id !== "string" || typeof parsed.until !== "number") return null;
          return { id: parsed.id, until: parsed.until };
        } catch {
          return null;
        }
      },
      write: (value) => {
        try { storage.setItem(LEASE_KEY, JSON.stringify(value)); } catch { /* 隐私模式写不了 */ }
      },
      remove: () => {
        try { storage.removeItem(LEASE_KEY); } catch { /* 隐私模式写不了 */ }
      },
    };
  } catch {
    return null;
  }
}

export function createLanPoller(options: LanPollerOptions = {}): LanPoller {
  const intervalMs = Math.max(1000, Number(options.intervalMs || LAN_POLL_INTERVAL_MS));
  const maxBackoffMs = Math.max(intervalMs, Number(options.maxBackoffMs || LAN_POLL_MAX_BACKOFF_MS));
  const now = options.now || (() => Date.now());
  const setTimer = options.setTimer || ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimerFn = options.clearTimer || ((handle: any) => clearTimeout(handle));
  const tabId = options.tabId || TAB_ID;
  const bus = options.bus === undefined ? defaultBus() : options.bus;
  const lease = options.lease === undefined ? defaultLease() : options.lease;

  let enabled = false;
  let fetchers: LanPollFetchers | null = null;
  let visibleDoc = true;
  let visibleFrame = true;
  let visibleHit = true;
  let timer: any = null;
  let leaseWatch: any = null;
  let inFlight = false;
  let failures = 0;
  let leader = false;
  let lastSnapshot: LanPollSnapshot | null = null;
  let lastSnapshotAt = 0;
  let lastHelloAt = -1e12;
  const subscribers = new Set<(snapshot: LanPollSnapshot) => void>();

  const isVisible = () => visibleDoc && visibleFrame && visibleHit;

  function clearPoll(): void {
    if (timer !== null) {
      clearTimerFn(timer);
      timer = null;
    }
  }

  function clearLeaseWatch(): void {
    if (leaseWatch !== null) {
      clearTimerFn(leaseWatch);
      leaseWatch = null;
    }
  }

  function schedule(delayMs: number): void {
    clearPoll();
    timer = setTimer(() => {
      timer = null;
      void runCycle();
    }, Math.max(0, delayMs));
  }

  function notify(snapshot: LanPollSnapshot): void {
    for (const handler of Array.from(subscribers)) {
      try { handler(snapshot); } catch { /* 单个订阅抛错不影响别人 */ }
    }
  }

  function broadcast(snapshot: LanPollSnapshot): void {
    if (!bus) return;
    bus.post({ type: "snapshot", tabId, at: now(), snapshot });
  }

  /** 刚可见 / 刚挂载时向主轮询要一份最新结果，别等下一个 30 秒 */
  function hello(): void {
    if (!bus) return;
    const stamp = now();
    if (stamp - lastHelloAt < 2000) return;
    lastHelloAt = stamp;
    bus.post({ type: "hello", tabId });
  }

  function acquireLease(): boolean {
    if (!lease) { leader = true; return true; }
    const current = lease.read();
    const stamp = now();
    if (current && current.id !== tabId && current.until > stamp) {
      leader = false;
      return false;
    }
    lease.write({ id: tabId, until: stamp + LEASE_MS });
    leader = true;
    return true;
  }

  function renewLease(): void {
    if (!lease || !leader) return;
    lease.write({ id: tabId, until: now() + LEASE_MS });
  }

  function releaseLease(): void {
    leader = false;
    if (!lease) return;
    const current = lease.read();
    if (!current || current.id === tabId) lease.remove();
  }

  function watchLease(): void {
    if (leaseWatch !== null || !lease || !enabled) return;
    leaseWatch = setTimer(() => {
      leaseWatch = null;
      if (!enabled || !isVisible() || !fetchers) return;
      if (inFlight) { watchLease(); return; }
      if (leader) return;
      if (acquireLease()) schedule(0);
      else watchLease();
    }, LEASE_WATCH_MS);
  }

  function shared(): boolean {
    try { return !!(fetchers && fetchers.shared && fetchers.shared()); } catch { return false; }
  }

  async function runCycle(): Promise<void> {
    if (!enabled || !isVisible() || !fetchers || inFlight) return;
    const sharedMode = shared();
    if (sharedMode && !acquireLease()) {
      // 别的标签在轮询：问它要一份最新结果，然后等它广播，自己不单独打网关
      hello();
      watchLease();
      return;
    }
    inFlight = true;
    const snapshot: LanPollSnapshot = {};
    let ok = true;
    try {
      const friends = await fetchers.friends().catch(() => ({ ok: false, data: null }));
      snapshot.friends = friends;
      ok = ok && !!friends.ok;
      const requests = await fetchers.requests().catch(() => ({ ok: false, data: null }));
      snapshot.requests = requests;
      ok = ok && !!requests.ok;
    } finally {
      inFlight = false;
    }
    if (!enabled) return;
    lastSnapshot = snapshot;
    lastSnapshotAt = now();
    notify(snapshot);
    if (sharedMode) {
      renewLease();
      broadcast(snapshot);
    }
    failures = ok ? 0 : Math.min(failures + 1, 16);
    const delay = ok ? intervalMs : Math.min(intervalMs * Math.pow(2, failures), maxBackoffMs);
    if (isVisible()) schedule(delay);
  }

  function refresh(): void {
    if (!enabled || !isVisible() || inFlight || !fetchers) return;
    schedule(0);
  }

  function applyVisibility(): void {
    if (!enabled) return;
    if (!isVisible()) {
      clearPoll();
      releaseLease();
      return;
    }
    // 重新可见：立刻补一次；跨标签时先问主轮询要一份最新结果
    if (!inFlight) schedule(0);
    if (shared()) {
      hello();
      watchLease();
    }
  }

  const onMessage = (message: any): void => {
    if (!message || typeof message !== "object") return;
    if (message.type === "hello") {
      if (!leader || !lastSnapshot) return;
      if (now() - lastSnapshotAt > intervalMs * 2) return;
      if (bus) bus.post({ type: "snapshot", tabId, at: lastSnapshotAt, snapshot: lastSnapshot });
      return;
    }
    if (message.type !== "snapshot" || message.tabId === tabId) return;
    const snapshot = message.snapshot;
    if (!snapshot || typeof snapshot !== "object") return;
    if (!enabled || !shared()) return;
    notify(snapshot);
  };

  let detachBus: (() => void) | null = null;
  if (bus) detachBus = bus.subscribe(onMessage);

  if (options.listen !== false && typeof window !== "undefined" && typeof document !== "undefined") {
    visibleDoc = document.visibilityState !== "hidden";
    document.addEventListener("visibilitychange", () => {
      visibleDoc = document.visibilityState !== "hidden";
      applyVisibility();
    });
    window.addEventListener("message", (event: MessageEvent) => {
      const data = event.data;
      if (!data || typeof data !== "object" || data.type !== "novai:frame-visible") return;
      visibleFrame = !!data.visible;
      applyVisibility();
    });
    window.addEventListener("pagehide", () => { releaseLease(); });
  }

  return {
    intervalMs,
    maxBackoffMs,
    setFetchers(next) {
      fetchers = next;
      failures = 0;
      if (enabled) refresh();
    },
    subscribe(handler) {
      subscribers.add(handler);
      return () => { subscribers.delete(handler); };
    },
    start() {
      if (enabled) { refresh(); return; }
      enabled = true;
      if (shared()) {
        hello();
        watchLease();
      }
      if (isVisible()) schedule(0);
    },
    stop() {
      enabled = false;
      clearPoll();
      clearLeaseWatch();
      releaseLease();
    },
    refresh,
    setFrameVisible(next) {
      visibleFrame = !!next;
      applyVisibility();
    },
    observeTarget(target) {
      if (!target || typeof IntersectionObserver === "undefined") return;
      try {
        const observer = new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          visibleHit = entry.isIntersecting;
          applyVisibility();
        });
        observer.observe(target);
      } catch {
        /* 没有 IntersectionObserver 就只靠 visibilitychange / 外壳消息 */
      }
    },
    isVisible,
    dispose() {
      this.stop();
      subscribers.clear();
      if (detachBus) { detachBus(); detachBus = null; }
    },
  };
}

/** 画布里所有 LanChat 实例共用这一份 */
export const lanPoller: LanPoller = createLanPoller();
