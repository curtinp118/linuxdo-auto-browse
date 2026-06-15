// ==UserScript==
// @name         LinuxDo Auto Browse
// @namespace    https://github.com/curtinp118
// @version      1.0.1
// @description  LinuxDo 论坛自动浏览行为模拟器 — 模拟真实用户阅读
// @author       Curtinp118
// @match        https://linux.do/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @noframes
// @license      CC-BY-NC-4.0
// @icon         https://www.google.com/s2/favicons?sz=64&domain=linux.do
// @updateURL    https://raw.githubusercontent.com/curtinp118/linuxdo-auto-browse/main/linuxdo-auto-browse.user.js
// @downloadURL  https://raw.githubusercontent.com/curtinp118/linuxdo-auto-browse/main/linuxdo-auto-browse.user.js
// ==/UserScript==

/**
 * LinuxDo Auto Browse v1.0.1 — 自动浏览帖子、点赞、评论区滚读
 *
 * 架构:
 *   logManager      → 分级日志（DEBUG/INFO/WARN/ERROR）
 *   errorManager    → 统一异常处理（记录+统计+去重）
 *   configManager   → 配置持久化 + 启动校验（GM/localStorage 双通道）
 *   stateManager    → 运行状态 + 定时器注册表 + 历史记录
 *   statsManager    → 数据统计（即时持久化 + 启动恢复）
 *   domCache        → DOM 查询缓存（减少重查）
 *   dragManager     → 可拖拽（边界限制 + 位置持久化）
 *   Utils           → 纯工具函数
 *   PageRouter      → 统一页面识别器（6 种页面类型）+ waitForPage(abortCheck)
 *   navigateManager → 帖子导航（顺序/随机 + prev/next + 错误检测）
 *   uiManager       → 面板渲染（纯 UI，无业务逻辑）
 *   browseEngine    → 自动浏览逻辑（阅读模拟 + 状态机 + 心跳）
 *
 */

(function () {
  'use strict';

  // ═══════════════════════════════════════════════════════════
  //  § 0. 浏览器兼容层 + 常量定义
  // ═══════════════════════════════════════════════════════════

  const BrowserCompat = (() => {
    const ua = navigator.userAgent || '';
    const isSafari = /Safari/.test(ua) && !/Chrome/.test(ua);
    const isIOS = /iPhone|iPad|iPod/.test(ua);
    const isWebKit = /WebKit/.test(ua);
    const isFirefox = /Firefox/.test(ua);

    // Safari 不支持 performance.now() 精度限制
    const now = () => {
      try { return performance.now(); } catch { return Date.now(); }
    };

    // Safari passive event 支持检测
    let supportsPassive = false;
    try {
      const opts = Object.defineProperty({}, 'passive', {
        get() { supportsPassive = true; return false; }
      });
      window.addEventListener('test', null, opts);
      window.removeEventListener('test', null, opts);
    } catch {}

    // requestIdleCallback 兼容
    const requestIdle = window.requestIdleCallback || ((cb) => setTimeout(cb, 1));

    return {
      isSafari, isIOS, isWebKit, isFirefox,
      now, supportsPassive, requestIdle,
      passiveOpt: supportsPassive ? { passive: false } : false,
    };
  })();

  // ─── 魔法值常量化 ───

  const CONSTANTS = Object.freeze({
    VERSION: '1.0.1',
    PREFIX: '[LD-Auto]',

    // 多标签页心跳
    HB_KEY: 'ldab_tab_heartbeat',
    HB_TTL: 15000,
    HB_INTERVAL: 5000,

    // 历史记录
    MAX_VIEWED: 10000,
    MAX_ERRORS: 50,
    HISTORY_RETENTION_DAYS: 100,  // Connect 百日滚动窗口
    MAX_CLOUDFLARE_RETRY: 3,

    // 定时器间隔
    UI_REFRESH_INTERVAL: 1000,
    ALIVE_GUARD_INTERVAL: 3000,
    URL_WATCH_INTERVAL: 500,
    STATS_FLUSH_INTERVAL: 5000,
    STUCK_DETECT_INTERVAL: 10000,
    STUCK_THRESHOLD: 30000,
    RATE_LIMIT_EVENT_THROTTLE: 10000,

    // 导航延迟
    NAV_DELAY_MIN: 200,
    NAV_DELAY_MAX: 500,
    ROUTE_CHANGE_DELAY: 300,
    RESUME_DELAY: 3000,

    // 行为概率
    SCROLL_JITTER_PROBABILITY: 0.30, // 30% 微调滚动

    // 点赞策略
    LIKE_COOLDOWN_MIN_MS: 120_000,   // 最小冷却 2 分钟
    LIKE_COOLDOWN_MAX_MS: 300_000,   // 最大冷却 5 分钟
    LIKE_COOLDOWN_DEEP_MIN_MS: 60_000, // 深度模式最小冷却 1 分钟
    MAX_LIKES_PER_TOPIC: 1,          // 单帖点赞上限
    MAX_LIKES_PER_HOUR: 6,           // 每小时上限
    MAX_LIKES_PER_DAY: 35,           // 每日上限
    LIKE_PROBABILITY_DEFAULT: 0.08,  // 默认点赞概率 8%
    LIKE_PROBABILITY_DEEP: 0.15,     // 深度模式 15%
    LIKE_PROBABILITY_LIGHT: 0.04,    // 轻度模式 4%
    RECENT_LIKE_WINDOW: 20,          // 近期点赞 postId 缓存数
    NEAR_POST_THRESHOLD: 3,          // 连续楼层间距阈值

    // 滚动参数
    SCROLL_JITTER_PX: 15,
    SCROLL_EASE_DURATION: 450,
    BOTTOM_DETECT_THRESHOLD: 100,

    // localStorage 容量保护
    LS_MAX_SIZE: 4 * 1024 * 1024, // 4MB 安全阈值
    LS_CLEANUP_TARGET: 3 * 1024 * 1024, // 清理到 3MB

    // 拖拽边界
    DRAG_MIN_VISIBLE: 40,
    DRAG_THRESHOLD: 4,
  });

  // ─── TAB_ID + 多标签页心跳检测 ───

  const TAB_ID = 'tab_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  let _isSilent = false;
  let _cloudflareRetryCount = 0;
  let _pendingRateLimit429 = null;

  function _writeHB() {
    try { localStorage.setItem(CONSTANTS.HB_KEY, JSON.stringify({ id: TAB_ID, t: Date.now() })); } catch {}
  }

  function _otherTabActive() {
    try {
      const raw = localStorage.getItem(CONSTANTS.HB_KEY);
      if (!raw) return false;
      const { id, t } = JSON.parse(raw);
      // 忽略极新心跳（<2s），可能是页面刷新导致的残留
      if (id !== TAB_ID && (Date.now() - t) < 2000) return false;
      return id !== TAB_ID && (Date.now() - t) < CONSTANTS.HB_TTL;
    } catch { return false; }
  }

  function _emitRateLimit429(detail) {
    _pendingRateLimit429 = detail;
    try {
      window.dispatchEvent(new CustomEvent('ldab:rate-limit-429', { detail }));
    } catch {}
  }

  const rateLimitGuard = (() => {
    let _lastReportAt = 0;

    function _isTiming429(status, url) {
      return Number(status) === 429 && String(url || '').includes('/topics/timings');
    }

    function _report(source, status, url, method) {
      if (!_isTiming429(status, url)) return;
      const now = Date.now();
      if (now - _lastReportAt < CONSTANTS.RATE_LIMIT_EVENT_THROTTLE) return;
      _lastReportAt = now;
      _emitRateLimit429({ source, status: Number(status), url: String(url || ''), method: method || '', time: now });
    }

    function _patchFetch() {
      if (typeof window.fetch !== 'function' || window.__LDAB_FETCH_PATCHED__) return;
      window.__LDAB_FETCH_PATCHED__ = true;
      const nativeFetch = window.fetch;
      window.fetch = function (...args) {
        const input = args[0];
        const fallbackUrl = typeof input === 'string' ? input : input?.url || '';
        return nativeFetch.apply(this, args).then(resp => {
          _report('fetch', resp?.status, resp?.url || fallbackUrl, args[1]?.method || input?.method || 'GET');
          return resp;
        });
      };
    }

    function _patchXHR() {
      const proto = window.XMLHttpRequest?.prototype;
      if (!proto || window.__LDAB_XHR_PATCHED__) return;
      window.__LDAB_XHR_PATCHED__ = true;
      const nativeOpen = proto.open;
      const nativeSend = proto.send;
      proto.open = function (method, url, ...rest) {
        this.__ldabMethod = method;
        this.__ldabUrl = url;
        return nativeOpen.call(this, method, url, ...rest);
      };
      proto.send = function (...args) {
        this.addEventListener('loadend', () => {
          _report('xhr', this.status, this.responseURL || this.__ldabUrl, this.__ldabMethod);
        });
        return nativeSend.apply(this, args);
      };
    }

    _patchFetch();
    _patchXHR();

    return { report: _report };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 1. logManager — 结构化日志系统（Structured Logging）
  // ═══════════════════════════════════════════════════════════

  const logManager = (() => {
    const LEVEL = Object.freeze({ DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, FATAL: 4 });
    const LEVEL_TAG = Object.freeze({ 0: 'DBG', 1: 'INF', 2: 'WRN', 3: 'ERR', 4: 'FTL' });
    const CONSOLE_FN = Object.freeze({ 0: 'log', 1: 'log', 2: 'warn', 3: 'error', 4: 'error' });

    let _level = LEVEL.INFO;
    const _buffer = [];          // 日志回放缓冲区
    const MAX_BUFFER = 500;

    // ─── 时间戳 ───
    function _ts() {
      const d = new Date();
      const p = (n, l = 2) => String(n).padStart(l, '0');
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    // ─── 状态快照（每条日志自动附加，统一为嵌套结构） ───
    function _snapshot() {
      try {
        const s = stateManager?.state || {};
        return {
          engine: { enabled: !!s.enabled, paused: !!s.paused, startTime: s.startTime||0, roundCount: s.roundCount||0 },
          config: { speed: configManager?.get?.('speed'), browseMode: configManager?.get?.('browseMode'),
                    postFilter: configManager?.get?.('postFilter'), autoLike: configManager?.get?.('autoLike'),
                    postDurationSec: configManager?.get?.('postDurationSec'), intensity: configManager?.get?.('intensity') },
          runtime: { url: location.href, scrollY: window.scrollY, topicId: PageRouter?.getCurrentPage?.()?.id || null },
          // 关联 ID（FIX-003）
          traceId: traceManager?.getTraceId?.() || null,
          topicTraceId: traceManager?.getTopicTraceId?.() || null,
        };
      } catch { return {}; }
    }

    // ─── 核心日志函数 ───
    // 格式: [PREFIX] [TS] [LEVEL] [MODULE] [ACTION] | message | {metadata}
    function _emit(lvl, module, action, message, meta) {
      if (lvl < _level) return;
      const tag = LEVEL_TAG[lvl];
      const fn = CONSOLE_FN[lvl];
      const ts = _ts();
      const snap = _snapshot();

      const entry = {
        ts, level: tag, module, action, message,
        ...snap,
        ...(meta && typeof meta === 'object' ? meta : {}),
      };

      const prefix = `${CONSTANTS.PREFIX} [${ts}] [${tag}] [${module}] [${action}]`;
      const detail = meta && typeof meta === 'object' && Object.keys(meta).length > 0
        ? ` | ${message} | ${JSON.stringify(meta)}`
        : ` | ${message}`;

      console[fn](`${prefix}${detail}`);

      _buffer.push(entry);
      if (_buffer.length > MAX_BUFFER) _buffer.splice(0, _buffer.length - MAX_BUFFER);
    }

    // ─── 模块级日志器工厂 ───
    function create(module) {
      return {
        debug:   (action, msg, meta) => _emit(LEVEL.DEBUG, module, action, msg, meta),
        info:    (action, msg, meta) => _emit(LEVEL.INFO,  module, action, msg, meta),
        warn:    (action, msg, meta) => _emit(LEVEL.WARN,  module, action, msg, meta),
        error:   (action, msg, meta) => _emit(LEVEL.ERROR, module, action, msg, meta),
        fatal:   (action, msg, meta) => _emit(LEVEL.FATAL, module, action, msg, meta),
        perf(label, fn) {
          if (_level > LEVEL.DEBUG) return fn();
          const start = performance.now();
          const result = fn();
          _emit(LEVEL.DEBUG, module, 'PERF', `${label}: ${(performance.now() - start).toFixed(2)}ms`);
          return result;
        },
        async perfAsync(label, fn) {
          if (_level > LEVEL.DEBUG) return fn();
          const start = performance.now();
          const result = await fn();
          _emit(LEVEL.DEBUG, module, 'PERF', `${label}: ${(performance.now() - start).toFixed(2)}ms`);
          return result;
        },
      };
    }

    // ─── 顶层 API ───
    return {
      LEVEL,
      setLevel(l) { _level = l; },
      getLevel() { return _level; },
      isDebug() { return _level === LEVEL.DEBUG; },

      create,

      log: (lvl, module, action, msg, meta) => _emit(lvl, module, action, msg, meta),

      // 向后兼容别名
      d: (...a) => _emit(LEVEL.DEBUG, 'legacy', 'LOG', a.join(' ')),
      i: (...a) => _emit(LEVEL.INFO,  'legacy', 'LOG', a.join(' ')),
      w: (...a) => _emit(LEVEL.WARN,  'legacy', 'LOG', a.join(' ')),
      e: (...a) => _emit(LEVEL.ERROR, 'legacy', 'LOG', a.join(' ')),
      action: (...a) => _emit(LEVEL.INFO, 'ui', 'USER_ACTION', a.join(' ')),

      perf: (label, fn) => {
        if (_level > LEVEL.DEBUG) return fn();
        const start = performance.now();
        const result = fn();
        _emit(LEVEL.DEBUG, 'perf', 'MEASURE', `${label}: ${(performance.now() - start).toFixed(2)}ms`);
        return result;
      },
      perfAsync: async (label, fn) => {
        if (_level > LEVEL.DEBUG) return fn();
        const start = performance.now();
        const result = await fn();
        _emit(LEVEL.DEBUG, 'perf', 'MEASURE', `${label}: ${(performance.now() - start).toFixed(2)}ms`);
        return result;
      },

      // 日志回放
      getBuffer() { return [..._buffer]; },
      clearBuffer() { _buffer.length = 0; },
      dumpBuffer() { console.table(_buffer.slice(-50)); },

      // FIX-006: Debug 导出能力
      exportLogs() {
        return JSON.stringify({
          level: _level,
          totalEntries: _buffer.length,
          entries: _buffer,
        }, null, 2);
      },
    };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 1.5. traceManager — 全链路行为追踪系统
  // ═══════════════════════════════════════════════════════════

  const traceManager = (() => {
    const MAX_EVENTS = 2000;
    let _traceId = null, _sessionId = null;
    let _topicTraceId = null, _topicStartTime = 0;
    let _events = [], _prevEventId = null, _eventSeq = 0;

    function _genId(pfx) { return `${pfx}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,7)}`; }

    function _snap() {
      try {
        const s = stateManager?.state || {};
        return {
          engine: { enabled: !!s.enabled, paused: !!s.paused, startTime: s.startTime||0, roundCount: s.roundCount||0 },
          config: { speed: configManager?.get?.('speed'), browseMode: configManager?.get?.('browseMode'),
                    postFilter: configManager?.get?.('postFilter'), autoLike: configManager?.get?.('autoLike'),
                    postDurationSec: configManager?.get?.('postDurationSec'), intensity: configManager?.get?.('intensity') },
          runtime: { url: location.href, scrollY: window.scrollY, topicId: PageRouter?.getCurrentPage?.()?.id || null },
        };
      } catch { return {}; }
    }

    function emit(type, module, action, payload, stateBefore, stateAfter) {
      const eventId = `evt_${++_eventSeq}`;
      const event = {
        id: eventId, traceId: _traceId, sessionId: _sessionId, topicTraceId: _topicTraceId,
        timestamp: Date.now(), type, module, action,
        payload: payload || {},
        stateBefore: stateBefore || null,
        stateAfter: stateAfter || _snap(),
        prevEventId: _prevEventId,
      };
      _events.push(event);
      if (_events.length > MAX_EVENTS) _events.splice(0, _events.length - MAX_EVENTS);
      _prevEventId = eventId;
      return eventId;
    }

    function trace(type, mod, action, payload, before) { return emit(type, mod, action, payload, before); }

    function startSession() {
      _traceId = _genId('tr'); _sessionId = _genId('ses');
      _events = []; _prevEventId = null; _eventSeq = 0;
      emit('LIFECYCLE', 'traceManager', 'SESSION_START', { traceId: _traceId, sessionId: _sessionId, url: location.href });
      return { traceId: _traceId, sessionId: _sessionId };
    }
    function endSession(reason) {
      emit('LIFECYCLE', 'traceManager', 'SESSION_END', { reason: reason||'manual', totalEvents: _events.length,
        duration: _events.length > 1 ? _events[_events.length-1].timestamp - _events[0].timestamp : 0 });
    }

    function startTopic(topicId, topicTitle, reason) {
      _topicTraceId = _genId('top'); _topicStartTime = Date.now();
      emit('ROUTE', 'browseEngine', 'TOPIC_ENTER', { topicId, topicTitle, reason, topicTraceId: _topicTraceId });
      return _topicTraceId;
    }
    function endTopic(topicId, exitReason, details) {
      const duration = Date.now() - _topicStartTime;
      emit('ROUTE', 'browseEngine', 'TOPIC_EXIT', { topicId, topicTraceId: _topicTraceId, exitReason, durationMs: duration, ...details });
      const ended = _topicTraceId; _topicTraceId = null; return ended;
    }

    function getTimeline(filter) {
      let r = [..._events];
      if (filter?.topicTraceId) r = r.filter(e => e.topicTraceId === filter.topicTraceId);
      if (filter?.type) r = r.filter(e => e.type === filter.type);
      if (filter?.module) r = r.filter(e => e.module === filter.module);
      if (filter?.since) r = r.filter(e => e.timestamp >= filter.since);
      return r;
    }
    function replay(traceId) {
      const evts = traceId ? _events.filter(e => e.traceId === traceId) : _events;
      return evts.map(e => ({ time: new Date(e.timestamp).toISOString().slice(11,23), type: e.type, module: e.module, action: e.action, payload: e.payload, state: e.stateAfter }));
    }
    function getLastErrorContext() {
      const errs = _events.filter(e => e.type === 'ERROR').slice(-1);
      if (!errs.length) return null;
      const idx = _events.indexOf(errs[0]);
      return { error: errs[0], last10Events: _events.slice(Math.max(0, idx-10), idx+1), stateAtError: errs[0].stateAfter };
    }
    function exportJSON() { return JSON.stringify({ traceId: _traceId, sessionId: _sessionId, totalEvents: _events.length, events: _events }, null, 2); }
    function getStats() {
      const byType = {}; for (const e of _events) byType[e.type] = (byType[e.type]||0)+1;
      return { traceId: _traceId, sessionId: _sessionId, currentTopicTraceId: _topicTraceId, totalEvents: _events.length, byType };
    }
    function getTraceId() { return _traceId; }
    function getSessionId() { return _sessionId; }
    function getTopicTraceId() { return _topicTraceId; }
    function clear() { _events = []; _prevEventId = null; }

    return { emit, trace, startSession, endSession, startTopic, endTopic, getTimeline, replay, getLastErrorContext, exportJSON, getStats, getTraceId, getSessionId, getTopicTraceId, clear, snap: _snap };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 2. errorManager — 结构化异常处理 + 自动归因
  // ═══════════════════════════════════════════════════════════

  const errorManager = (() => {
    const _errors = [];
    const _log = logManager.create('errorManager');

    // ─── 错误分类体系 ───
    const CATEGORY = Object.freeze({
      DOM_ERROR:          'DOM_ERROR',
      NAVIGATION_ERROR:   'NAVIGATION_ERROR',
      TIMER_ERROR:        'TIMER_ERROR',
      STATE_ERROR:        'STATE_ERROR',
      CONFIG_ERROR:       'CONFIG_ERROR',
      RUNTIME_ERROR:      'RUNTIME_ERROR',
      NETWORK_ERROR:      'NETWORK_ERROR',
    });

    // ─── 自动错误归因 ───
    function _classify(module, message, stack) {
      const msg = (message || '').toLowerCase();
      const stk = (stack || '').toLowerCase();
      if (msg.includes('selector') || msg.includes('null') || msg.includes('undefined is not') ||
          msg.includes('cannot read') || msg.includes('queryselector') || stk.includes('domcache'))
        return CATEGORY.DOM_ERROR;
      if (msg.includes('navigation') || msg.includes('route') || msg.includes('location') ||
          module === 'navigate' || module === 'navigateManager')
        return CATEGORY.NAVIGATION_ERROR;
      if (msg.includes('timer') || msg.includes('timeout') || msg.includes('interval') ||
          module === 'timer' || module === 'postTimer')
        return CATEGORY.TIMER_ERROR;
      if (msg.includes('state') || msg.includes('conflict') || msg.includes('inconsist'))
        return CATEGORY.STATE_ERROR;
      if (msg.includes('config') || msg.includes('invalid') || msg.includes('missing') ||
          module === 'config')
        return CATEGORY.CONFIG_ERROR;
      if (msg.includes('fetch') || msg.includes('network') || msg.includes('http') ||
          msg.includes('cors') || msg.includes('csrf'))
        return CATEGORY.NETWORK_ERROR;
      return CATEGORY.RUNTIME_ERROR;
    }

    function record(module, message, stack, context) {
      const category = _classify(module, message, stack);
      const entry = {
        category, module, message, stack: stack || '',
        context: context || {},
        time: Date.now(),
        url: location.href,
        page: PageRouter?.getCurrentPage?.()?.type || 'unknown',
      };
      _errors.push(entry);
      if (_errors.length > CONSTANTS.MAX_ERRORS) _errors.splice(0, _errors.length - CONSTANTS.MAX_ERRORS);
      _log.error(category, message, {
        module,
        stack: stack?.split('\n')?.slice(0, 3)?.join(' ← ') || '',
        ...context,
      });
      statsManager?.recordError?.(module);
    }

    function error(opts) {
      const { module, action, message, stack, context } = opts;
      record(module, `[${action}] ${message}`, stack, context);
    }

    function getAll() { return [..._errors]; }
    function getCount() { return _errors.length; }
    function clear() { _errors.length = 0; }
    function getRecentSummary(count = 5) {
      return _errors.slice(-count).map(e => ({
        category: e.category, module: e.module, message: e.message,
        time: new Date(e.time).toLocaleTimeString(),
      }));
    }
    function getCategoryStats() {
      const stats = {};
      for (const e of _errors) stats[e.category] = (stats[e.category] || 0) + 1;
      return stats;
    }

    window.addEventListener('error', (e) => {
      record('global', e.message || 'Unknown error', `${e.filename || ''}:${e.lineno || 0}:${e.colno || 0}`);
    });
    window.addEventListener('unhandledrejection', (e) => {
      record('promise', String(e.reason || 'Unhandled rejection'), e.reason?.stack || '');
    });

    // FIX-006: Debug 导出能力
    function exportErrors() {
      return JSON.stringify({
        totalErrors: _errors.length,
        errors: _errors,
        categoryStats: getCategoryStats(),
      }, null, 2);
    }

    return { CATEGORY, record, error, getAll, getCount, clear, getRecentSummary, getCategoryStats, exportErrors };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 3. configManager — 配置持久化 + 启动校验
  // ═══════════════════════════════════════════════════════════

  const configManager = (() => {
    const log = logManager.create('configManager');
    const hasGM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
    const PREFIX = 'ldab_';

    const _defaults = {
      speed: 50,  // 0-100 无极变速
      intensity: 'medium',
      browseMode: 'random',
      autoNext: true,
      autoLike: false,
      autoLikeProbability: 0.08,  // 点赞概率 0~1
      minLikeIntervalSec: 120,    // 最小冷却秒
      maxLikeIntervalSec: 300,    // 最大冷却秒
      maxLikesPerTopic: 1,        // 单帖上限
      maxLikesPerHour: 6,         // 每小时上限
      maxLikesPerDay: 35,         // 每日上限
      postFilter: 'latest',  // 'latest' | 'new' | 'hot' | 'unread'
      durationMin: 0,        // 总运行时长（分钟）
      postDurationSec: 300,  // 每篇帖子最大阅读时间（秒，默认 300s = 5分钟）
      collapsed: false,
      activeTab: 'browse',
      running: false,
      paused: false,
      viewed: [],
      panelPos: null,
      pinnedUrls: '',   // 固定帖子 URL，换行分隔
      debugMode: false, // DEBUG 模式
    };

    // ─── localStorage 容量保护 ───

    function _checkLsCapacity() {
      try {
        let total = 0;
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          total += (key?.length || 0) + (localStorage.getItem(key)?.length || 0);
        }
        if (total > CONSTANTS.LS_MAX_SIZE) {
          log.warn('LS_CAPACITY', `localStorage 超限 (${(total / 1024).toFixed(0)}KB)，清理旧数据`);
          _cleanupLs();
        }
      } catch {}
    }

    function _cleanupLs() {
      try {
        // 优先清理 stats.lastTopicTitle（大字段），不优先裁剪 viewed
        const statsRaw = localStorage.getItem(PREFIX + 'stats');
        if (statsRaw) {
          const stats = JSON.parse(statsRaw);
          if (stats.lastTopicTitle) { delete stats.lastTopicTitle; localStorage.setItem(PREFIX + 'stats', JSON.stringify(stats)); }
        }
        // 清理 trace 数据
        const traceRaw = localStorage.getItem(PREFIX + 'trace');
        if (traceRaw && traceRaw.length > 50000) { localStorage.removeItem(PREFIX + 'trace'); log.info('LS_CLEANUP', '清理 trace 数据'); }
      } catch (e) {
        log.error('LS_CLEANUP', 'localStorage 清理失败:', e.message);
      }
    }

    /** 活跃强度预设 — 同时控制浏览行为参数 */
    const INTENSITY = Object.freeze({
      low:    Object.freeze({ label: '🌙', name: '低强度', topicsPerRound: 3,  restMin: 10000, restMax: 20000, scrollMultiplier: 0.75, thinkMultiplier: 0.75, bottomRetryMax: 1 }),
      medium: Object.freeze({ label: '☀️', name: '中强度', topicsPerRound: 6,  restMin: 5000,  restMax: 12000, scrollMultiplier: 1.0,  thinkMultiplier: 1.0,  bottomRetryMax: 2 }),
      high:   Object.freeze({ label: '🔥', name: '高强度', topicsPerRound: 12, restMin: 2000,  restMax: 6000,  scrollMultiplier: 1.25, thinkMultiplier: 1.25, bottomRetryMax: 3 }),
    });

    /** UI 映射表 */
    const UI_LABELS = {
      browseMode: { sequential: '顺序浏览', random: '随机浏览' },
      postFilter: { latest: '最新', new: '新帖', hot: '热门', unread: '未读' },
      intensity:  { low: '低强度', medium: '中强度', high: '高强度' },
      boolean:    { true: '开启', false: '关闭' },
      status:     { running: '运行中', paused: '已暂停', stopped: '已停止', error: '错误' },
    };
    const UI_DESCRIPTIONS = {
      browseMode: { sequential: '按当前列表顺序浏览未浏览过的帖子', random: '从待浏览队列中随机抽取帖子' },
      postFilter: { latest: '浏览最新列表中的帖子', new: '优先浏览新发布的帖子', hot: '优先浏览高热度帖子', unread: '优先浏览当前未读帖子' },
      intensity:  { low: '每轮浏览更少，帖子之间休息更久', medium: '默认浏览节奏', high: '每轮浏览更多，帖子之间休息更短' },
    };

    /** 格式化配置项标签 */
    function formatOptionLabel(key, value) {
      if (UI_LABELS[key]?.[value] !== undefined) return UI_LABELS[key][value];
      if (typeof value === 'boolean') return UI_LABELS.boolean[String(value)] || String(value);
      return String(value);
    }

    /** 格式化用户操作日志 */
    function logUserOptionChange(key, oldValue, newValue) {
      const oldLabel = formatOptionLabel(key, oldValue);
      const newLabel = formatOptionLabel(key, newValue);
      if (key === 'browseMode') log.info('USER_ACTION', `浏览模式切换: ${oldLabel} → ${newLabel}`);
      else if (key === 'postFilter') log.info('USER_ACTION', `浏览列表切换: ${oldLabel} → ${newLabel}`);
      else if (key === 'intensity') log.info('USER_ACTION', `浏览强度切换: ${oldLabel} → ${newLabel}`);
      else if (typeof newValue === 'boolean') log.info('USER_ACTION', `${UI_DESCRIPTIONS[key]?.[key] || key}: ${newLabel}`);
      else log.info('USER_ACTION', `配置变更: ${key} = ${newLabel}`);
    }

    /** 启动校验：修复无效配置 */
    function validate() {
      { // speed: 兼容旧字符串值 + 范围校验
        let s = get('speed');
        if (typeof s === 'string') s = s === 'slow' ? 25 : s === 'fast' ? 75 : 50;
        if (typeof s !== 'number' || s < 0 || s > 100) s = 50;
        set('speed', s);
      }
      if (!INTENSITY[get('intensity')]) { log.warn('CONFIG_VALIDATE', '无效 intensity，重置为 medium'); set('intensity', 'medium'); }
      if (!['sequential', 'random', 'pinned'].includes(get('browseMode'))) { log.warn('CONFIG_VALIDATE', '无效 browseMode，重置为 random'); set('browseMode', 'random'); }
      if (typeof get('autoNext') !== 'boolean') set('autoNext', true);
      if (!['latest', 'new', 'hot', 'unread'].includes(get('postFilter'))) set('postFilter', 'latest');
      if (typeof get('collapsed') !== 'boolean') set('collapsed', false);
      if (typeof get('autoLike') !== 'boolean') set('autoLike', false);
      { // autoLikeProbability: 0~1
        let p = get('autoLikeProbability');
        if (typeof p !== 'number' || p < 0 || p > 1) p = 0.08;
        set('autoLikeProbability', p);
      }
      { // minLikeIntervalSec / maxLikeIntervalSec
        let mi = get('minLikeIntervalSec');
        let ma = get('maxLikeIntervalSec');
        if (typeof mi !== 'number' || mi < 30) mi = 120;
        if (typeof ma !== 'number' || ma < 60) ma = 300;
        if (mi > ma) ma = mi + 60;
        set('minLikeIntervalSec', mi);
        set('maxLikeIntervalSec', ma);
      }
      { // maxLikesPerTopic / maxLikesPerHour / maxLikesPerDay
        let t = get('maxLikesPerTopic');
        let h = get('maxLikesPerHour');
        let d = get('maxLikesPerDay');
        if (typeof t !== 'number' || t < 1 || t > 10) t = 1;
        if (typeof h !== 'number' || h < 1 || h > 30) h = 6;
        if (typeof d !== 'number' || d < 5 || d > 200) d = 35;
        set('maxLikesPerTopic', t);
        set('maxLikesPerHour', h);
        set('maxLikesPerDay', d);
      }
      if (typeof get('debugMode') !== 'boolean') set('debugMode', false);
      { // durationMin: 非负数
        let d = get('durationMin');
        if (typeof d !== 'number' || d < 0) d = 0;
        set('durationMin', d);
      }
      { // postDurationSec: 非负数
        let p = get('postDurationSec');
        if (typeof p !== 'number' || p < 0) p = 300;
        set('postDurationSec', p);
      }
    }

    function get(key, fallback) {
      const def = fallback !== undefined ? fallback : _defaults[key];
      try {
        if (hasGM) return GM_getValue(key, def);
        const raw = localStorage.getItem(PREFIX + key);
        return raw !== null ? JSON.parse(raw) : def;
      } catch { return def; }
    }

    function set(key, value) {
      try {
        if (hasGM) { GM_setValue(key, value); return; }
        // 每 10 次写入检查一次容量
        if (Math.random() < 0.1) _checkLsCapacity();
        localStorage.setItem(PREFIX + key, JSON.stringify(value));
      } catch (e) {
        if (e.name === 'QuotaExceededError') {
          log.warn('LS_CAPACITY', 'localStorage 已满，尝试清理');
          _cleanupLs();
          try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch {}
        } else {
          errorManager.record('config', `写入失败: ${key}`);
        }
      }
    }

    /** 速度等级标签 */
    function getSpeedLabel(v) {
      if (v <= 0) return '暂停滚动';
      if (v <= 30) return '慢速阅读';
      if (v <= 70) return '标准阅读';
      return '快速阅读';
    }
    function getSpeedDescription(v) {
      if (v <= 0) return '已暂停帖子页自动滚动，浏览引擎不会停止';
      if (v <= 30) return '较慢滚动，停顿时间更长';
      if (v <= 70) return '默认阅读节奏';
      return '较快滚动，停顿时间更短';
    }

    function getSpeedCfg() {
      const v = Math.max(0, Math.min(100, get('speed') || 50));

      // 速度 0：暂停滚动
      if (v === 0) {
        return Object.freeze({
          label: '暂停', name: '暂停滚动', value: 0,
          scrollPx: 0, scrollMs: 0,
          readMin: 0, readMax: 0,
          thinkMin: 0, thinkMax: 0,
          paused: true,
        });
      }

      // 1-100 线性插值
      const lerp = (a, b, t) => a + (b - a) * t;
      const t = (v - 1) / 99;

      return Object.freeze({
        label: getSpeedLabel(v),
        name: getSpeedLabel(v),
        value: v,
        scrollPx: Math.round(lerp(200, 800, t)),
        scrollMs: Math.round(lerp(600, 100, t)),
        readMin:  Math.round(lerp(3000, 300, t)),
        readMax:  Math.round(lerp(6000, 800, t)),
        thinkMin: Math.round(lerp(1500, 100, t)),
        thinkMax: Math.round(lerp(4000, 500, t)),
        paused: false,
      });
    }
    function getIntensityCfg() { return INTENSITY[get('intensity')] || INTENSITY.medium; }

    return { INTENSITY, UI_LABELS, UI_DESCRIPTIONS, formatOptionLabel, logUserOptionChange, get, set, getSpeedCfg, getSpeedCfgLabel: getSpeedLabel, getSpeedCfgDesc: getSpeedDescription, getIntensityCfg, validate };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 4. stateManager — 运行状态 + 定时器注册表 + 历史记录
  // ═══════════════════════════════════════════════════════════

  const stateManager = (() => {
    const log = logManager.create('stateManager');
    const _timers = new Map();
    let _nextId = 1;

    const state = {
      enabled: false,
      paused: false,
      startTime: 0,
      pausedTime: 0,
      pauseStart: 0,
      roundCount: 0,
      heartbeatTime: 0,
      mounted: false,
      inited: false,
      pageStartTime: 0,  // 当前页面开始阅读时间
      lastPageUrl: '',    // 上次页面 URL（用于检测页面变化）
      pauseReason: '',
      rateLimited: false,
      rateLimitAt: 0,
      rateLimitUrl: '',
      rateLimitMessage: '',
      // 点赞状态
      nextLikeAllowedAt: 0,     // 下次允许点赞的时间戳
      topicLikeCount: 0,        // 当前帖子已点赞数
      currentTopicId: '',       // 当前帖子 ID
      hourlyLikeCount: 0,       // 本小时点赞数
      dailyLikeCount: 0,        // 今日点赞数
      hourlyResetAt: 0,         // 小时重置时间
      dailyResetAt: 0,          // 日重置时间
      recentlyLikedPosts: [],   // 近期点赞 postId 列表（环形缓冲）
      lastLikedPostId: 0,       // 上次点赞的 postId
    };

    // ─── 历史记录（Map<id, {count, lastVisit}>，兼容旧数据） ───

    const _viewed = (() => {
      const raw = configManager.get('viewed');
      if (!Array.isArray(raw) || raw.length === 0) return new Map();
      if (typeof raw[0] === 'string') {
        const m = new Map();
        for (const id of raw) m.set(String(id), { count: 1, lastVisit: 0 });
        return m;
      }
      return new Map(raw.map(([id, rec]) => [String(id), rec || { count: 1, lastVisit: 0 }]));
    })();
    let _viewedDirty = false;

    const history = {
      has(id) { return _viewed.has(String(id)); },
      getRecord(id) { return _viewed.get(String(id)) || null; },
      getVisitCount(id) { return _viewed.get(String(id))?.count || 0; },
      get totalCount() { return _viewed.size; },

      add(id) {
        const s = String(id);
        if (!s || s === 'null' || s === 'undefined') return; // 输入校验
        const existing = _viewed.get(s);
        if (existing) {
          existing.count++;
          existing.lastVisit = Date.now();
        } else {
          _viewed.set(s, { count: 1, lastVisit: Date.now() });
        }
        _viewedDirty = true;
        this._scheduleSave();
        // 裁剪旧记录（按 lastVisit 时间排序，保留最近的）
        if (_viewed.size > CONSTANTS.MAX_VIEWED) {
          const entries = [..._viewed.entries()].sort((a, b) => (a[1].lastVisit || 0) - (b[1].lastVisit || 0));
          const excess = _viewed.size - CONSTANTS.MAX_VIEWED;
          for (let i = 0; i < excess; i++) _viewed.delete(entries[i][0]);
          log.info('LS_CLEANUP', `🧹 裁剪浏览记录: 移除 ${excess} 条 (保留 ${CONSTANTS.MAX_VIEWED})`);
        }
      },

      _saveTimer: null,
      _scheduleSave() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => { this.save(); this._saveTimer = null; }, 1000);
      },
      save() {
        if (!_viewedDirty) return;
        configManager.set('viewed', [..._viewed.entries()]);
        _viewedDirty = false;
      },

      /** 清理超过 100 天的旧记录（Connect 百日滚动窗口） */
      cleanupOldRecords() {
        const cutoff = Date.now() - CONSTANTS.HISTORY_RETENTION_DAYS * 86400000;
        let removed = 0;
        for (const [id, rec] of _viewed) {
          // lastVisit 为 0 表示旧数据（无时间戳），也清理
          if (rec.lastVisit > 0 && rec.lastVisit < cutoff) {
            _viewed.delete(id);
            removed++;
          }
        }
        if (removed > 0) {
          _viewedDirty = true;
          log.info('HISTORY_CLEANUP', `🧹 清理 ${removed} 条超过 ${CONSTANTS.HISTORY_RETENTION_DAYS} 天的旧记录`);
        }
        return removed;
      },

      clear() {
        _viewed.clear();
        _viewedDirty = true;
        this.save();
      },
    };

    // ─── 定时器注册 ───

    function regInterval(fn, ms) {
      const id = _nextId++;
      _timers.set(id, window.setInterval(fn, ms));
      return id;
    }

    function regTimeout(fn, ms) {
      const id = _nextId++;
      _timers.set(id, window.setTimeout(() => { _timers.delete(id); fn(); }, ms));
      return id;
    }

    function clearTimer(id) {
      const t = _timers.get(id);
      if (t !== undefined) { clearInterval(t); clearTimeout(t); _timers.delete(id); }
    }

    function clearAllTimers() {
      for (const [, t] of _timers) { clearInterval(t); clearTimeout(t); }
      _timers.clear();
    }

    return { state, history, regInterval, regTimeout, clearTimer, clearAllTimers };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 5. statsManager — 数据统计（即时持久化 + 启动恢复）
  // ═══════════════════════════════════════════════════════════

  const statsManager = (() => {
    const log = logManager.create('statsManager');
    const KEY = 'stats';
    const _defaults = {
      totalTopicsVisited: 0, totalTopicsCompleted: 0, totalUniqueTopics: 0,
      totalPagesViewed: 0, totalScrollPx: 0, totalReadTimeMs: 0,
      totalErrors: 0, totalSessions: 0,
      sessionTopicsVisited: 0, sessionTopicsCompleted: 0,
      sessionScrollPx: 0, sessionReadTimeMs: 0, sessionErrors: 0,
      sessionLikes: 0, totalLikes: 0,
      sessionSkipped: 0, totalSkipped: 0,  // 跳过的帖子数
      sessionStartTime: 0,
      todayDate: '', todayTopicsVisited: 0,
      lastTopicId: null, lastTopicTitle: '', lastVisitTime: 0, lastActivityTime: 0,
    };

    let _data = { ..._defaults };
    let _dirty = false;  // 滚动距离的脏标记

    function _save() { configManager.set(KEY, _data); _dirty = false; }

    function _checkToday() {
      const today = new Date().toISOString().slice(0, 10);
      if (_data.todayDate !== today) { _data.todayDate = today; _data.todayTopicsVisited = 0; }
    }

    function _load() {
      const saved = configManager.get(KEY);
      if (saved && typeof saved === 'object') _data = { ..._defaults, ...saved };
      _data.totalSessions++;
      // 跨页面恢复时保持 session 统计不归零
      const isResuming = configManager.get('running');
      if (!isResuming) {
        _data.sessionTopicsVisited = 0; _data.sessionTopicsCompleted = 0;
        _data.sessionScrollPx = 0; _data.sessionReadTimeMs = 0;
        _data.sessionErrors = 0; _data.sessionLikes = 0;
      }
      _data.sessionStartTime = _data.sessionStartTime || Date.now();
      _checkToday();
      _save();
    }

    // ─── 记录方法（即时保存） ───

    function recordTopicVisit(id, title) {
      _checkToday();
      _data.totalTopicsVisited++; _data.sessionTopicsVisited++; _data.todayTopicsVisited++;
      _data.totalPagesViewed++;
      _data.lastTopicId = id; _data.lastTopicTitle = title || '';
      _data.lastVisitTime = _data.lastActivityTime = Date.now();
      _data.totalUniqueTopics = stateManager.history.totalCount;
      _save();
    }

    function recordTopicComplete() {
      _data.totalTopicsCompleted++; _data.sessionTopicsCompleted++;
      _data.lastActivityTime = Date.now();
      _save();
    }

    function recordSkip() {
      _data.totalSkipped++; _data.sessionSkipped++;
      _save();
    }

    function recordScroll(px) {
      _data.totalScrollPx += px; _data.sessionScrollPx += px;
      _dirty = true;  // 延迟保存
    }

    function recordReadTime(ms) {
      _data.totalReadTimeMs += ms; _data.sessionReadTimeMs += ms;
      _data.lastActivityTime = Date.now();
      _save();
    }

    function recordLike() {
      _data.totalLikes++; _data.sessionLikes++;
      _data.lastActivityTime = Date.now();
      _save();
    }

    function recordError() {
      _data.totalErrors++; _data.sessionErrors++;
      _save();
    }

    function recordPageView() {
      _data.totalPagesViewed++;
      _save();
    }

    // ─── 查询方法 ───

    function get(key) { return _data[key]; }

    function getAvgReadTime() {
      const count = _data.totalTopicsCompleted || _data.totalTopicsVisited;
      return count > 0 ? Math.round(_data.totalReadTimeMs / count) : 0;
    }

    function getSessionRunTime() {
      return _data.sessionStartTime ? Date.now() - _data.sessionStartTime : 0;
    }

    function resetSession() {
      _data.sessionTopicsVisited = 0; _data.sessionTopicsCompleted = 0;
      _data.sessionScrollPx = 0; _data.sessionReadTimeMs = 0;
      _data.sessionErrors = 0; _data.sessionLikes = 0;
      _data.sessionStartTime = Date.now();
      _data.lastTopicId = null; _data.lastTopicTitle = '';
      _save();
    }

    function forceSave() { _save(); }

    // 启动加载
    _load();

    // 脏数据定期刷盘
    stateManager.regInterval(() => { if (_dirty) _save(); }, CONSTANTS.STATS_FLUSH_INTERVAL);

    return {
      recordTopicVisit, recordTopicComplete, recordScroll,
      recordReadTime, recordLike, recordSkip, recordError, recordPageView, resetSession,
      get, getAvgReadTime, getSessionRunTime, forceSave,
    };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 6. domCache — DOM 查询缓存
  // ═══════════════════════════════════════════════════════════

  const domCache = (() => {
    // WeakMap<root, Map<selector, element>>
    let _rootMap = new WeakMap();
    let _lastClear = 0;
    function get(root, selector) {
      const now = Date.now();
      if (now - _lastClear > 2000) { _rootMap = new WeakMap(); _lastClear = now; }
      let selMap = _rootMap.get(root);
      if (!selMap) { selMap = new Map(); _rootMap.set(root, selMap); }
      if (selMap.has(selector)) return selMap.get(selector);
      try { const el = root.querySelector(selector); selMap.set(selector, el||null); return el; }
      catch { return null; }
    }
    function invalidate() { _rootMap = new WeakMap(); _lastClear = 0; }
    return { get, invalidate };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 7. dragManager — 可拖拽（边界限制 + 位置持久化）
  // ═══════════════════════════════════════════════════════════

  const dragManager = (() => {
    let _el = null, _handle = null;
    let _dragging = false, _ox = 0, _oy = 0, _startX = 0, _startY = 0;
    let _onMoveCallback = null;
    let _wasDragged = false;  // 区分拖拽和点击

    function _getPos(e) {
      const t = e.touches ? e.touches[0] : e;
      return { x: t.clientX, y: t.clientY };
    }

    function _onDown(e) {
      if (!_el) return;
      const isCollapsed = _el.classList.contains('collapsed');

      if (isCollapsed) {
        // 折叠态：整个 pill 区域可拖拽（非按钮点击）
        if (e.target.closest('button')) return;
        if (!e.target.closest('.ld-ab-pill')) return;
      } else {
        // 展开态：只在头部区域允许拖拽，body 区域不拖拽（避免和页面滚动冲突）
        if (!e.target.closest('.ld-ab-head')) return;
      }
      _dragging = true;
      _wasDragged = false;
      const p = _getPos(e);
      _startX = p.x; _startY = p.y;
      // 用 getBoundingClientRect 计算精确偏移（不受 offsetParent 影响）
      const rect = _el.getBoundingClientRect();
      _ox = p.x - rect.left;
      _oy = p.y - rect.top;
      _el.style.transition = 'none';
      // 不在此处 preventDefault，让 click 事件正常触发（收起按钮等）
      // preventDefault 移到 _onMove 中，仅实际拖拽时才阻止
    }

    function _onMove(e) {
      if (!_dragging || !_el) return;
      const p = _getPos(e);
      if (Math.abs(p.x - _startX) + Math.abs(p.y - _startY) > CONSTANTS.DRAG_THRESHOLD) {
        _wasDragged = true;
        e.preventDefault();  // 仅实际拖拽时阻止默认（不影响点击）
      }
      const pos = _clampPos(p.x - _ox, p.y - _oy);
      // must use setProperty('important') to override CSS !important
      _el.style.setProperty('left', pos.x + 'px', 'important');
      _el.style.setProperty('top', pos.y + 'px', 'important');
      _el.style.setProperty('right', 'auto', 'important');
      if (e.touches) e.preventDefault();
    }

    function _onUp() {
      if (!_dragging) return;
      _dragging = false;
      if (_el) _el.style.transition = '';
      _onMoveCallback?.();
    }

    function _clampPos(x, y) {
      if (!_el) return { x, y };
      const w = _el.offsetWidth;
      const h = _el.offsetHeight;
      // 保证面板至少 40px 可见，允许大部分拖出屏幕
      const M = CONSTANTS.DRAG_MIN_VISIBLE;
      return {
        x: Math.max(-w + M, Math.min(x, window.innerWidth - M)),
        y: Math.max(-h + M, Math.min(y, window.innerHeight - M)),
      };
    }

    function init(el, handle, onMove) {
      _el = el; _handle = handle; _onMoveCallback = onMove;
      // mousedown/touchstart 绑定到整个面板（不只 handle），collapsed 态也能拖
      el.addEventListener('mousedown', _onDown);
      document.addEventListener('mousemove', _onMove);
      document.addEventListener('mouseup', _onUp);
      el.addEventListener('touchstart', _onDown, BrowserCompat.passiveOpt || { passive: false });
      document.addEventListener('touchmove', _onMove, BrowserCompat.passiveOpt || { passive: false });
      document.addEventListener('touchend', _onUp);
    }

    function restorePosition(pos) {
      if (!_el || !pos) return;
      const clamped = _clampPos(parseInt(pos.left) || 0, parseInt(pos.top) || 0);
      _el.style.setProperty('left', clamped.x + 'px', 'important');
      _el.style.setProperty('top', clamped.y + 'px', 'important');
      _el.style.setProperty('right', 'auto', 'important');
    }

    function getPosition() {
      if (!_el) return null;
      return { left: _el.style.left, top: _el.style.top };
    }

    function wasDragged() { return _wasDragged; }

    return { init, restorePosition, getPosition, wasDragged };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 8. Utils — 纯工具函数
  // ═══════════════════════════════════════════════════════════

  const Utils = Object.freeze({
    randInt: (min, max) => Math.floor(Math.random() * (max - min + 1)) + min,

    gaussian(mean, stddev) {
      const u = Math.max(Math.random(), 1e-10), v = Math.random();
      return mean + stddev * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },

    jitteredDelay(baseMs) {
      const jitter = baseMs * 0.3;
      return new Promise(r => setTimeout(r, Math.max(200, baseMs + (Math.random() * 2 - 1) * jitter)));
    },

    rangeDelay(min, max) { return Utils.jitteredDelay(Utils.randInt(min, max)); },

    /** 分片延迟：支持 abort 检测，Safari 兼容 */
    async abortableDelay(ms, checkAbort) {
      const chunk = 200; // 每 200ms 检查一次
      let elapsed = 0;
      while (elapsed < ms) {
        if (checkAbort?.()) return;
        const wait = Math.min(chunk, ms - elapsed);
        await new Promise(r => setTimeout(r, wait));
        elapsed += wait;
      }
    },

    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Utils.randInt(0, i);
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    },

    easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); },

    getTopicId(url) {
      if (!url) return null;
      const m = url.match(/\/t\/[^/]+\/(\d+)/);
      return m ? m[1] : null;
    },

    isLoggedIn() {
      // 多选择器兼容（Discourse 版本差异）
      const selectors = [
        '#current-user',
        '.current-user',
        '.header-dropdown-toggle.current-user',
        '#toggle-current-user', // 真实选择器（CDP 验证）
      ];
      return selectors.some(sel => document.querySelector(sel));
    },

    /** ms → 紧凑格式 (1m 23s) */
    fmtShort(ms) {
      if (!ms || ms <= 0) return '0s';
      const sec = Math.round(ms / 1000);
      if (sec < 60) return `${sec}s`;
      const min = Math.floor(sec / 60), s = sec % 60;
      if (min < 60) return `${min}m ${s}s`;
      return `${Math.floor(min / 60)}h ${min % 60}m`;
    },

    /** ms → 运行时长格式 (1h 23m 45s) */
    fmtElapsed(ms) {
      const sec = Math.floor(ms / 1000);
      const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
      return h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`;
    },

    /** 时间戳 → 相对时间 */
    fmtRelative(ts) {
      if (!ts) return '-';
      const diff = Date.now() - ts;
      if (diff < 60000) return '刚刚';
      if (diff < 3600000) return `${Math.floor(diff / 60000)}分钟前`;
      if (diff < 86400000) return `${Math.floor(diff / 3600000)}小时前`;
      return `${Math.floor(diff / 86400000)}天前`;
    },

    /** 安全的 scrollIntoView（Safari 兼容） */
    safeScrollIntoView(el, options) {
      try {
        el.scrollIntoView(options || { behavior: 'auto', block: 'center' });
      } catch {
        // Safari 旧版本可能不支持 smooth
        try { el.scrollIntoView(); } catch {}
      }
    },
  });

  // ═══════════════════════════════════════════════════════════
  //  § 9. PageRouter — 统一页面识别器
  // ═══════════════════════════════════════════════════════════
  // ═══════════════════════════════════════════════════════════
  //  § 9. PageRouter — 三层页面识别器（URL + DOM + readyState）
  // ═══════════════════════════════════════════════════════════

  const PageRouter = (() => {
    const TYPE = Object.freeze({
      HOME: 'home', LATEST: 'latest', NEW: 'new', HOT: 'hot', UNREAD: 'unread',
      TOPIC: 'topic', USER: 'user', CATEGORY: 'category', UNKNOWN: 'unknown',
    });

    const GROUP = Object.freeze({
      BROWSABLE: 'browsable', TOPIC: 'topic', SKIP: 'skip',
    });

    const _typeGroupMap = {
      [TYPE.HOME]: GROUP.BROWSABLE, [TYPE.LATEST]: GROUP.BROWSABLE,
      [TYPE.NEW]: GROUP.BROWSABLE, [TYPE.HOT]: GROUP.BROWSABLE,
      [TYPE.UNREAD]: GROUP.BROWSABLE, [TYPE.CATEGORY]: GROUP.BROWSABLE,
      [TYPE.TOPIC]: GROUP.TOPIC, [TYPE.USER]: GROUP.SKIP,
      [TYPE.UNKNOWN]: GROUP.SKIP,
    };

    const _display = {
      [TYPE.HOME]: { icon: '🏠', label: '首页' }, [TYPE.LATEST]: { icon: '📋', label: '最新' },
      [TYPE.NEW]: { icon: '🆕', label: '新帖' }, [TYPE.HOT]: { icon: '🔥', label: '热门' },
      [TYPE.UNREAD]: { icon: '📩', label: '未读' }, [TYPE.USER]: { icon: '👤', label: '用户' },
      [TYPE.CATEGORY]: { icon: '📂', label: '分类' }, [TYPE.TOPIC]: { icon: '📄', label: '帖子' },
      [TYPE.UNKNOWN]: { icon: '❓', label: '未知' },
    };

    // 第一层：URL 路径匹配
    const _urlPatterns = [
      { pattern: /^\/t\/([^/]+)\/(\d+)/, type: TYPE.TOPIC, extract: (m) => ({ topicId: m[2], topicSlug: m[1] }) },
      { pattern: /^\/unseen/, type: TYPE.UNREAD },
      { pattern: /^\/hot/, type: TYPE.HOT },
      { pattern: /^\/latest/, type: TYPE.LATEST },
      { pattern: /^\/new/, type: TYPE.NEW },
      { pattern: /^\/u\//, type: TYPE.USER },
      { pattern: /^\/my\//, type: TYPE.USER },
      { pattern: /^\/c\//, type: TYPE.CATEGORY },
      { pattern: /^\/tag\//, type: TYPE.CATEGORY },
      { pattern: /^\/top/, type: TYPE.LATEST },
      { pattern: /^\/?$/, type: TYPE.HOME },
    ];

    // 第二层：DOM 特征匹配
    const _domFeatures = {
      [TYPE.TOPIC]: ['.topic-post', '.topic-body', '.post-stream', 'article[id^="post_"]'],
      [TYPE.LATEST]: ['.topic-list', '.topic-list-item', '#list-area', '.latest-topic-list'],
      [TYPE.HOME]: ['.topic-list', '.topic-list-item', '#list-area'],
      [TYPE.NEW]: ['.topic-list', '.topic-list-item', '#list-area'],
      [TYPE.HOT]: ['.topic-list', '.topic-list-item', '#list-area'],
      [TYPE.UNREAD]: ['.topic-list', '.topic-list-item', '#list-area'],
      [TYPE.CATEGORY]: ['.topic-list', '.topic-list-item', '#list-area'],
    };

    let _cache = null, _cacheUrl = '', _cacheTime = 0;
    const CACHE_TTL = 400;

    /**
     * 三层页面识别
     * @returns {{ type, group, url, path, title, id, topicSlug, confidence, readyState }}
     */
    function getCurrentPage() {
      const url = location.href;
      if (_cache && _cacheUrl === url && (Date.now()-_cacheTime)<CACHE_TTL) return _cache;

      const path = location.pathname;
      const readyState = document.readyState;

      // ── 第一层：URL 路径匹配 ──
      let type = TYPE.UNKNOWN, extra = {}, urlConfidence = 0;
      for (const route of _urlPatterns) {
        const match = path.match(route.pattern);
        if (match) {
          type = route.type;
          if (route.extract) extra = route.extract(match);
          urlConfidence = 80;
          break;
        }
      }

      // ── 第二层：DOM 特征验证（提升置信度） ──
      let domConfidence = 0;
      const domSelectors = _domFeatures[type];
      if (domSelectors) {
        const domMatch = domSelectors.some(sel => document.querySelector(sel));
        if (domMatch) {
          domConfidence = 20;
        } else if (type !== TYPE.UNKNOWN) {
          // URL 匹配但 DOM 不匹配，降低置信度
          domConfidence = -20;
        }
      }

      // ── 第三层：页面状态检查 ──
      const readyConfidence = readyState === 'complete' ? 0 : -10;

      const confidence = Math.max(0, Math.min(100, urlConfidence + domConfidence + readyConfidence));
      const group = _typeGroupMap[type] || GROUP.SKIP;
      const disp = _display[type] || _display[TYPE.UNKNOWN];

      _cache = Object.freeze({
        type, group, url, path, title: document.title,
        id: extra.topicId || null, topicSlug: extra.topicSlug || null,
        ...extra, display: disp, confidence, readyState,
      });
      _cacheUrl = url;
      _cacheTime = Date.now();
      return _cache;
    }

    function clearCache() { _cache = null; _cacheUrl = ''; }
    function isTopic() { return getCurrentPage().type === TYPE.TOPIC; }
    function isBrowsable() { return getCurrentPage().group === GROUP.BROWSABLE; }
    function getDisplayText() {
      const page = getCurrentPage();
      const d = page.display;
      if (page.id) return `${d.icon} ${d.label} #${page.id}`;
      return `${d.icon} ${d.label}`;
    }

    /**
     * 等待页面 DOM 稳定（关键元素出现）
     * @param {string[]} selectors - 需要等待的选择器
     * @param {number} timeoutMs - 超时毫秒
     * @returns {Promise<boolean>} 是否成功
     */
    async function waitForPage(selectors, timeoutMs = 8000, abortCheck = null) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (abortCheck && abortCheck()) return false;
        if (selectors.some(sel => document.querySelector(sel))) return true;
        await new Promise(r => setTimeout(r, 300));
      }
      return false;
    }

    return { TYPE, GROUP, getCurrentPage, clearCache, isTopic, isBrowsable, getDisplayText, waitForPage };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 10. navigateManager — 帖子导航引擎
  // ═══════════════════════════════════════════════════════════

  const navigateManager = (() => {
    const log = logManager.create('navigateManager');
    const SEL = {
      // #list-area .title 是 Discourse 核心选择器（和 Python 脚本一致）
      // 兼容旧版 topic-list-item 布局 + Safari 特殊处理
      topicRow: '#list-area .topic-list-item, #list-area tr[data-topic-id], .topic-list-item',
      titleLink: '#list-area a.title[href*="/t/"], .link-top-line a[href*="/t/"], a.title[href*="/t/"]',
    };
    const MAX_RETRY = 3;
    let _listSnapshot = [], _seqIndex = 0, _retryCount = 0;
    let _lastSelectedId = null;
    const _pendingSet = new Set();
    const _failedSet = new Set();
    let _sessionQueue = [];

    function _buildTopicRecord(link, metaSource, el) {
      const href = link.getAttribute('href') || '';
      const id = Utils.getTopicId(href);
      if (!id) return null;
      return { id, title: link.textContent?.trim() || '', href, link, el, meta: _extractMeta(metaSource) };
    }

    function collectLinks() {
      // 多级选择器：#list-area → topic-list → body
      const listArea = document.querySelector('#list-area')
        || document.querySelector('.topic-list')
        || document.querySelector('#main-content');
      if (!listArea) return [];
      const rows = listArea.querySelectorAll('.topic-list-item, tr[data-topic-id], .topic-list-item-wrapper');
      if (rows.length === 0) {
        // fallback: 直接找帖子链接
        const links = listArea.querySelectorAll('a.title[href*="/t/"], .link-top-line a[href*="/t/"], a[data-topic-id]');
        return Array.from(links)
          .map(link => _buildTopicRecord(link, link.parentElement, link.closest('.topic-list-item') || link.parentElement))
          .filter(Boolean);
      }
      return Array.from(rows).map(row => {
        const link = row.querySelector('a.title[href*="/t/"], .link-top-line a[href*="/t/"]');
        if (!link) return null;
        return _buildTopicRecord(link, row, row);
      }).filter(Boolean);
    }

    function _extractMeta(row) {
      const hasAny = (selectors) => selectors.some(sel => row.querySelector(sel));
      const getNum = (sel) => {
        const el = row.querySelector(sel);
        return el ? parseInt(el.textContent.replace(/[^\d]/g, '')) || 0 : 0;
      };
      // 优先从 title 属性获取精确数字（Discourse 在 title 里放完整数字）
      const getNumFromTitle = (sel) => {
        const el = row.querySelector(sel);
        if (!el) return 0;
        const title = el.getAttribute('title') || '';
        const match = title.replace(/[^\d]/g, '');
        return match ? parseInt(match) : parseInt(el.textContent.replace(/[^\d]/g, '')) || 0;
      };
      const timeEl = row.querySelector('a.title[href*="/t/"] + span, .link-top-line + span, td.num .relative-date');
      let lastActive = 0;
      if (timeEl) {
        // Safari 兼容：data-time 属性优先，datetime 属性次之
        lastActive = parseInt(timeEl.getAttribute('data-time')) || 0;
        if (!lastActive) {
          const dt = timeEl.getAttribute('datetime') || timeEl.title;
          if (dt) {
            try { lastActive = new Date(dt).getTime() || 0; } catch {}
          }
        }
      }
      return {
        replies: getNum('.posts .number, .topic-list-posts .number, td.num.posts .number'),
        views: getNumFromTitle('.views .number, .topic-list-views .number, td.num.views .number'),
        lastActive,
        isUnread: row.classList.contains('unread') || row.classList.contains('has-unread') ||
          hasAny(['.badge-notification.unread-posts', '.topic-status--unread', '.unread-posts', 'a.title.unread']),
        isNew: row.classList.contains('new-link') || row.classList.contains('new-topic') ||
          hasAny(['.badge-notification.new-posts', '.topic-status--new', 'a.title.new-link']),
        isPinned: row.classList.contains('pinned'),
        isHot: row.classList.contains('hot'),
      };
    }

    function getNext() {
      const links = collectLinks();
      if (links.length === 0) return null;

      let available = links.filter(l =>
        !stateManager.history.has(l.id) && !_pendingSet.has(l.id) && !_failedSet.has(l.id)
      );

      const filter = configManager.get('postFilter');
      const curPath = location.pathname.replace(/\/more$/, '');
      const onFilteredList = {
        unread: curPath.startsWith('/unseen'),
        new: curPath.startsWith('/new'),
        hot: curPath.startsWith('/hot'),
      };
      if (filter === 'unread' && !onFilteredList.unread) {
        available = available.filter(l => l.meta?.isUnread);
      } else if (filter === 'new' && !onFilteredList.new) {
        available = available.filter(l => l.meta?.isNew);
      } else if (filter === 'hot') {
        const hotF = available.filter(l => l.meta?.isHot);
        available = hotF.length > 0 ? hotF : available.filter(l => (l.meta?.views||0) > 100 || (l.meta?.replies||0) > 20);
      }

      if (available.length === 0) return null;

      for (const l of available) {
        if (!_sessionQueue.some(q => q.id === l.id)) _sessionQueue.push(l);
      }

      const mode = configManager.get('browseMode');
      return mode === 'sequential' ? _seqFromQueue() : _rndFromQueue();
    }

    function _seqFromQueue() {
      if (!_sessionQueue.length) return null;
      const pick = _sessionQueue.shift();
      _pendingSet.add(pick.id);
      log.debug('Q_SEQ', `顺序取 [${pick.id}] 剩余 ${_sessionQueue.length}`);
      return pick;
    }

    function _rndFromQueue() {
      if (!_sessionQueue.length) return null;
      const idx = Math.floor(Math.random() * _sessionQueue.length);
      const pick = _sessionQueue.splice(idx, 1)[0];
      _pendingSet.add(pick.id);
      log.debug('Q_RND', `随机取 [${pick.id}] 剩余 ${_sessionQueue.length}`);
      return pick;
    }

    function markSuccess(id) { _pendingSet.delete(id); stateManager.history.add(id); }
    function markFailed(id) { _pendingSet.delete(id); _failedSet.add(id); }
    function clearPending(id) { if (id) _pendingSet.delete(id); }
    function resetFailed() { _failedSet.clear(); }
    function resetQueue() { _sessionQueue = []; }

    // _sequential/_random → _seqFromQueue/_rndFromQueue (see getNext)

    function getNextFromTopic() {
      // Linux.do 没有 prev/next topic 链接，这些选择器兼容其他 Discourse 实例
      const selectors = [
        { sel: '.topic-navigation .next-topic a, a.next-topic, a[rel="next"], .post-navigation a[rel="next"]', dir: 'next' },
        { sel: '.topic-navigation .prev-topic a, a.prev-topic, a[rel="prev"], .post-navigation a[rel="prev"]', dir: 'prev' },
      ];
      for (const { sel, dir } of selectors) {
        const link = document.querySelector(sel);
        if (!link) continue;
        const href = link.getAttribute('href');
        if (!href) continue;
        const id = Utils.getTopicId(href);
        if (!id) continue;
        return { id, href, title: link.textContent?.trim() || '', direction: dir };
      }
      return null;
    }

    function detectErrorPage() {
      const bodyText = document.body?.innerText || '';
      const bodyHTML = document.body?.innerHTML || '';

      // Cloudflare 挑战页面：不视为错误，等待自动完成
      if (document.querySelector('#challenge-form, .cf-browser-verification') ||
          /Just a moment|Checking your browser|Verify you are human|Checking if the site connection is secure/.test(bodyText)) {
        return { isError: false, type: 'cloudflare_wait' };
      }

      // 多选择器兼容（Discourse 版本差异 + Safari）
      const errorSelectors = [
        '.page-404', '.error-page-404', '.topic-error',
        '.page-not-found', '#main .page-404',
      ];
      const deletedSelectors = [
        '.topic-status-info.deleted', '.deleted-topic',
        '.topic-deleted', '#main .deleted',
      ];
      const permissionSelectors = [
        '.alert-error', '.permission-denied',
        '.not-authorized', '#main .alert-error',
      ];

      for (const sel of errorSelectors) {
        if (document.querySelector(sel)) {
          if (/页面不存在|Page Not Found|找不到|404|topic not found|已删除|不存在|该话题已被删除/.test(bodyText))
            return { isError: true, type: 'not_found' };
        }
      }

      for (const sel of deletedSelectors) {
        if (document.querySelector(sel))
          return { isError: true, type: 'deleted' };
      }

      for (const sel of permissionSelectors) {
        if (document.querySelector(sel)) {
          if (/权限|permission|not authorized|无法访问/.test(bodyText))
            return { isError: true, type: 'permission' };
        }
      }

      if (!document.querySelector('.topic-body, #main .post, .topic-post, .post-stream') && document.querySelector('.d-modal, .error'))
        return { isError: true, type: 'load_error' };

      return { isError: false, type: '' };
    }

    function refreshSnapshot() { _listSnapshot = collectLinks().map(l => l.id); _seqIndex = 0; _sessionQueue = []; _failedSet.clear(); }

    function recordFailure() {
      _retryCount++;
      if (_retryCount >= MAX_RETRY) { _retryCount = 0; return 'skip'; }
      return 'retry';
    }

    function resetRetry() { _retryCount = 0; }

    function getQueueStats() { return { queue: _sessionQueue.length, pending: _pendingSet.size, failed: _failedSet.size }; }
    return { collectLinks, getNext, getNextFromTopic, detectErrorPage, refreshSnapshot, recordFailure, resetRetry, markSuccess, markFailed, clearPending, resetFailed, resetQueue, getQueueStats };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 11. uiManager — 面板渲染（纯 UI，无业务逻辑）
  // ═══════════════════════════════════════════════════════════

  const PANEL_ID = 'ld-ab-panel';
  const STYLE_ID = 'ld-ab-style';
    const log = logManager.create('uiManager');
  const uiManager = (() => {
    let _el = null;
    let _refreshIntervalStarted = false;

    // ─── CSS ───

    const CSS = `
      /* ═══ LinuxDo Auto Browse v1.0.1 ═══ */
      @keyframes ldab-pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:.42;transform:scale(.82)} }
      @keyframes ldab-fade-in { from{opacity:0;transform:translateY(-6px) scale(.99)} to{opacity:1;transform:none} }

      #${PANEL_ID} {
        position: fixed !important; top: 80px !important; right: 20px !important;
        z-index: 2147483647 !important; width: 368px;
        border-radius: 10px; overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Helvetica Neue", system-ui, sans-serif;
        font-size: 13px; color: rgba(248, 250, 252, 0.92); line-height: 1.45;
        background: rgba(19, 20, 24, 0.88);
        backdrop-filter: blur(22px) saturate(180%);
        -webkit-backdrop-filter: blur(22px) saturate(180%);
        border: 1px solid rgba(255, 255, 255, 0.10);
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.42);
        transition: width .25s ease, border-radius .25s ease, box-shadow .25s ease;
        user-select: none; -webkit-user-select: none;
        pointer-events: auto !important; visibility: visible !important;
        opacity: 1 !important; display: block !important; transform: none !important;
        animation: ldab-fade-in .24s cubic-bezier(.4,0,.2,1);
      }
      #${PANEL_ID}, #${PANEL_ID} * { box-sizing: border-box; letter-spacing: 0; }
      #${PANEL_ID}.collapsed {
        width: auto !important; border-radius: 999px;
        background: rgba(19, 20, 24, 0.94);
        box-shadow: 0 10px 32px rgba(0, 0, 0, 0.38);
      }

      #${PANEL_ID} .ld-ab-pill { display: none; }
      #${PANEL_ID}.collapsed .ld-ab-pill {
        display: grid; grid-template-columns: auto 1fr auto auto; align-items: center;
        min-width: 228px; height: 40px; gap: 8px; padding: 0 14px;
        cursor: grab; white-space: nowrap; color: #F8FAFC; font-size: 12px; font-weight: 650;
      }
      #${PANEL_ID}.collapsed .ld-ab-pill:active { cursor: grabbing; }
      #${PANEL_ID}.collapsed .ld-ab-pill-meta { color: rgba(226,232,240,.58); font-size: 11px; font-weight: 500; }
      #${PANEL_ID}.collapsed .ld-ab-expanded { display: none; }

      #${PANEL_ID} .ld-ab-expanded { display: block; }
      .ld-ab-head {
        position: relative; display: block;
        padding: 13px 88px 13px 14px; cursor: move;
        background: rgba(255, 255, 255, 0.045);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      }
      .ld-ab-brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
      .ld-ab-brand-mark {
        width: 30px; height: 30px; border-radius: 8px;
        display: flex; align-items: center; justify-content: center;
        color: #FFFFFF; font-size: 13px; font-weight: 800;
        background: linear-gradient(135deg, #2563EB, #14B8A6);
        box-shadow: inset 0 1px 0 rgba(255,255,255,.22), 0 8px 18px rgba(20,184,166,.16);
        flex-shrink: 0;
      }
      .ld-ab-head-info { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .ld-ab-head-title { font-weight: 750; font-size: 14px; color: rgba(255,255,255,0.96); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ld-ab-head-sub { font-size: 10px; color: rgba(226,232,240,0.48); font-weight: 500; line-height: 1.25; white-space: nowrap; overflow: visible; }
      .ld-ab-head-right { position: absolute; top: 8px; right: 10px; display: flex; align-items: center; gap: 6px; }
      .ld-ab-head-badge {
        height: 22px; display: inline-flex; align-items: center;
        font-size: 10px; padding: 0 7px; border-radius: 6px;
        background: rgba(20, 184, 166, 0.12); color: #5EEAD4;
        border: 1px solid rgba(94, 234, 212, 0.16); font-weight: 700;
      }
      .ld-ab-collapse-btn {
        height: 26px; min-width: 42px; padding: 0 9px; border-radius: 7px;
        background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.10);
        color: rgba(248,250,252,.78); font-size: 11px; font-weight: 650; cursor: pointer;
        transition: background .15s ease, color .15s ease, transform .15s ease;
      }
      .ld-ab-collapse-btn:hover { background: rgba(255,255,255,.12); color: #FFFFFF; }

      .ld-ab-body {
        padding: 12px; max-height: 76vh; overflow-y: auto;
        display: flex; flex-direction: column; gap: 10px;
      }
      .ld-ab-body::-webkit-scrollbar { width: 5px; }
      .ld-ab-body::-webkit-scrollbar-track { background: transparent; }
      .ld-ab-body::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 999px; }
      .ld-ab-body::-webkit-scrollbar-thumb:hover { background: rgba(148, 163, 184, 0.42); }

      .ld-ab-overview { display: grid; grid-template-columns: 1.26fr .74fr; gap: 8px; }
      .ld-ab-hero, .ld-ab-card, .ld-ab-stats, .ld-ab-toolbar {
        background: rgba(255, 255, 255, 0.055);
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 8px;
      }
      .ld-ab-hero { padding: 11px 12px; min-width: 0; }
      .ld-ab-kicker { display: flex; align-items: center; gap: 7px; color: rgba(226,232,240,.55); font-size: 11px; font-weight: 650; }
      .ld-ab-status-line { margin-top: 6px; display: block; min-width: 0; }
      .ld-ab-status-text { display: block; color: #FFFFFF; font-size: 20px; line-height: 1.1; font-weight: 800; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ld-ab-alert {
        display: none; margin-top: 8px; padding: 7px 8px; border-radius: 7px;
        background: rgba(251, 191, 36, 0.12); border: 1px solid rgba(251, 191, 36, 0.22);
        color: #FDE68A; font-size: 11px; line-height: 1.35; font-weight: 650;
      }
      .ld-ab-alert.show { display: block; }
      .ld-ab-hero-meta {
        margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,.07);
        display: flex; align-items: baseline; justify-content: space-between; gap: 10px; min-width: 0;
      }
      .ld-ab-hero-meta span { color: rgba(226,232,240,.42); font-size: 10px; font-weight: 650; }
      .ld-ab-hero-meta strong { color: rgba(248,250,252,.92); font-size: 13px; font-weight: 800; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .ld-ab-topic-line { margin-top: 8px; display: block; min-width: 0; }
      .ld-ab-topic-label { display: block; margin-bottom: 3px; color: rgba(226,232,240,.42); font-size: 11px; }
      .ld-ab-topic-name {
        display: block; color: rgba(248,250,252,.86); font-size: 12px; line-height: 1.38; font-weight: 650;
        white-space: normal; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; word-break: break-word; min-width: 0;
      }
      .ld-ab-side-status { display: grid; gap: 8px; }
      .ld-ab-mini-stat {
        min-height: 48px; padding: 8px 10px; border-radius: 8px;
        background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.07);
      }
      .ld-ab-mini-stat span { display: block; color: rgba(226,232,240,.48); font-size: 10px; font-weight: 650; }
      .ld-ab-mini-stat strong { display: block; margin-top: 2px; color: rgba(248,250,252,.92); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

      .ld-ab-actions { display: grid; grid-template-columns: 1fr 92px; gap: 8px; }
      .ld-ab-btn {
        min-height: 38px; border: none; border-radius: 8px; cursor: pointer;
        font-size: 13px; font-weight: 750; display: flex; align-items: center; justify-content: center;
        transition: transform .15s ease, background .15s ease, border-color .15s ease, color .15s ease;
        padding: 0 12px;
      }
      .ld-ab-btn:hover { transform: translateY(-1px); }
      .ld-ab-btn:active { transform: translateY(1px) scale(0.98); }
      .ld-ab-btn:disabled { opacity: 0.5; cursor: not-allowed; transform: none; }
      .ld-ab-btn-primary {
        color: #EFF6FF; background: linear-gradient(135deg, rgba(37,99,235,.92), rgba(20,184,166,.84));
        border: 1px solid rgba(147,197,253,.26); box-shadow: 0 10px 22px rgba(37,99,235,.18);
      }
      .ld-ab-btn-primary:hover { background: linear-gradient(135deg, rgba(59,130,246,.95), rgba(45,212,191,.86)); }
      .ld-ab-btn-danger {
        background: rgba(244, 63, 94, 0.13); color: #FDA4AF;
        border: 1px solid rgba(251, 113, 133, 0.22);
      }
      .ld-ab-btn-danger:hover { background: rgba(244, 63, 94, 0.21); color: #FFE4E6; }

      .ld-ab-metric-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; }
      .ld-ab-metric {
        min-height: 54px; padding: 8px 6px; text-align: center; border-radius: 8px;
        background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.07);
      }
      .ld-ab-metric span { display: block; color: rgba(226,232,240,.45); font-size: 10px; font-weight: 650; }
      .ld-ab-metric strong { display: block; margin-top: 3px; color: rgba(248,250,252,.94); font-size: 16px; line-height: 1.2; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

      .ld-ab-tabs {
        display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px;
        background: rgba(255, 255, 255, 0.055); border: 1px solid rgba(255,255,255,.075);
        border-radius: 8px; padding: 3px;
      }
      .ld-ab-tab {
        height: 30px; border: none; border-radius: 6px; background: transparent;
        color: rgba(226,232,240,0.52); font-size: 12px; font-weight: 700; cursor: pointer;
        transition: background .15s ease, color .15s ease;
      }
      .ld-ab-tab:hover { color: rgba(248,250,252,0.90); }
      .ld-ab-tab.active { background: rgba(255,255,255,0.12); color: #FFFFFF; box-shadow: inset 0 1px 0 rgba(255,255,255,.08); }
      .ld-ab-tab-panel { display: none; }
      .ld-ab-tab-panel.active { display: flex; flex-direction: column; gap: 10px; animation: ldab-fade-in .18s ease-out; }

      .ld-ab-card { padding: 11px; }
      .ld-ab-card-title {
        margin-bottom: 9px; color: rgba(226,232,240,.58); font-size: 11px; font-weight: 750;
        text-transform: uppercase; display: flex; align-items: center; justify-content: space-between;
      }
      .ld-ab-card-title::before { content: ''; width: 4px; height: 14px; border-radius: 999px; background: #14B8A6; margin-right: 7px; flex-shrink: 0; }
      .ld-ab-card-title > span { margin-right: auto; }
      .ld-ab-section-grid { display: grid; grid-template-columns: 1fr; gap: 10px; }
      .ld-ab-row { margin-bottom: 11px; }
      .ld-ab-row:last-child { margin-bottom: 0; }
      .ld-ab-label { display: block; margin-bottom: 6px; color: rgba(226,232,240,.55); font-size: 11px; font-weight: 700; }
      .ld-ab-help { color: rgba(226,232,240,.42); font-size: 10px; margin-top: 5px; line-height: 1.35; }

      .ld-ab-stats { padding: 10px 11px; }
      .ld-ab-stat-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-height: 24px; font-size: 12px; }
      .ld-ab-stat-row span:first-child { color: rgba(226,232,240,.48); }
      .ld-ab-stat-val {
        font-weight: 700; color: rgba(248,250,252,0.92); max-width: 62%; text-align: right;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums;
      }

      .ld-ab-toggle-row {
        min-height: 34px; display: flex; align-items: center; justify-content: space-between; gap: 12px;
        padding: 7px 0; border-bottom: 1px solid rgba(255,255,255,.06);
      }
      .ld-ab-toggle-row:last-child { border-bottom: none; }
      .ld-ab-toggle-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .ld-ab-toggle-copy strong { color: rgba(248,250,252,.88); font-size: 12px; }
      .ld-ab-toggle-copy span { color: rgba(226,232,240,.42); font-size: 10px; line-height: 1.3; }
      .ld-ab-toggle-track {
        width: 42px; height: 24px; border-radius: 999px; cursor: pointer;
        background: rgba(148, 163, 184, 0.24); position: relative; transition: background .2s ease; flex-shrink: 0;
        border: 1px solid rgba(255,255,255,.08);
      }
      .ld-ab-toggle-track.on { background: rgba(20, 184, 166, .82); }
      .ld-ab-toggle-thumb {
        width: 20px; height: 20px; border-radius: 50%; background: #FFFFFF; position: absolute; top: 1px; left: 1px;
        transition: transform .22s cubic-bezier(.4,0,.2,1); box-shadow: 0 2px 6px rgba(0,0,0,.22);
      }
      .ld-ab-toggle-track.on .ld-ab-toggle-thumb { transform: translateX(18px); }

      .ld-ab-opts { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 6px; }
      .ld-ab-opt {
        min-height: 32px; padding: 6px 5px; border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 7px; background: rgba(255, 255, 255, 0.045); color: rgba(226,232,240,0.62);
        font-size: 11px; cursor: pointer; transition: background .15s ease, border-color .15s ease, color .15s ease, transform .15s ease;
        text-align: center; display: flex; align-items: center; justify-content: center; min-width: 0;
      }
      .ld-ab-opt:hover { background: rgba(255, 255, 255, 0.09); color: rgba(248,250,252,0.90); }
      .ld-ab-opt:active { transform: scale(0.97); }
      .ld-ab-opt.active { background: rgba(20, 184, 166, 0.15); border-color: rgba(45, 212, 191, 0.34); color: #99F6E4; font-weight: 800; }
      .ld-ab-opt-text { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

      .ld-ab-input-row { display: flex; gap: 7px; align-items: center; min-width: 0; }
      .ld-ab-input {
        flex: 1; min-width: 0; min-height: 34px; padding: 7px 9px; border: 1px solid rgba(148, 163, 184, 0.20);
        border-radius: 7px; font-size: 12px; background: rgba(255, 255, 255, 0.055); color: rgba(248,250,252,0.92);
        outline: none; transition: border-color .15s ease, box-shadow .15s ease, background .15s ease;
      }
      textarea.ld-ab-input { min-height: 74px; resize: vertical; line-height: 1.4; user-select: text; -webkit-user-select: text; }
      .ld-ab-input:focus { border-color: rgba(45, 212, 191, 0.48); box-shadow: 0 0 0 3px rgba(20, 184, 166, 0.11); background: rgba(255,255,255,.075); }
      .ld-ab-input::placeholder { color: rgba(226,232,240,0.32); }
      .ld-ab-input-unit { font-size: 11px; color: rgba(226,232,240,0.52); white-space: nowrap; }

      .ld-ab-dot {
        display: inline-block; width: 9px; height: 9px; border-radius: 50%; vertical-align: middle; flex-shrink: 0;
      }
      .ld-ab-dot.running { background: #22C55E; box-shadow: 0 0 0 3px rgba(34,197,94,.10), 0 0 12px rgba(34,197,94,.72); animation: ldab-pulse 1.8s ease-in-out infinite; }
      .ld-ab-dot.paused  { background: #FBBF24; box-shadow: 0 0 0 3px rgba(251,191,36,.10), 0 0 12px rgba(251,191,36,.62); animation: ldab-pulse 2.5s ease-in-out infinite; }
      .ld-ab-dot.stopped { background: #F43F5E; box-shadow: 0 0 0 3px rgba(244,63,94,.10), 0 0 9px rgba(244,63,94,.48); }

      .ld-ab-toolbar {
        padding: 7px;
      }
      .ld-ab-util-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
      .ld-ab-util-btn {
        min-height: 30px; padding: 0 6px; border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 7px; background: rgba(255, 255, 255, 0.045); color: rgba(226,232,240,0.66);
        font-size: 11px; cursor: pointer; transition: background .15s ease, color .15s ease, transform .15s ease;
        text-align: center; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .ld-ab-util-btn:hover { background: rgba(255, 255, 255, 0.09); color: rgba(248,250,252,0.90); }
      .ld-ab-util-btn:active { transform: scale(0.97); }

      .ld-ab-footer { display: grid; grid-template-columns: 1fr 92px; gap: 8px; }

      input[type="range"].ld-ab-slider {
        -webkit-appearance: none; appearance: none; width: 100%; height: 5px; border-radius: 999px;
        background: linear-gradient(90deg, rgba(20,184,166,.65), rgba(37,99,235,.55)); outline: none;
      }
      input[type="range"].ld-ab-slider::-webkit-slider-thumb {
        -webkit-appearance: none; appearance: none; width: 18px; height: 18px; border-radius: 50%;
        background: #F8FAFC; cursor: pointer; border: 2px solid #14B8A6;
        box-shadow: 0 4px 12px rgba(20,184,166,.30); transition: transform .15s ease;
      }
      input[type="range"].ld-ab-slider::-webkit-slider-thumb:hover { transform: scale(1.12); }
      input[type="range"].ld-ab-slider::-moz-range-thumb {
        width: 18px; height: 18px; border-radius: 50%; background: #F8FAFC; cursor: pointer;
        border: 2px solid #14B8A6; box-shadow: 0 4px 12px rgba(20,184,166,.30);
      }

      @media (max-width: 420px) {
        #${PANEL_ID} { width: min(348px, calc(100vw - 24px)); right: 12px !important; }
        .ld-ab-overview { grid-template-columns: 1fr; }
        .ld-ab-metric-grid { grid-template-columns: repeat(3, 1fr); }
        .ld-ab-section-grid { grid-template-columns: 1fr; }
      }
    `;

    function _injectCSS() {
      if (document.getElementById(STYLE_ID)) return;
      const s = document.createElement('style');
      s.id = STYLE_ID;
      s.textContent = CSS;
      (document.head || document.documentElement).appendChild(s);
    }

    // ─── HTML 构建 ───

    function _escapeTextarea(value) {
      return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function _buildHTML() {
      const c = configManager;
      const speed = c.get('speed'), intensity = c.get('intensity'), browseMode = c.get('browseMode');
      const autoNext = c.get('autoNext'), postFilter = c.get('postFilter');
      const durationMin = c.get('durationMin'), activeTab = c.get('activeTab');
      const pinnedUrls = c.get('pinnedUrls') || '';
      const { enabled, paused, rateLimited } = stateManager.state;
      const statusClass = rateLimited ? 'paused' : enabled && !paused ? 'running' : paused ? 'paused' : 'stopped';
      const statusText = rateLimited ? '429 暂停' : enabled && !paused ? '运行中' : paused ? '已暂停' : '已停止';

      return `
        <!-- 折叠态药丸 -->
        <div class="ld-ab-pill">
          <span class="ld-ab-dot ${statusClass}" id="ld-ab-mini-dot"></span>
          <span class="ld-ab-pill-text">LDo Browse · <span id="ld-ab-mini-label">${statusText}</span></span>
          <span class="ld-ab-pill-meta" id="ld-ab-mini-count">已浏览 0 篇</span>
          <span class="ld-ab-pill-meta" id="ld-ab-mini-time">-</span>
        </div>

        <!-- 展开态 -->
        <div class="ld-ab-expanded">
          <!-- 头部 -->
          <div class="ld-ab-head">
            <div class="ld-ab-brand">
              <div class="ld-ab-brand-mark">LD</div>
              <div class="ld-ab-head-info">
                <span class="ld-ab-head-title">LinuxDo Auto Browse</span>
                <span class="ld-ab-head-sub">自动浏览行为模拟器 · © 2026 Curtinp118</span>
              </div>
            </div>
            <div class="ld-ab-head-right">
              <span class="ld-ab-head-badge" id="ld-ab-ver">v${CONSTANTS.VERSION}</span>
              <button class="ld-ab-collapse-btn" data-action="collapse">收起</button>
            </div>
          </div>

          <div class="ld-ab-body">
            <!-- 顶部概览 -->
            <div class="ld-ab-overview">
              <div class="ld-ab-hero">
                <div class="ld-ab-kicker"><span class="ld-ab-dot ${statusClass}" id="ld-ab-dot"></span><span id="ld-ab-status">${statusText}</span></div>
                <div class="ld-ab-status-line">
                  <span class="ld-ab-status-text" id="ld-ab-page">-</span>
                </div>
                <div class="ld-ab-alert" id="ld-ab-alert"></div>
                <div class="ld-ab-hero-meta">
                  <span>页面阅读</span>
                  <strong id="ld-ab-page-time">0s</strong>
                </div>
                <div class="ld-ab-topic-line">
                  <span class="ld-ab-topic-label">帖子</span>
                  <span class="ld-ab-topic-name" id="ld-ab-cur-topic" title="">-</span>
                </div>
              </div>
              <div class="ld-ab-side-status">
                <div class="ld-ab-mini-stat"><span>总运行</span><strong id="ld-ab-elapsed">-</strong></div>
                <div class="ld-ab-mini-stat"><span>当前策略</span><strong id="ld-ab-cur-mode">-</strong></div>
              </div>
            </div>

            <!-- 主操作 -->
            <div class="ld-ab-actions">
              <button class="ld-ab-btn ${enabled && !paused && !rateLimited ? 'ld-ab-btn-danger' : 'ld-ab-btn-primary'}" id="ld-ab-toggle">${rateLimited ? '恢复浏览' : enabled ? (paused ? '恢复浏览' : '停止浏览') : '开始浏览'}</button>
              <button class="ld-ab-btn ld-ab-btn-danger" id="ld-ab-reset">重置配置</button>
            </div>

            <!-- 数据统计 -->
            <div class="ld-ab-metric-grid">
              <div class="ld-ab-metric"><span>已读</span><strong id="ld-ab-session">0</strong></div>
              <div class="ld-ab-metric"><span>跳过</span><strong id="ld-ab-skipped">0</strong></div>
              <div class="ld-ab-metric"><span>点赞</span><strong id="ld-ab-likes">0</strong></div>
              <div class="ld-ab-metric"><span>队列</span><strong id="ld-ab-queue">0</strong></div>
              <div class="ld-ab-metric"><span>累计</span><strong id="ld-ab-unique">0</strong></div>
              <div class="ld-ab-metric"><span>失败</span><strong id="ld-ab-failed">0</strong></div>
            </div>

            <!-- 标签页 -->
            <div class="ld-ab-tabs">
              <button class="ld-ab-tab${activeTab === 'browse' ? ' active' : ''}" data-tab="browse">浏览</button>
              <button class="ld-ab-tab${activeTab === 'reading' ? ' active' : ''}" data-tab="reading">阅读</button>
              <button class="ld-ab-tab${activeTab === 'behavior' ? ' active' : ''}" data-tab="behavior">行为</button>
            </div>

            <!-- 浏览标签 -->
            <div class="ld-ab-tab-panel${activeTab === 'browse' ? ' active' : ''}" data-tab-panel="browse">
              <div class="ld-ab-card">
                <div class="ld-ab-card-title"><span>浏览策略</span></div>
                <div class="ld-ab-row">
                  <span class="ld-ab-label">浏览模式</span>
                  <div class="ld-ab-opts">
                    <button class="ld-ab-opt${browseMode === 'sequential' ? ' active' : ''}" data-group="browseMode" data-val="sequential"><span class="ld-ab-opt-text">顺序浏览</span></button>
                    <button class="ld-ab-opt${browseMode === 'random' ? ' active' : ''}" data-group="browseMode" data-val="random"><span class="ld-ab-opt-text">随机浏览</span></button>
                    <button class="ld-ab-opt${browseMode === 'pinned' ? ' active' : ''}" data-group="browseMode" data-val="pinned"><span class="ld-ab-opt-text">固定帖子</span></button>
                  </div>
                </div>
                <div class="ld-ab-row" id="ld-ab-postFilter-row">
                  <span class="ld-ab-label">浏览列表</span>
                  <div class="ld-ab-opts">
                    <button class="ld-ab-opt${postFilter === 'latest' ? ' active' : ''}" data-group="postFilter" data-val="latest"><span class="ld-ab-opt-text">最新</span></button>
                    <button class="ld-ab-opt${postFilter === 'new' ? ' active' : ''}" data-group="postFilter" data-val="new"><span class="ld-ab-opt-text">新帖</span></button>
                    <button class="ld-ab-opt${postFilter === 'hot' ? ' active' : ''}" data-group="postFilter" data-val="hot"><span class="ld-ab-opt-text">热门</span></button>
                    <button class="ld-ab-opt${postFilter === 'unread' ? ' active' : ''}" data-group="postFilter" data-val="unread"><span class="ld-ab-opt-text">未读</span></button>
                  </div>
                </div>
                <div class="ld-ab-row">
                  <span class="ld-ab-label">阅读速度 <span id="ld-ab-speed-label" style="color:#5EEAD4;font-weight:800">${configManager.getSpeedCfgLabel(speed)}</span></span>
                  <div style="display:flex;align-items:center;gap:8px;padding:4px 0">
                    <span style="font-size:10px;color:rgba(226,232,240,.50)">慢</span>
                    <input type="range" class="ld-ab-slider" id="ld-ab-speed" min="0" max="100" step="1" value="${speed}" style="flex:1">
                    <span style="font-size:10px;color:rgba(226,232,240,.50)">快</span>
                  </div>
                  <div class="ld-ab-help">${configManager.getSpeedCfgDesc(speed)}</div>
                </div>
                <div class="ld-ab-row" id="ld-ab-intensity-row">
                  <span class="ld-ab-label">浏览强度</span>
                  <div class="ld-ab-opts">
                    <button class="ld-ab-opt${intensity === 'low' ? ' active' : ''}" data-group="intensity" data-val="low"><span class="ld-ab-opt-text">低强度</span></button>
                    <button class="ld-ab-opt${intensity === 'medium' ? ' active' : ''}" data-group="intensity" data-val="medium"><span class="ld-ab-opt-text">中强度</span></button>
                    <button class="ld-ab-opt${intensity === 'high' ? ' active' : ''}" data-group="intensity" data-val="high"><span class="ld-ab-opt-text">高强度</span></button>
                  </div>
                </div>
                <div class="ld-ab-row">
                  <span class="ld-ab-label">固定帖子 URL</span>
                  <textarea class="ld-ab-input" id="ld-ab-pinnedUrls" placeholder="每行一个帖子 URL">${_escapeTextarea(pinnedUrls)}</textarea>
                  <div class="ld-ab-help">固定帖子模式会按这里的顺序阅读。</div>
                </div>
              </div>
            </div>

            <!-- 阅读标签 -->
            <div class="ld-ab-tab-panel${activeTab === 'reading' ? ' active' : ''}" data-tab-panel="reading">
              <div class="ld-ab-card">
                <div class="ld-ab-card-title"><span>阅读控制</span></div>
                <div class="ld-ab-section-grid">
                  <div class="ld-ab-row">
                    <span class="ld-ab-label">每帖阅读时间</span>
                    <div class="ld-ab-input-row">
                      <input type="number" class="ld-ab-input" id="ld-ab-postDuration" value="${c.get('postDurationSec')}" min="0" max="3600" placeholder="0 = 不限">
                      <span class="ld-ab-input-unit">秒</span>
                    </div>
                  </div>
                  <div class="ld-ab-row">
                    <span class="ld-ab-label">运行时长</span>
                    <div class="ld-ab-input-row">
                      <input type="number" class="ld-ab-input" id="ld-ab-duration" value="${durationMin}" min="0" max="999" placeholder="0 = 不限">
                      <span class="ld-ab-input-unit">分钟</span>
                    </div>
                  </div>
                </div>
                <div class="ld-ab-toggle-row">
                  <div class="ld-ab-toggle-copy">
                    <strong>自动下一帖</strong>
                    <span>读完后自动寻找下一个帖子。</span>
                  </div>
                  <div class="ld-ab-toggle-track${autoNext ? ' on' : ''}" id="ld-ab-autoNext" data-key="autoNext"><div class="ld-ab-toggle-thumb"></div></div>
                </div>
              </div>
            </div>

            <!-- 行为标签 -->
            <div class="ld-ab-tab-panel${activeTab === 'behavior' ? ' active' : ''}" data-tab-panel="behavior">
              <div class="ld-ab-card">
                <div class="ld-ab-card-title"><span>行为设置</span></div>
                <div class="ld-ab-toggle-row">
                  <div class="ld-ab-toggle-copy">
                    <strong>自动点赞</strong>
                    <span>低频随机点赞当前可见楼层。</span>
                  </div>
                  <div class="ld-ab-toggle-track${c.get('autoLike') ? ' on' : ''}" id="ld-ab-autoLike" data-key="autoLike"><div class="ld-ab-toggle-thumb"></div></div>
                </div>

                <!-- 点赞参数 -->
                <div id="ld-ab-like-config" style="${c.get('autoLike') ? '' : 'display:none'}">
                  <div class="ld-ab-row">
                    <span class="ld-ab-label">点赞概率</span>
                    <div class="ld-ab-input-row">
                      <input type="range" min="0" max="100" value="${Math.round((c.get('autoLikeProbability') || 0.08) * 100)}" id="ld-ab-likeProb" class="ld-ab-slider" style="flex:1">
                      <span class="ld-ab-input-unit" id="ld-ab-likeProb-val" style="min-width:36px;text-align:right">${Math.round((c.get('autoLikeProbability') || 0.08) * 100)}%</span>
                    </div>
                  </div>
                  <div class="ld-ab-row">
                    <span class="ld-ab-label">冷却时间 (秒)</span>
                    <div class="ld-ab-input-row">
                      <input type="number" min="30" max="600" value="${c.get('minLikeIntervalSec') || 120}" id="ld-ab-minLikeSec" class="ld-ab-input">
                      <span class="ld-ab-input-unit">~</span>
                      <input type="number" min="60" max="900" value="${c.get('maxLikeIntervalSec') || 300}" id="ld-ab-maxLikeSec" class="ld-ab-input">
                    </div>
                  </div>
                  <div class="ld-ab-row">
                    <span class="ld-ab-label">单帖上限</span>
                    <div class="ld-ab-opts">
                      ${[1,2,3].map(n => `<button class="ld-ab-opt${(c.get('maxLikesPerTopic') || 1) === n ? ' active' : ''}" data-group="maxLikesPerTopic" data-val="${n}"><span class="ld-ab-opt-text">${n} 次</span></button>`).join('')}
                    </div>
                  </div>
                  <div class="ld-ab-row">
                    <span class="ld-ab-label">每小时 / 每日上限</span>
                    <div class="ld-ab-input-row">
                      <input type="number" min="1" max="30" value="${c.get('maxLikesPerHour') || 6}" id="ld-ab-maxLikeHour" class="ld-ab-input">
                      <span class="ld-ab-input-unit">/ 时</span>
                      <input type="number" min="5" max="200" value="${c.get('maxLikesPerDay') || 35}" id="ld-ab-maxLikeDay" class="ld-ab-input">
                      <span class="ld-ab-input-unit">/ 日</span>
                    </div>
                  </div>
                </div>

                <div class="ld-ab-toggle-row">
                  <div class="ld-ab-toggle-copy">
                    <strong>DEBUG 模式</strong>
                    <span>开启后控制台输出全量日志。</span>
                  </div>
                  <div class="ld-ab-toggle-track${c.get('debugMode') ? ' on' : ''}" id="ld-ab-debugMode" data-key="debugMode"><div class="ld-ab-toggle-thumb"></div></div>
                </div>
              </div>
            </div>

            <!-- 工具按钮 -->
            <div class="ld-ab-toolbar">
              <div class="ld-ab-util-row">
                <button class="ld-ab-util-btn" id="ld-ab-refresh">刷新队列</button>
                <button class="ld-ab-util-btn" id="ld-ab-export">导出日志</button>
                <button class="ld-ab-util-btn" id="ld-ab-clear-session">清空本轮</button>
              </div>
            </div>
          </div>
        </div>`;
    }

    // ─── 事件绑定 ───

    function _bindEvents() {
      if (!_el) return;

      const $ = (sel) => _el.querySelector(sel);

      // ─── 折叠（收起面板） ───
      _el.querySelectorAll('[data-action="collapse"]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          configManager.set('collapsed', true);
          _el.classList.add('collapsed');
          log.info('USER_ACTION', '面板收起');
          traceManager.emit('UI', 'uiManager', 'PANEL_COLLAPSE', {});
        });
      });

      // ─── 展开（药丸点击） ───
      const pill = $('.ld-ab-pill');
      if (pill) {
        pill.addEventListener('click', (e) => {
          // 如果是拖拽操作，不触发展开
          if (dragManager.wasDragged()) return;
          e.stopPropagation();
          configManager.set('collapsed', false);
          _el.classList.remove('collapsed');
          log.info('USER_ACTION', '面板展开');
          traceManager.emit('UI', 'uiManager', 'PANEL_EXPAND', {});
        });
      }

      // ─── 标签页切换 ───
      _el.querySelectorAll('.ld-ab-tab').forEach(tab => {
        tab.addEventListener('click', () => {
          const tabName = tab.dataset.tab;
          configManager.set('activeTab', tabName);
          _el.querySelectorAll('.ld-ab-tab').forEach(t => t.classList.remove('active'));
          _el.querySelectorAll('.ld-ab-tab-panel').forEach(p => p.classList.remove('active'));
          tab.classList.add('active');
          _el.querySelector(`[data-tab-panel="${tabName}"]`)?.classList.add('active');
          log.info('USER_ACTION', `切换标签: ${tabName}`);
          traceManager.emit('UI', 'uiManager', 'TAB_SWITCH', { tab: tabName });
        });
      });

      // ─── 选项按钮组 ───
      _el.querySelectorAll('.ld-ab-opt').forEach(btn => {
        btn.addEventListener('click', () => {
          const group = btn.dataset.group, rawVal = btn.dataset.val;
          // 数值型配置自动转 number，避免字符串存储
          const val = /^\d+$/.test(rawVal) ? parseInt(rawVal, 10) : rawVal;
          btn.parentElement.querySelectorAll('.ld-ab-opt').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          const oldVal = configManager.get(group);
          configManager.set(group, val);
          configManager.logUserOptionChange(group, oldVal, val);
          traceManager.emit('CONFIG', 'uiManager', 'CONFIG_CHANGE', { key: group, value: val });

          if (group === 'browseMode' || group === 'postFilter' || group === 'intensity') {
            navigateManager.resetQueue();
          }
        });
      });

      // ─── 开关 ───
      _el.querySelectorAll('.ld-ab-toggle-track[data-key]').forEach(track => {
        track.addEventListener('click', () => {
          const key = track.dataset.key;
          const newVal = !configManager.get(key);
          configManager.set(key, newVal);
          track.classList.toggle('on', newVal);
          configManager.logUserOptionChange(key, !newVal, newVal);
          traceManager.emit('CONFIG', 'uiManager', 'CONFIG_CHANGE', { key, value: newVal });

          // DEBUG 模式切换
          if (key === 'debugMode') {
            logManager.setLevel(newVal ? logManager.LEVEL.DEBUG : logManager.LEVEL.INFO);
            log.info('DEBUG_TOGGLE', `DEBUG 模式 ${newVal ? '已开启' : '已关闭'}`);
          }
        });
      });

      // ─── 输入框 ───
      const bindInput = (id, key, parser) => {
        $(`#${id}`)?.addEventListener('change', (e) => {
          const val = parser(e.target.value);
          configManager.set(key, val);
          log.info('USER_ACTION', `输入框更新: ${key} = ${val}`);
          traceManager.emit('CONFIG', 'uiManager', 'CONFIG_CHANGE', { key, value: val });
        });
      };
      bindInput('ld-ab-duration', 'durationMin', v => parseInt(v) || 0);
      bindInput('ld-ab-postDuration', 'postDurationSec', v => Math.max(0, parseInt(v) || 0));
      bindInput('ld-ab-pinnedUrls', 'pinnedUrls', v => v);

      // ─── 点赞配置 ───
      // 概率滑块
      const likeProbSlider = $('#ld-ab-likeProb');
      if (likeProbSlider) {
        let likeProbDebounce = null;
        likeProbSlider.addEventListener('input', (e) => {
          const v = parseInt(e.target.value);
          const prob = v / 100;
          configManager.set('autoLikeProbability', prob);
          const lbl = $('#ld-ab-likeProb-val');
          if (lbl) lbl.textContent = v + '%';
          clearTimeout(likeProbDebounce);
          likeProbDebounce = setTimeout(() => {
            log.info('USER_ACTION', `点赞概率调整: ${v}%`);
          }, 500);
        });
      }
      bindInput('ld-ab-minLikeSec', 'minLikeIntervalSec', v => Math.max(30, parseInt(v) || 120));
      bindInput('ld-ab-maxLikeSec', 'maxLikeIntervalSec', v => Math.max(60, parseInt(v) || 300));
      bindInput('ld-ab-maxLikeHour', 'maxLikesPerHour', v => Math.max(1, parseInt(v) || 6));
      bindInput('ld-ab-maxLikeDay', 'maxLikesPerDay', v => Math.max(5, parseInt(v) || 35));

      // autoLike 开关 → 显示/隐藏点赞参数
      const autoLikeTrack = $('#ld-ab-autoLike');
      if (autoLikeTrack) {
        autoLikeTrack.addEventListener('click', () => {
          const newVal = configManager.get('autoLike');
          const likeConfig = $('#ld-ab-like-config');
          if (likeConfig) likeConfig.style.display = newVal ? '' : 'none';
        });
      }

      // 速度滑块
      const speedSlider = $('#ld-ab-speed');
      if (speedSlider) {
        let speedDebounce = null;
        speedSlider.addEventListener('input', (e) => {
          const v = parseInt(e.target.value);
          configManager.set('speed', v);
          const lbl = $('#ld-ab-speed-label');
          if (lbl) lbl.textContent = configManager.getSpeedCfgLabel(v);

          // 防抖日志
          clearTimeout(speedDebounce);
          speedDebounce = setTimeout(() => {
            const label = configManager.getSpeedCfgLabel(v);
            if (v === 0) log.info('USER_ACTION', `阅读速度调整: 暂停滚动`);
            else log.info('USER_ACTION', `阅读速度调整: ${v}，下次滚动周期生效`);
            e.target.setAttribute('data-prev', v);
            traceManager.emit('CONFIG', 'uiManager', 'CONFIG_CHANGE', { key: 'speed', value: v });
          }, 500);
        });
      }

      // ─── 主开关（开始/停止） ───
      $('#ld-ab-toggle')?.addEventListener('click', () => {
        const { enabled, paused } = stateManager.state;
        const action = !enabled ? (stateManager.state.rateLimited ? '恢复' : '开始') : paused ? '恢复' : '停止';
        log.info('USER_ACTION', `${action}浏览`);
        traceManager.emit('UI', 'uiManager', !enabled ? 'CLICK_START' : paused ? 'CLICK_RESUME' : 'CLICK_STOP', { source: 'main_toggle' });
        if (!enabled) browseEngine.start();
        else if (paused) browseEngine.resume();
        else browseEngine.stop();
      });

      // ─── 重置配置（恢复所有配置到默认值） ───
      $('#ld-ab-reset')?.addEventListener('click', () => {
        log.info('USER_ACTION', '点击重置配置');
        if (confirm('确定恢复所有配置到默认值？')) {
          log.info('USER_ACTION', '确认重置配置');
          browseEngine.stop();
          const defs = { speed: 50, intensity: 'medium', browseMode: 'random', autoNext: true, autoLike: false, autoLikeProbability: 0.08, minLikeIntervalSec: 120, maxLikeIntervalSec: 300, maxLikesPerTopic: 1, maxLikesPerHour: 6, maxLikesPerDay: 35, postFilter: 'latest', durationMin: 0, collapsed: false, activeTab: 'browse', running: false, paused: false, viewed: [], panelPos: null, pinnedUrls: '', debugMode: false };
          for (const [k, v] of Object.entries(defs)) configManager.set(k, v);
          logManager.setLevel(logManager.LEVEL.INFO);
          stateManager.history.clear();
          statsManager.resetSession();
          navigateManager.refreshSnapshot();
          stateManager.state.mounted = false;
          _el?.remove();
          _el = null;
          domCache.invalidate();
          mount();
          log.info('CONFIG_RESET', '所有配置已恢复默认');
          traceManager.emit('CONFIG', 'uiManager', 'CONFIG_RESET', {});
        }
      });

      // ─── 刷新队列 ───
      $('#ld-ab-refresh')?.addEventListener('click', () => {
        log.info('USER_ACTION', '刷新队列');
        navigateManager.resetQueue();
        navigateManager.collectLinks();
        navigateManager.refreshSnapshot();
        uiManager.refresh();
        const btn = $('#ld-ab-refresh');
        if (btn) { btn.textContent = '已刷新'; setTimeout(() => { btn.textContent = '刷新队列'; }, 1200); }
        traceManager.emit('UI', 'uiManager', 'REFRESH_QUEUE', {});
      });

      // ─── 导出日志 ───
      $('#ld-ab-export')?.addEventListener('click', () => {
        log.info('USER_ACTION', '导出日志');
        const buffer = logManager.getBuffer();
        const text = buffer.map(e => `[${e.ts}] [${e.level}] [${e.module}] [${e.action}] | ${e.message}`).join('\n');
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `ld-ab-log-${new Date().toISOString().slice(0,10)}.txt`;
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(url);
        const btn = $('#ld-ab-export');
        if (btn) { btn.textContent = '已导出'; setTimeout(() => { btn.textContent = '导出日志'; }, 1200); }
        traceManager.emit('UI', 'uiManager', 'EXPORT_LOG', {});
      });

      // ─── 清空本轮 ───
      $('#ld-ab-clear-session')?.addEventListener('click', () => {
        log.info('USER_ACTION', '清空本轮数据');
        if (confirm('清空本轮运行数据（已读、跳过、点赞）？')) {
          browseEngine.stop();
          configManager.set('running', false);
          configManager.set('paused', false);
          configManager.set('_startTime', null);
          configManager.set('_pausedTime', 0);
          configManager.set('_savedVersion', CONSTANTS.VERSION);
          stateManager.state.startTime = 0;
          stateManager.state.pausedTime = 0;
          stateManager.state.roundCount = 0;
          statsManager.resetSession();
          navigateManager.refreshSnapshot();
          uiManager.refresh();
          log.info('SESSION_CLEARED', '本轮数据已清空');
          traceManager.emit('UI', 'uiManager', 'CLEAR_SESSION', {});
        }
      });
    }

    // ─── 挂载 / 刷新 ───

    function mount() {
      if (stateManager.state.mounted) return;
      if (!document.body) return;

      const old = document.getElementById(PANEL_ID);
      if (old) old.remove();

      _injectCSS();
      const el = document.createElement('div');
      el.id = PANEL_ID;
      el.innerHTML = _buildHTML();
      document.body.appendChild(el);
      _el = el;

      if (configManager.get('collapsed')) el.classList.add('collapsed');

      _bindEvents();
      dragManager.init(el, el.querySelector('.ld-ab-head'), () => {
        configManager.set('panelPos', dragManager.getPosition());
      });
      const savedPos = configManager.get('panelPos');
      if (savedPos) dragManager.restorePosition(savedPos);

      stateManager.state.mounted = true;
      if (!_refreshIntervalStarted) {
        _refreshIntervalStarted = true;
        stateManager.regInterval(refresh, 1000);
      }
      refresh();
      log.info('PANEL_MOUNT', '面板已挂载');
    }

    function refresh() {
      if (!_el) return;
      const { enabled, paused, rateLimited } = stateManager.state;
      const $ = (sel) => domCache.get(_el, sel);
      const set = (id, txt) => { const e = $(`#${id}`); if (e) e.textContent = txt; };

      // 计算运行时长
      let elapsedText = '-';
      if (enabled && stateManager.state.startTime) {
        let elapsed = Date.now() - stateManager.state.startTime;
        if (paused && stateManager.state.pauseStart) elapsed -= (Date.now() - stateManager.state.pauseStart);
        elapsed -= stateManager.state.pausedTime;
        elapsedText = Utils.fmtElapsed(Math.max(0, elapsed));
      }

      const statusText = rateLimited ? '429 暂停' : enabled && !paused ? '运行中' : paused ? '已暂停' : '已停止';
      const dotClass = rateLimited ? 'paused' : enabled && !paused ? 'running' : paused ? 'paused' : 'stopped';

      // ─── 折叠态摘要 ───
      set('ld-ab-mini-label', statusText);
      const miniDot = $('#ld-ab-mini-dot');
      if (miniDot) miniDot.className = `ld-ab-dot ${dotClass}`;
      set('ld-ab-mini-count', `已浏览 ${statsManager.get('sessionTopicsVisited')} 篇`);
      set('ld-ab-mini-time', elapsedText);

      const miniToggle = $('#ld-ab-mini-toggle');
      if (miniToggle) {
        miniToggle.textContent = enabled ? '停止' : '开始';
        miniToggle.className = `ld-ab-summary-btn ${enabled ? 'ld-ab-mini-danger' : ''}`;
      }

      // ─── 展开态 ───
      const dot = $('#ld-ab-dot');
      if (dot) dot.className = `ld-ab-dot ${dotClass}`;

      const toggle = $('#ld-ab-toggle');
      if (toggle) {
        toggle.textContent = rateLimited ? '恢复浏览' : enabled ? (paused ? '恢复浏览' : '停止浏览') : '开始浏览';
        toggle.className = `ld-ab-btn ${enabled && !paused && !rateLimited ? 'ld-ab-btn-danger' : 'ld-ab-btn-primary'}`;
      }

      set('ld-ab-status', statusText);
      set('ld-ab-elapsed', elapsedText);
      set('ld-ab-page', rateLimited ? '请求过多，已暂停' : PageRouter.getDisplayText());
      const alertEl = $('#ld-ab-alert');
      if (alertEl) {
        if (rateLimited) {
          const when = stateManager.state.rateLimitAt ? new Date(stateManager.state.rateLimitAt).toLocaleTimeString() : '';
          alertEl.textContent = `429 请求过多${when ? ` · ${when}` : ''}：Linux.do 暂时限制阅读上报，自动浏览已暂停。稍等几分钟后点击“恢复浏览”。`;
          alertEl.classList.add('show');
        } else {
          alertEl.textContent = '';
          alertEl.classList.remove('show');
        }
      }

      // 速度标签
      const speedLbl = $('#ld-ab-speed-label');
      if (speedLbl) speedLbl.textContent = configManager.getSpeedCfgLabel(configManager.get('speed'));

      // 当前帖子标题：实时读取页面标题
      const page = PageRouter.getCurrentPage();
      const curTopicEl = $('#ld-ab-cur-topic');
      if (curTopicEl) {
        if (page.type === 'topic') {
          // 实时读取 DOM 中的帖子标题
          const domTitle = document.querySelector('h1.header-title, .title-wrapper h1')?.textContent?.trim() || '';
          const curTopic = domTitle || statsManager.get('lastTopicTitle') || '-';
          curTopicEl.textContent = curTopic;
          curTopicEl.title = curTopic;

          // 页面阅读时长（pageStartTime 在进入帖子时设置）
          if (stateManager.state.pageStartTime > 0) {
            const pageTime = Date.now() - stateManager.state.pageStartTime;
            set('ld-ab-page-time', Utils.fmtShort(pageTime));
          } else {
            set('ld-ab-page-time', '-');
          }
        } else {
          curTopicEl.textContent = '-';
          curTopicEl.title = '';
          set('ld-ab-page-time', '-');
        }
      }

      const modeMap = { sequential: '顺序浏览', random: '随机浏览', pinned: '固定帖子' };
      const filterMap = { latest: '', new: ' · 新帖', hot: ' · 热门', unread: ' · 未读' };
      const modeText = modeMap[configManager.get('browseMode')] || '随机浏览';
      const filterText = filterMap[configManager.get('postFilter')] || '';
      set('ld-ab-cur-mode', modeText + filterText);

      set('ld-ab-session', String(statsManager.get('sessionTopicsVisited')));
      set('ld-ab-skipped', String(statsManager.get('sessionSkipped') || 0));
      const qs = navigateManager.getQueueStats ? navigateManager.getQueueStats() : { queue: 0, pending: 0, failed: 0 };
      set('ld-ab-failed', String(qs.failed));
      set('ld-ab-queue', String(qs.queue));
      set('ld-ab-unique', String(statsManager.get('totalUniqueTopics')));
      set('ld-ab-likes', String(statsManager.get('sessionLikes')));
    }

    function ensureAlive() {
      if (document.getElementById(PANEL_ID)) return;
      log.warn('PANEL_LOST', '面板丢失，重建');
      stateManager.state.mounted = false;
      _el = null;
      domCache.invalidate();
      mount();
    }

    return { mount, refresh, ensureAlive };
  })();

  // ═══════════════════════════════════════════════════════════
  //  § 12. browseEngine — 自动浏览逻辑（阅读模拟 + 状态机）
  // ═══════════════════════════════════════════════════════════

  const browseEngine = (() => {
    const log = logManager.create('browseEngine');
    let _rafId = null, _scrollActive = false;
    let _running = false, _aborted = false, _navPending = false, _pendingNavTimer = null;
    let _navWatcherCleanup = null;
    let _pinnedIndex = 0;  // 固定帖子模式当前索引
    // _postTimer 已移除：阅读时间控制改为 simulateReading 内部检查

    function _clearRateLimitState() {
      stateManager.state.pauseReason = '';
      stateManager.state.rateLimited = false;
      stateManager.state.rateLimitAt = 0;
      stateManager.state.rateLimitUrl = '';
      stateManager.state.rateLimitMessage = '';
    }

    // ─── 滚动引擎 ───

    function smoothScroll(distance, durationMs = CONSTANTS.SCROLL_EASE_DURATION) {
      return new Promise(resolve => {
        if (_aborted) { resolve(); return; }
        const startY = window.scrollY;
        const start = BrowserCompat.now();

        // Safari 兼容：如果距离很小，直接跳过动画
        if (Math.abs(distance) < 10) {
          window.scrollBy(0, distance);
          resolve();
          return;
        }

        const step = (now) => {
          if (_aborted) { resolve(); return; }
          const elapsed = now - start;
          const t = Math.min(elapsed / durationMs, 1);
          // easeInOutQuad 缓动
          const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          // 微抖动（仅在滚动中段，Safari 兼容）
          const jitter = (t > 0.2 && t < 0.8 && !BrowserCompat.isSafari) ? (Math.random() - 0.5) * 3 : 0;
          const targetY = startY + distance * ease + jitter;
          window.scrollTo(0, Math.round(targetY)); // Safari 需要取整

          if (t < 1 && !_aborted) {
            _rafId = requestAnimationFrame(step);
          } else {
            // 确保最终位置精确
            window.scrollTo(0, Math.round(startY + distance));
            resolve();
          }
        };
        _rafId = requestAnimationFrame(step);
      });
    }

    /**
     * 模拟人类滚动阅读 — 简洁高效
     * 每轮循环动态读取速度配置，滑块实时生效不中断
     * 底部检测：滚动到底部立即切换
     */
    async function simulateReading(postDurationSec = 0) {
      _scrollActive = true;
      const startY = window.scrollY;
      const readStart = Date.now();
      const maxReadMs = postDurationSec > 0 ? postDurationSec * 1000 : Infinity;
      const intCfg = configManager.getIntensityCfg();
      let timedOut = false;
      traceManager.emit('SCROLL', 'browseEngine', 'SCROLL_START', { startY, speed: configManager.get('speed'), intensity: configManager.get('intensity') });
      log.debug('SCROLL_START', '开始滚动阅读', { startY, speed: configManager.get('speed'), intensity: configManager.get('intensity') });

      try {
        while (_scrollActive && !_aborted && stateManager.state.enabled) {
          // 阅读时间限制（内联检查，替代外部 _postTimer）
          if (maxReadMs < Infinity && Date.now() - readStart >= maxReadMs) {
            timedOut = true;  // 立即标记，确保后续 trace/log 使用正确值
            traceManager.emit('TIMER', 'browseEngine', 'TIMER_TRIGGER', { timerType: 'postDuration', timeoutSec: postDurationSec, reason: 'max_read_time' });
            log.info('TOPIC_TIMEOUT', `⏱ 阅读时间达到 ${postDurationSec} 秒，跳过`);
            break;
          }
          const cfg = configManager.getSpeedCfg();

          // 速度为 0：暂停滚动，等待速度变化
          if (cfg.paused) {
            log.debug('SCROLL_PAUSE', '阅读速度=0，暂停滚动中（调节滑块可恢复）');
            traceManager.emit('SCROLL', 'browseEngine', 'SCROLL_PAUSE', { reason: 'speed_zero' });
            await new Promise(r => setTimeout(r, 500));
            _heartbeat();
            continue;
          }

          // 随机点赞（使用配置概率 + 全局限速）
          if (configManager.get('autoLike')) {
            await tryLikePost();
          }

          // 底部检测：滚动到底部时按强度重试，每次先滑动触发评论加载再检测
          const { scrollHeight, clientHeight } = document.documentElement;
          const remaining = scrollHeight - clientHeight - window.scrollY;
          if (remaining < CONSTANTS.BOTTOM_DETECT_THRESHOLD) {
            let bottomRetries = 0;
            let prevHeight = scrollHeight;
            let loadedMore = false;
            while (bottomRetries < intCfg.bottomRetryMax && !_aborted && stateManager.state.enabled) {
              bottomRetries++;
              _heartbeat();
              // 先滑动一段距离触发 Discourse 懒加载
              log.debug('BOTTOM_RETRY_SCROLL', `底部重试 ${bottomRetries}/${intCfg.bottomRetryMax}，向下滑动触发评论加载`);
              await smoothScroll(Utils.randInt(400, 600), Utils.randInt(500, 800));
              // 等待评论区 DOM 渲染
              await _readingPause(Utils.randInt(2000, 3500));
              // 重新检测
              const newHeight = document.documentElement.scrollHeight;
              const newRemaining = newHeight - clientHeight - window.scrollY;
              if (newRemaining >= CONSTANTS.BOTTOM_DETECT_THRESHOLD || newHeight > prevHeight) {
                loadedMore = true;
                log.debug('BOTTOM_RETRY_LOAD', `底部重试 ${bottomRetries}/${intCfg.bottomRetryMax}，评论区已加载，剩余 ${newRemaining}px`);
                break;
              }
              log.debug('BOTTOM_RETRY_NOLOAD', `底部重试 ${bottomRetries}/${intCfg.bottomRetryMax}，无新内容 (remaining=${newRemaining}px)`);
              prevHeight = newHeight;
            }
            if (loadedMore) {
              continue;
            }
            if (bottomRetries >= intCfg.bottomRetryMax) {
              traceManager.emit('SCROLL', 'browseEngine', 'SCROLL_BOTTOM_REACHED', { scrollY: window.scrollY, scrollHeight: document.documentElement.scrollHeight, retries: bottomRetries });
              log.debug('BOTTOM_DETECT', `底部重试 ${bottomRetries}/${intCfg.bottomRetryMax}，确认帖子已读完`);
              break;
            }
            continue;
          }

          // 滚动（高斯分布 × intensity 系数）
          const scrollPx = cfg.scrollPx * intCfg.scrollMultiplier;
          const px = Math.max(100, Math.min(remaining, Utils.gaussian(scrollPx, scrollPx * 0.25)));
          await smoothScroll(px, Utils.randInt(cfg.scrollMs * 0.7, cfg.scrollMs * 1.3));

          // 随机停顿（× intensity 系数）
          const thinkMin = Math.round(cfg.thinkMin * intCfg.thinkMultiplier);
          const thinkMax = Math.round(cfg.thinkMax * intCfg.thinkMultiplier);
          await _readingPause(Utils.randInt(thinkMin, thinkMax));
        }

        const scrolled = Math.abs(window.scrollY - startY);
        if (scrolled > 0) statsManager.recordScroll(scrolled);
        traceManager.emit('SCROLL', 'browseEngine', 'SCROLL_END', { scrolled, startY, endY: window.scrollY, reason: _aborted ? 'aborted' : 'completed' });
        log.debug('SCROLL_END', '滚动结束', { scrolled, reason: _aborted ? 'aborted' : (timedOut ? 'timeout' : 'completed') });
      } finally {
        _scrollActive = false;
      }
      return { timedOut, scrolled: Math.abs(window.scrollY - startY) };
    }

    async function _readingPause(baseMs) {
      if (_aborted || !stateManager.state.enabled) return;
      // 30% 概率微调滚动位置（使用常量）
      if (Math.random() < CONSTANTS.SCROLL_JITTER_PROBABILITY) {
        window.scrollBy(0, Utils.randInt(-CONSTANTS.SCROLL_JITTER_PX, CONSTANTS.SCROLL_JITTER_PX));
      }
      const total = Math.max(50, baseMs + Utils.randInt(-baseMs * 0.2, baseMs * 0.3));
      // 分片延迟：每 200ms 检查一次 abort 标志，确保停止响应 ≤200ms
      // 同时更新 heartbeat 防止卡住检测误触发
      const chunk = 200;
      let elapsed = 0;
      while (elapsed < total) {
        if (_aborted || !stateManager.state.enabled) return;
        _heartbeat(); // 保持心跳
        const wait = Math.min(chunk, total - elapsed);
        await new Promise(r => setTimeout(r, wait));
        elapsed += wait;
      }
    }

    /* old tryLike() removed — replaced by tryLikePost() for per-reply API liking */

    /**
     * 自动点赞策略（低频、随机、拟人化）
     * 每次调用最多点赞 1 个楼层，多重限速保护
     */
    function _syncHourlyLikeCounter(st, now) {
      const hourKey = new Date(now).getHours();
      if (st.hourlyResetAt !== hourKey) { st.hourlyLikeCount = 0; st.hourlyResetAt = hourKey; }
    }

    function _syncDailyLikeCounter(st, now) {
      const dayKey = new Date(now).toDateString();
      if (st.dailyResetAt !== dayKey) { st.dailyLikeCount = 0; st.dailyResetAt = dayKey; }
    }

    function _getTopicLikeState(st) {
      const topicId = PageRouter.getCurrentPage().id || '';
      if (topicId && st.currentTopicId !== topicId) {
        st.currentTopicId = topicId;
        st.topicLikeCount = 0;
      }
      return topicId;
    }

    function _getLikeCandidateDomId(post) {
      return parseInt(post.getAttribute('id')?.replace('post_', '')) || 0;
    }

    function _getLikeCandidateButton(post, domId, st) {
      if (!domId) return null;

      // 6a. 已标记跳过
      if (post.classList.contains('ld-ab-liked')) return null;

      // 6b. 近期点赞 postId 检查（连续楼层防护）
      if (st.recentlyLikedPosts.includes(domId)) return null;
      const lastId = st.lastLikedPostId;
      if (lastId && Math.abs(domId - lastId) <= CONSTANTS.NEAR_POST_THRESHOLD) return null;

      // 6c. DOM 已点赞检查
      const actionsEl = post.querySelector('.discourse-reactions-actions');
      if (actionsEl && actionsEl.classList.contains('has-reacted')) return null;

      // 6d. 查找点赞按钮
      const likeBtn = post.querySelector('.btn-toggle-reaction-like');
      if (!likeBtn) return null;

      // 6e. 按钮标题确认
      const btnTitle = likeBtn.getAttribute('title') || '';
      if (btnTitle.includes('移除') || btnTitle.includes('remove')) return null;

      // 6f. 视口检查（距当前视口 800px 内）
      const rect = post.getBoundingClientRect();
      if (rect.top > window.innerHeight + 800 || rect.bottom < -800) return null;

      return likeBtn;
    }

    function _getLikeCooldownMs() {
      const intensity = configManager.get('intensity') || 'medium';
      let cooldownMin = configManager.get('minLikeIntervalSec') || CONSTANTS.LIKE_COOLDOWN_MIN_MS / 1000;
      let cooldownMax = configManager.get('maxLikeIntervalSec') || CONSTANTS.LIKE_COOLDOWN_MAX_MS / 1000;
      if (intensity === 'high') {
        cooldownMin = Math.max(cooldownMin, CONSTANTS.LIKE_COOLDOWN_DEEP_MIN_MS / 1000);
      } else if (intensity === 'low') {
        cooldownMin = Math.max(cooldownMin, 300);
        cooldownMax = Math.max(cooldownMax, 600);
      }
      return Utils.randInt(cooldownMin * 1000, cooldownMax * 1000);
    }

    function _recordLikeSuccess(st, topicId, domId, cooldownMs) {
      st.nextLikeAllowedAt = Date.now() + cooldownMs;

      // 更新计数
      st.topicLikeCount++;
      st.hourlyLikeCount++;
      st.dailyLikeCount++;
      st.lastLikedPostId = domId;
      st.recentlyLikedPosts.push(domId);
      if (st.recentlyLikedPosts.length > CONSTANTS.RECENT_LIKE_WINDOW) {
        st.recentlyLikedPosts.shift();
      }

      statsManager.recordLike();

      log.info('LIKE_SUCCESS', `点赞 #${domId}`, {
        topicId, postId: domId,
        topicLikeCount: st.topicLikeCount,
        sessionLikeCount: statsManager.get('sessionLikes'),
        hourlyLikeCount: st.hourlyLikeCount,
        dailyLikeCount: st.dailyLikeCount,
        nextLikeAllowedAt: new Date(st.nextLikeAllowedAt).toLocaleTimeString(),
        cooldownSec: Math.round(cooldownMs / 1000),
      });
      traceManager.emit('LIKE', 'browseEngine', 'LIKE_SUCCESS', {
        postId: domId, method: 'dom_click', cooldownMs,
      });
    }

    async function tryLikePost() {
      const st = stateManager.state;
      const now = Date.now();

      // ── 0. 开关检查 ──
      if (!configManager.get('autoLike')) return false;

      // ── 1. 冷却检查 ──
      if (now < st.nextLikeAllowedAt) {
        log.debug('LIKE_SKIP', '点赞冷却中', { waitMs: st.nextLikeAllowedAt - now });
        return false;
      }

      // ── 2. 小时上限 ──
      _syncHourlyLikeCounter(st, now);
      const maxHourly = configManager.get('maxLikesPerHour') || CONSTANTS.MAX_LIKES_PER_HOUR;
      if (st.hourlyLikeCount >= maxHourly) {
        log.debug('LIKE_SKIP', '小时上限', { hourly: st.hourlyLikeCount, max: maxHourly });
        return false;
      }

      // ── 3. 每日上限 ──
      _syncDailyLikeCounter(st, now);
      const maxDaily = configManager.get('maxLikesPerDay') || CONSTANTS.MAX_LIKES_PER_DAY;
      if (st.dailyLikeCount >= maxDaily) {
        log.debug('LIKE_SKIP', '每日上限', { daily: st.dailyLikeCount, max: maxDaily });
        return false;
      }

      // ── 4. 单帖上限 ──
      const topicId = _getTopicLikeState(st);
      const maxPerTopic = configManager.get('maxLikesPerTopic') || CONSTANTS.MAX_LIKES_PER_TOPIC;
      if (st.topicLikeCount >= maxPerTopic) {
        log.debug('LIKE_SKIP', '本帖上限', { topicId, count: st.topicLikeCount, max: maxPerTopic });
        return false;
      }

      // ── 5. 概率过滤 ──
      const prob = configManager.get('autoLikeProbability') || CONSTANTS.LIKE_PROBABILITY_DEFAULT;
      if (Math.random() >= prob) {
        log.debug('LIKE_SKIP', '概率跳过', { probability: prob });
        return false;
      }

      // ── 6. 收集候选（单个随机选取） ──
      const allPosts = document.querySelectorAll('article[id^="post_"]');
      if (allPosts.length === 0) return false;

      // 随机打乱顺序（Fisher-Yates 均匀洗牌）
      const shuffled = Utils.shuffle(Array.from(allPosts));

      for (const post of shuffled) {
        const domId = _getLikeCandidateDomId(post);
        const likeBtn = _getLikeCandidateButton(post, domId, st);
        if (!likeBtn) continue;

        // ── 7. 执行点赞 ──
        try {
          likeBtn.click();
          post.classList.add('ld-ab-liked');

          // 更新冷却
          const cooldownMs = _getLikeCooldownMs();
          _recordLikeSuccess(st, topicId, domId, cooldownMs);
          return true; // 本轮点赞完成，立即退出
        } catch (e) {
          log.debug('LIKE_FAILED', `#${domId} 点赞异常:`, e.message);
          traceManager.emit('LIKE', 'browseEngine', 'LIKE_FAILED', {
            error: e.message, stack: e.stack?.split('\n')?.slice(0, 3)?.join(' ← '),
          });
          return false;
        }
      }

      // 无可用候选
      log.debug('LIKE_SKIP', '无可用候选');
      return false;
    }

    function stopScroll() {
      _scrollActive = false;
      if (_rafId) { cancelAnimationFrame(_rafId); _rafId = null; }
    }

    // ─── 固定帖子辅助 ───

    function _getPinnedUrls() {
      const raw = configManager.get('pinnedUrls') || '';
      return raw.split('\n').map(s => s.trim()).filter(Boolean);
    }

    function _navigatePinnedUrl(target, navType, fuzzyMatch = true) {
      const exactLink = document.querySelector(`a[href="${target}"]`);
      const pinnedLink = fuzzyMatch ? exactLink || document.querySelector(`a[href*="${target}"]`) : exactLink;
      if (pinnedLink) { _startNavWatch(navType); pinnedLink.click(); } else { location.href = target; }
    }

    // ─── 导航辅助 ───

    /**
     * 清理导航监听器（统一管理，防止泄漏）
     */
    function _cleanupNavWatch() {
      if (_navWatcherCleanup) {
        _navWatcherCleanup();
        _navWatcherCleanup = null;
      }
    }

    /**
     * 启动导航监听 — 所有 SPA 导航的统一入口
     * 设置 _navPending 阻止 while 循环，监听 URL 变化后重启
     * @param {string} navType - 导航类型标识（用于日志）
     * @param {object} opts - { delay: 1000, timeout: 15000 }
     */
    function _startNavWatch(navType, opts = {}) {
      _cleanupNavWatch();
      const startUrl = location.href;
      log.debug('NAV_WATCH_START', `${navType} → 监听 URL 变化`);
      _navPending = true;
      _aborted = true;

      const intervalId = setInterval(() => {
        if (location.href !== startUrl && !location.href.includes('new-tab-page')) {
          _cleanupNavWatch();
          log.info('NAV_WATCH_URL_CHANGED', `${navType} → URL 已变化 ${location.pathname}`);
          PageRouter.clearCache();
          _navPending = false;
          _aborted = false;
          _running = false;
          stateManager.regTimeout(() => {
            if (stateManager.state.enabled && !stateManager.state.paused) {
              browseEngine._run();
            }
          }, opts.delay || 1000);
        }
      }, CONSTANTS.URL_WATCH_INTERVAL);

      const timeoutId = setTimeout(() => {
        _cleanupNavWatch();
        if (_navPending) {
          log.warn('NAV_WATCH_TIMEOUT', `${navType} → 超时强制重启`);
          PageRouter.clearCache();
          _navPending = false;
          _aborted = false;
          _running = false;
          if (stateManager.state.enabled && !stateManager.state.paused) {
            browseEngine._run();
          }
        }
      }, opts.timeout || 15000);

      _navWatcherCleanup = () => {
        clearInterval(intervalId);
        clearTimeout(timeoutId);
      };
    }

    /**
     * 安全的 history.back() — 带超时兜底
     * 优先使用 history.back()（最拟人），10秒内未返回列表则 location.href 兜底
     * @param {string} fallbackPath - 兜底路径
     * @param {number} timeoutMs - 超时毫秒
     * @returns {boolean} 是否成功触发导航
     */
    function _safeHistoryBack(fallbackPath = '/latest', timeoutMs = 10000) {
       if (!window.history || history.length <= 1) {
         log.debug('NAV_SAFE_BACK', `history.length=${history.length}，直接跳转 ${fallbackPath}`);
         location.href = fallbackPath;
         return true;
       }

       log.debug('NAV_SAFE_BACK', `history.back() → 兜底 ${fallbackPath} (${timeoutMs}ms)`);
       _startNavWatch('history-back');
       history.back();

       // 兜底计时器：history.back() 失败则 location.href
       const startUrl = location.href;
       const fallbackTimer = setTimeout(() => {
         if (location.href === startUrl || location.href.includes('new-tab-page')) {
           log.warn('NAV_SAFE_BACK_FALLBACK', `history.back() 超时，兜底 → ${fallbackPath}`);
           location.href = fallbackPath;
         }
       }, timeoutMs);
       window.addEventListener('beforeunload', () => clearTimeout(fallbackTimer), { once: true });

       return true;
     }

     /**
      * 导航到列表页
      * 优先级：history.back()（从帖子页） → 精确 href 匹配 → 侧边栏 → 导航栏 → location.href
      */
     function _goToList() {
       const filterPathMap = { latest: '/latest', new: '/new', hot: '/hot', unread: '/unseen' };
       const filter = configManager.get('postFilter');
       const path = filterPathMap[filter] || '/latest';
       log.debug('NAV_LIST', `导航到 ${filter} 列表: ${path}`);
       traceManager.emit('NAV', 'browseEngine', 'NAV_LIST', { filter, path });

       // 方式 0：从帖子页返回时优先 history.back()（最拟人化）
      if (PageRouter.isTopic()) {
        log.debug('NAV_LIST_BACK', '帖子页 → history.back() 返回列表');
        _safeHistoryBack(path);
        return;
      }

      // 方式 1：精确匹配 href（最可靠）
      const exactLink = document.querySelector(`a.sidebar-section-link[href="${path}"]`)
        || document.querySelector(`#navigation-bar a[href="${path}"]`)
        || document.querySelector(`.nav-pills a[href="${path}"]`)
        || document.querySelector(`a[href="${path}"]`);
      if (exactLink) {
        log.debug('NAV_LIST_EXACT', `精确匹配 href=${path}`);
        _startNavWatch('exact');
        exactLink.click();
        return;
      }

      // 方式 2：侧边栏关键词匹配（CDP 验证：侧边栏只有 "话题" → /latest）
      const sidebarLinks = document.querySelectorAll('.sidebar-section-link');
      const filterKeywords = { latest: ['最新', 'latest', '话题'], new: ['新', 'new'], hot: ['热门', 'hot'], unread: ['未读', 'unread', 'unseen'] };
      const keywords = filterKeywords[filter] || filterKeywords.latest;
      let navLink = null;
      for (const a of sidebarLinks) {
        const href = a.getAttribute('href') || '';
        const text = a.textContent || '';
        // 精确匹配 href（避免 "new" 匹配 "news"）
        if (href === path) { navLink = a; break; }
        // 文本关键词匹配（仅匹配中文，避免英文误匹配）
        if (keywords.some(kw => text.includes(kw))) { navLink = a; break; }
      }
      if (navLink) {
        log.debug('NAV_LIST_SIDEBAR', `点击侧边栏链接 → ${filter}`);
        _startNavWatch('sidebar');
        navLink.click();
        return;
      }

      // 方式 3：导航栏关键词匹配（CDP 验证：#navigation-bar .nav-pills 包含 /new, /unseen）
      const navBarLinks = document.querySelectorAll('#navigation-bar a, .nav-pills a, .nav-item a');
      let navBarLink = null;
      for (const a of navBarLinks) {
        const href = a.getAttribute('href') || '';
        if (href === path || href.startsWith(path)) { navBarLink = a; break; }
      }
      if (!navBarLink) {
        for (const a of navBarLinks) {
          const text = a.textContent || '';
          if (keywords.some(kw => text.includes(kw))) { navBarLink = a; break; }
        }
      }
      if (navBarLink) {
        log.debug('NAV_LIST_NAVBAR', `点击导航栏链接 → ${filter}`);
        _startNavWatch('navbar');
        navBarLink.click();
        return;
      }

      // 方式 4：最终 fallback（location.href 会触发页面重载，safeInit 自动恢复）
      log.warn('NAV_LIST_FALLBACK', `location.href → ${path}`);
      location.href = path;
    }

    function _goToHome() {
      log.debug('NAV_HOME', '返回首页');
      traceManager.emit('NAV', 'browseEngine', 'NAV_HOME', { url: location.href });

      // 方式 0：优先 history.back()
      if (PageRouter.isTopic()) {
        log.debug('NAV_HOME_BACK', '帖子页 → history.back() 返回首页');
        _safeHistoryBack('/');
        return;
      }

      // 方式 1：点击 Logo 回首页
      const logo = document.querySelector('#site-logo');
      if (logo) {
        log.debug('NAV_HOME_CLICK', '点击 Logo 返回首页');
        const clickTarget = logo.tagName === 'A' ? logo : logo.closest('a') || logo;
        _startNavWatch('go-home-logo');
        clickTarget.click();
        return;
      }

      // 方式 2：最终 fallback
      location.href = '/';
    }

    function handleRateLimit429(detail = {}) {
      const now = detail.time || Date.now();
      stateManager.state.rateLimited = true;
      stateManager.state.rateLimitAt = now;
      stateManager.state.rateLimitUrl = detail.url || '/topics/timings';
      stateManager.state.rateLimitMessage = '429 请求过多';
      traceManager.emit('NETWORK', 'browseEngine', 'RATE_LIMIT_429', {
        status: detail.status || 429,
        url: stateManager.state.rateLimitUrl,
        method: detail.method || '',
        source: detail.source || '',
      });
      errorManager.record('network', `429 Too Many Requests: ${stateManager.state.rateLimitUrl}`, '', {
        status: detail.status || 429,
        method: detail.method || '',
        source: detail.source || '',
      });
      log.warn('RATE_LIMIT_429', '检测到 /topics/timings 429，暂停浏览', detail);
      stopScroll();
      if (stateManager.state.enabled) {
        pause('rate_limit_429');
      } else {
        uiManager.refresh();
      }
    }

    // ─── 控制 ───

    function toggle() {
      const { enabled, paused } = stateManager.state;
      if (!enabled) { start(); return; }
      if (paused) { resume(); return; }
      pause();
    }

    function start() {
      if (stateManager.state.enabled && !stateManager.state.paused) return;
      if (stateManager.state.paused) { resume(); return; }
      const beforeSnap = traceManager.snap();
      _aborted = false;
      _navPending = false;
      _pinnedIndex = 0;
      _clearRateLimitState();
      stateManager.state.enabled = true;
      stateManager.state.paused = false;
      stateManager.state.startTime = Date.now();
      stateManager.state.pausedTime = 0;
      stateManager.state.roundCount = 0;
      configManager.set('running', true);
      configManager.set('paused', false);
      configManager.set('_startTime', stateManager.state.startTime);
      configManager.set('_pausedTime', 0);
      traceManager.startSession();
      // FIX-004: STATE_CHANGE 事件
      traceManager.emit('STATE', 'browseEngine', 'STATE_CHANGE', {
        field: 'enabled', before: false, after: true,
        from: 'stopped', to: 'running',
      }, beforeSnap);
      traceManager.emit('LIFECYCLE', 'browseEngine', 'ENGINE_START', {
        browseMode: configManager.get('browseMode'),
        postFilter: configManager.get('postFilter'),
        speed: configManager.get('speed'),
        postDurationSec: configManager.get('postDurationSec'),
        intensity: configManager.get('intensity'),
      });
      uiManager.refresh();
      log.info('ENGINE_START', '▶ 启动自动浏览');
      navigateManager.refreshSnapshot();
      _startHeartbeat();
      _run();
    }

    function pause(reason = 'manual') {
      if (!stateManager.state.enabled) return;
      if (stateManager.state.paused) {
        stateManager.state.pauseReason = reason;
        uiManager.refresh();
        return;
      }
      const beforeSnap = traceManager.snap();
      stateManager.state.paused = true;
      stateManager.state.pauseReason = reason;
      stateManager.state.pauseStart = Date.now();
      configManager.set('paused', true);
      configManager.set('_pausedTime', stateManager.state.pausedTime);
      // FIX-004: STATE_CHANGE 事件
      traceManager.emit('STATE', 'browseEngine', 'STATE_CHANGE', {
        field: 'paused', before: false, after: true,
        from: 'running', to: 'paused', reason,
      }, beforeSnap);
      traceManager.emit('LIFECYCLE', 'browseEngine', 'ENGINE_PAUSE', { pauseStart: stateManager.state.pauseStart, reason });
      stopScroll();
      uiManager.refresh();
      log.info(reason === 'rate_limit_429' ? 'RATE_LIMIT_PAUSE' : 'ENGINE_PAUSE', reason === 'rate_limit_429' ? '检测到 429 限流，暂停浏览' : '暂停');
    }

    function resume() {
      if (!stateManager.state.paused) return;
      const beforeSnap = traceManager.snap();
      _aborted = false;
      _clearRateLimitState();
      stateManager.state.paused = false;
      stateManager.state.pausedTime += Date.now() - stateManager.state.pauseStart;
      stateManager.state.pauseStart = 0;
      configManager.set('paused', false);
      // FIX-004: STATE_CHANGE 事件
      traceManager.emit('STATE', 'browseEngine', 'STATE_CHANGE', {
        field: 'paused', before: true, after: false,
        from: 'paused', to: 'running',
      }, beforeSnap);
      traceManager.emit('LIFECYCLE', 'browseEngine', 'ENGINE_RESUME', { pausedMs: stateManager.state.pausedTime });
      uiManager.refresh();
      log.info('ENGINE_RESUME', '▶ 恢复');
      _run();
    }

    function stop() {
      const beforeSnap = traceManager.snap();
      const wasEnabled = stateManager.state.enabled;
      const wasPaused = stateManager.state.paused;
      _aborted = true;
      _clearRateLimitState();
      stateManager.state.enabled = false;
      stateManager.state.paused = false;
      _running = false;
      // FIX-004: STATE_CHANGE 事件
      traceManager.emit('STATE', 'browseEngine', 'STATE_CHANGE', {
        field: 'enabled', before: wasEnabled, after: false,
        from: wasPaused ? 'paused' : 'running', to: 'stopped',
      }, beforeSnap);
      _navPending = false;
      _cleanupNavWatch();
      if (_pendingNavTimer) { stateManager.clearTimer(_pendingNavTimer); _pendingNavTimer = null; }
      stateManager.clearAllTimers();
      configManager.set('running', false);
      configManager.set('paused', false);
      stopScroll();
      traceManager.endSession('manual');
      traceManager.emit('LIFECYCLE', 'browseEngine', 'ENGINE_STOP', {
        totalRounds: stateManager.state.roundCount,
        elapsed: stateManager.state.startTime ? Date.now() - stateManager.state.startTime : 0,
      });
      uiManager.refresh();
      log.info('ENGINE_STOP', '停止');
    }

    // ─── 主循环 ───

    async function _run() {
      if (_running) return;
      _running = true;

      while (stateManager.state.enabled && !stateManager.state.paused && !_navPending && !_aborted) {
        const durMin = configManager.get('durationMin');
        if (durMin > 0 && stateManager.state.startTime) {
          const elapsed = (Date.now() - stateManager.state.startTime - stateManager.state.pausedTime) / 60000;
          if (elapsed >= durMin) {
            traceManager.emit('LIFECYCLE', 'browseEngine', 'DURATION_LIMIT_REACHED', { limitMin: durMin, elapsedMin: elapsed.toFixed(1) });
            log.info('DURATION_LIMIT', `运行 ${durMin} 分钟，自动停止`); stop(); return;
          }
        }

        _heartbeat();

        try {
          const page = PageRouter.getCurrentPage();
          log.debug('PAGE_DETECTED', '页面:', page.type, page.group);

          // 固定帖子模式：优先处理跳转
          if (configManager.get('browseMode') === 'pinned') {
            const urls = _getPinnedUrls();
            if (urls.length > 0) {
              // 检查当前页面是否是固定帖子之一
              const currentUrl = location.href;
              const isPinnedTopic = urls.some(url => currentUrl.includes(url) || url.includes(currentUrl));

              if (!isPinnedTopic) {
                // 当前不是固定帖子，跳转到第一个
                if (_pinnedIndex >= urls.length) _pinnedIndex = 0;
                const target = urls[_pinnedIndex];
                log.info('PINNED_NAV', `📌 固定帖子模式，跳转到 [${_pinnedIndex + 1}/${urls.length}] ${target}`);
                traceManager.emit('NAV', 'browseEngine', 'NAV_PINNED', { index: _pinnedIndex, total: urls.length, target });
                await Utils.rangeDelay(500, 1000);
                _navigatePinnedUrl(target, 'pinned-1');
                return;
              }

              // 当前是固定帖子，进入帖子处理
              if (page.group === PageRouter.GROUP.TOPIC) {
                await _handleTopic(page);
              } else {
                // 在列表页但匹配到固定帖子 URL（不太可能，但处理一下）
                await Utils.rangeDelay(1000, 2000);
                _navigatePinnedUrl(urls[_pinnedIndex], 'pinned-2', false);
                return;
              }
              continue;
            }
            log.warn('PINNED_NO_URL', '📌 固定帖子模式但未配置 URL，回退随机模式');
          }

          // 非固定帖子模式的正常流程
          if (page.group === PageRouter.GROUP.TOPIC) {
            await _handleTopic(page);
          } else if (page.group === PageRouter.GROUP.BROWSABLE) {
            await _handleList(page);
          } else {
            log.info('REDIRECT_LIST', `${page.display.icon} ${page.display.label}，跳转列表`);
            await Utils.jitteredDelay(2000);
            if (stateManager.state.enabled && !stateManager.state.paused) _goToList();
            return;
          }
        } catch (e) {
          traceManager.emit('ERROR', 'browseEngine', 'RUNTIME_ERROR', { message: e.message, stack: e.stack?.split('\n')?.slice(0,3)?.join(' ← ') });
          errorManager.record('browse', e.message, e.stack);
          const action = navigateManager.recordFailure();
          if (action === 'skip') { _goToList(); return; }
          await Utils.rangeDelay(3000, 6000);
        }
      }

      _running = false;
    }

    // ─── 列表页处理 ───

    async function _handleList(page) {
      log.info('LIST_ENTER', `${page.display.icon} 处理${page.display.label}`);
      traceManager.emit('ROUTE', 'browseEngine', 'LIST_ENTER', { pageType: page.type, filter: configManager.get('postFilter') });
      statsManager.recordPageView();

      // 固定帖子模式：导航到当前索引的固定 URL
      if (configManager.get('browseMode') === 'pinned') {
        const urls = _getPinnedUrls();
        if (urls.length > 0) {
          if (_pinnedIndex >= urls.length) _pinnedIndex = 0;
          const target = urls[_pinnedIndex];
          log.info('PINNED_NAV', `📌 固定帖子模式，导航到 [${_pinnedIndex + 1}/${urls.length}] ${target}`);
          traceManager.emit('NAV', 'browseEngine', 'NAV_PINNED', { index: _pinnedIndex, total: urls.length, target });
          await Utils.rangeDelay(500, 1000);
          _navigatePinnedUrl(target, 'pinned-3');
          return;
        }
        log.warn('PINNED_NO_URL', '📌 固定帖子模式但未配置 URL，回退随机模式');
        traceManager.emit('NAV', 'browseEngine', 'NAV_EMPTY', { reason: 'pinned_no_url' });
      }

      // 检查当前页面是否匹配模式，不匹配则先导航
      const filter = configManager.get('postFilter');
      const filterPathMap = { latest: '/latest', new: '/new', hot: '/hot', unread: '/unseen' };
      const expectPath = filterPathMap[filter] || '/latest';
      const curPath = location.pathname.replace(/\/more$/, '');
      const isWrongLatestList = filter === 'latest' && ['/new', '/hot', '/unseen'].some(path => curPath === path || curPath.startsWith(path + '/'));
      const isWrongFilteredList = filter !== 'latest' && !curPath.startsWith(expectPath);
      if (isWrongLatestList || isWrongFilteredList) {
        log.info('FILTER_MISMATCH', `📋 当前 ${curPath} ≠ 模式 ${filter}(${expectPath})，导航中...`);
        traceManager.emit('NAV', 'browseEngine', 'FILTER_MISMATCH', { currentPath: curPath, expectedPath: expectPath, filter });
        _goToList();
        return;
      }

      await Utils.rangeDelay(1000, 2000);

      const pick = navigateManager.getNext();
      if (!pick) {
        // getNext 返回 null 表示所有帖子已浏览（引擎已停止）
        traceManager.emit('NAV', 'browseEngine', 'NAV_EMPTY', { reason: 'all_viewed', filter: configManager.get('postFilter') });
        log.info('ALL_VIEWED', '所有话题已浏览，尝试滚动加载更多');
        // 多次滚动尝试加载
        for (let i = 0; i < 3; i++) {
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
          await Utils.rangeDelay(2000, 3000);
          const retryPick = navigateManager.getNext();
          if (retryPick) {
            log.info('SCROLL_LOAD_FOUND', `滚动后发现新话题 ${retryPick.id}: ${retryPick.title}`);
            navigateManager.resetRetry();
            Utils.safeScrollIntoView(retryPick.el);
            await Utils.rangeDelay(500, 1000);
            retryPick.link.removeAttribute('target');
            _startNavWatch('scroll-retry');
            retryPick.link.click();
            return;
          }
          log.debug('SCROLL_LOAD_TRY', `滚动尝试 ${i + 1}/3 未发现新话题`);
        }
        // 3次都没有 → 停止引擎
        log.info('SCROLL_LOAD_EMPTY', '无新话题，停止引擎');
        navigateManager.resetQueue();
        if (stateManager.state.enabled && !stateManager.state.paused) browseEngine.stop();
        return;
      }

      log.info('TOPIC_ENTER', `进入话题 ${pick.id}: ${pick.title}`);
      traceManager.emit('NAV', 'browseEngine', configManager.get('browseMode') === 'sequential' ? 'NAV_SEQUENTIAL' : 'NAV_RANDOM', { topicId: pick.id, title: pick.title, href: pick.href, mode: configManager.get('browseMode') });
      navigateManager.resetRetry();

      Utils.safeScrollIntoView(pick.el);
      await Utils.rangeDelay(500, 1000);

      // CORE FIX: never use .click(), remove target, simulate Discourse click
      pick.link.removeAttribute('target');
      // 通过模拟点击让 Discourse 路由器处理导航（保持已读状态提交）
      log.debug('TOPIC_CLICK', `模拟点击帖子: ${pick.title}`);
      _startNavWatch('list-topic');
      pick.link.click();
    }

    // ─── 帖子页处理 ───

    async function _handleTopic(page) {
      const topicId = page.id;

      // Cloudflare 挑战：等待自动完成（不跳转）
      const cfCheck = navigateManager.detectErrorPage();
      if (cfCheck.type === 'cloudflare_wait') {
        log.info('TOPIC_CF_WAIT', `⏳ Cloudflare 挑战中，等待...`);
        await PageRouter.waitForPage(['.topic-post', '.topic-body', '.post-stream', '#toggle-current-user'], 15000, () => _aborted);
        // 重新检测页面
        const newPage = PageRouter.getCurrentPage();
        if (newPage.type !== 'topic') {
          log.warn('TOPIC_CF_REDIRECT', 'Cloudflare 后页面变化，重新处理');
          return;
        }
      }

      // 错误页检测
      const error = navigateManager.detectErrorPage();
      if (error.isError) {
        traceManager.emit('ERROR', 'browseEngine', 'ERROR_PAGE', { topicId, errorType: error.type, url: page.url });
        log.warn('ERROR_PAGE', `⚠️ 错误页面 (${error.type}): ${page.url}`);
        statsManager.recordError();
        if (topicId) navigateManager.markFailed(topicId);
        await Utils.rangeDelay(500, 1000);
        _safeHistoryBack('/latest');
        return;
      }

      // 等待帖子内容加载完成（DOM 稳定）
      const topicLoaded = await PageRouter.waitForPage(['.topic-post', '.topic-body', '.post-stream', 'article[id^="post_"]'], 8000, () => _aborted);
      if (!topicLoaded) {
        log.warn('TOPIC_LOAD_TIMEOUT', `帖子 #${topicId} 内容加载超时`);
      }

      // 检测"返回"按钮（仅未读模式）
      // Linux.do 没有原生返回按钮，已读帖子直接导航回列表
      if (configManager.get('postFilter') === 'unread') {
        if (topicId && stateManager.history.has(topicId)) {
          traceManager.emit('ROUTE', 'browseEngine', 'TOPIC_ALREADY_READ', { topicId, historyCount: stateManager.history.getVisitCount(topicId) });
          log.info('TOPIC_ALREADY_READ', `已读帖子 #${topicId}，返回列表`);
          statsManager.recordSkip();
          navigateManager.markSuccess(topicId);  // 标记已读，防止下次重复选中
          _goToList();
          return;
        }
      }

      // 已读判断：必须在 markSuccess 之前，否则 markSuccess 会将帖子加入 history 导致永远为 true
      const wasAlreadyVisited = topicId ? stateManager.history.has(topicId) : false;
      if (wasAlreadyVisited) {
        log.debug('TOPIC_VISITED', `帖子 #${topicId} 已在历史记录中，视为已读`);
      }

      if (topicId) navigateManager.markSuccess(topicId);

      const topicTitle = page.title || document.querySelector('h1.header-title, .title-wrapper h1')?.textContent?.trim() || '';
      statsManager.recordTopicVisit(topicId, topicTitle);

      // 追踪：帖子进入
      traceManager.startTopic(topicId, topicTitle, configManager.get('browseMode'));

      // 设置页面开始时间
      stateManager.state.pageStartTime = Date.now();
      stateManager.state.lastPageUrl = location.href;
      log.debug('TOPIC_READ_START', `开始阅读: ${topicTitle}`);

      await Utils.jitteredDelay(500);

      const readStartTime = Date.now();
      const postDurationSec = configManager.get('postDurationSec');

      // 阅读时间控制已移入 simulateReading 内部
      const { timedOut: _timedOut } = await simulateReading(postDurationSec);

      // 参考信息：检查蓝点状态（仅记录，不影响流程）
      let blueDotPresent = false;
      if (topicId && !_timedOut && !_aborted) {
        const unreadBadge = document.querySelector('.badge-notification.unread-posts, .topic-status--unread');
        blueDotPresent = !!unreadBadge;
        if (blueDotPresent) {
          log.debug('BLUE_DOT_REF', `蓝点参考：帖子 #${topicId} 仍有蓝点（仅参考）`);
        }
      }

      stateManager.state.roundCount++;
      const actualReadTime = _timedOut ? postDurationSec * 1000 : (Date.now() - readStartTime);
      const exitReason = _timedOut ? 'timeout' : (_aborted ? 'aborted' : 'completed');
      traceManager.endTopic(topicId, exitReason, { readTimeMs: actualReadTime, roundCount: stateManager.state.roundCount, wasAlreadyVisited, blueDotPresent });
      log.info('TOPIC_EXIT', `帖子阅读结束`, { topicId, duration: `${(actualReadTime/1000).toFixed(1)}s`, reason: exitReason, visited: wasAlreadyVisited, blueDot: blueDotPresent ? '有' : '无' });

      // 完成阅读后始终记录统计（不依赖蓝点）
      if (!_aborted && stateManager.state.enabled) {
        statsManager.recordReadTime(actualReadTime);
        statsManager.recordTopicComplete();
      }

      // Per-reply liking now handled inside simulateReading via tryLikePost()

      // 休息检查
      const intCfg = configManager.getIntensityCfg();
      if (stateManager.state.roundCount % intCfg.topicsPerRound === 0) {
        log.info('REST_START', `☕ 第 ${stateManager.state.roundCount} 个话题后休息`);
        traceManager.emit('LIFECYCLE', 'browseEngine', 'REST_START', { roundCount: stateManager.state.roundCount, topicsPerRound: intCfg.topicsPerRound });
        await Utils.rangeDelay(intCfg.restMin, intCfg.restMax);
      }

      if (!stateManager.state.enabled || stateManager.state.paused) return;

      // 固定帖子模式：阅读完毕后跳转下一帖或停止
      if (configManager.get('browseMode') === 'pinned') {
        const urls = _getPinnedUrls();
        _pinnedIndex++;
        if (_pinnedIndex < urls.length) {
          log.info('PINNED_NEXT', `📌 下一固定帖子 [${_pinnedIndex + 1}/${urls.length}]`);
          traceManager.emit('NAV', 'browseEngine', 'PINNED_NEXT', { index: _pinnedIndex, total: urls.length, target: urls[_pinnedIndex] });
          await Utils.rangeDelay(1000, 2000);
          _navigatePinnedUrl(urls[_pinnedIndex], 'pinned-4', false);
          return;
        }
        // 全部读完
        log.info('PINNED_DONE', '📌 固定帖子全部阅读完毕');
        traceManager.emit('LIFECYCLE', 'browseEngine', 'PINNED_DONE', { totalPinned: urls.length });
        stop();
        return;
      }

      // 自动下一帖
      if (configManager.get('autoNext')) {
        _navigateAfterTopic();
        return;
      }

      await Utils.rangeDelay(800, 1500);
      _goToList();
    }

    /**
     * 浏览完帖子后的导航（三级 fallback）
     * 1. prev/next 按钮 → 2. 返回列表重算
     */
    function _navigateAfterTopic() {
      _navPending = true;  // 立即阻止 while 循环
      const adjacent = navigateManager.getNextFromTopic();
      if (adjacent) {
        traceManager.emit('NAV', 'browseEngine', adjacent.direction === 'next' ? 'NAV_NEXT' : 'NAV_PREV', { topicId: adjacent.id, title: adjacent.title, href: adjacent.href });
        log.info('NAV_ADJACENT', `${adjacent.direction === 'next' ? '下一帖' : '上一帖'}: ${adjacent.title || adjacent.id}`);
        _pendingNavTimer = stateManager.regTimeout(() => {
          if (_aborted) { _navPending = false; _pendingNavTimer = null; return; }
          _pendingNavTimer = null;
          const adjLink = document.querySelector(`a[href="${adjacent.href}"]`) || document.querySelector(`a[href*="t/${adjacent.id}"]`);
          if (adjLink) {
            _startNavWatch('adjacent');
            adjLink.click();
          } else {
            location.href = adjacent.href;
          }
        }, Utils.randInt(CONSTANTS.NAV_DELAY_MIN, CONSTANTS.NAV_DELAY_MAX));
        return;
      }
      log.debug('NAV_FALLBACK', '无相邻帖子，返回列表');
      traceManager.emit('NAV', 'browseEngine', 'NAV_FALLBACK', { reason: 'no_adjacent_topic' });
      _pendingNavTimer = stateManager.regTimeout(() => {
        if (_aborted) { _navPending = false; _pendingNavTimer = null; return; }
        _pendingNavTimer = null;
        _goToList();
      }, Utils.randInt(CONSTANTS.NAV_DELAY_MIN, CONSTANTS.NAV_DELAY_MAX));
    }

    // ─── 心跳 ───

    let _heartbeatStarted = false;

    function _startHeartbeat() {
      _heartbeat();
      if (_heartbeatStarted) return;  // 防止重复创建
      _heartbeatStarted = true;
      let _stuckCount = 0;
      stateManager.regInterval(() => {
        if (!stateManager.state.enabled || stateManager.state.paused) return;
        const elapsed = Date.now() - stateManager.state.heartbeatTime;
        if (elapsed > CONSTANTS.STUCK_THRESHOLD) {
          _stuckCount++;
          log.warn('STUCK_DETECT', `⚠️ 卡住检测 (${Math.round(elapsed / 1000)}s)，尝试恢复 [${_stuckCount}]`);
          traceManager.emit('STATE', 'browseEngine', 'STUCK_DETECT', { stuckSec: Math.round(elapsed/1000), stuckCount: _stuckCount, url: location.href });
          stopScroll();
          // 第二次卡住：尝试滚动
          if (_stuckCount >= 2) {
            log.warn('STUCK_RETRY', '卡住多次，尝试滚动恢复');
            traceManager.emit('STATE', 'browseEngine', 'STUCK_RETRY', { stuckCount: _stuckCount, action: 'scroll', url: location.href });
            window.scrollBy(0, 300);
          }
          // 第三次卡住：刷新页面
          if (_stuckCount >= 3) {
            log.warn('STUCK_REFRESH', '卡住过久，刷新页面');
            traceManager.emit('STATE', 'browseEngine', 'STUCK_REFRESH', { stuckCount: _stuckCount, action: 'reload', url: location.href });
            location.reload();
          }
        } else {
          _stuckCount = 0;  // 正常运行时重置计数
        }
      }, CONSTANTS.STUCK_DETECT_INTERVAL);
    }

    function _heartbeat() { stateManager.state.heartbeatTime = Date.now(); }

    return { toggle, start, pause, resume, stop, stopScroll, handleRateLimit429, _run, _startHeartbeat };
  })();

  window.addEventListener('ldab:rate-limit-429', (e) => {
    browseEngine.handleRateLimit429(e.detail || {});
  });
  if (_pendingRateLimit429) {
    setTimeout(() => browseEngine.handleRateLimit429(_pendingRateLimit429), 0);
  }

  // ═══════════════════════════════════════════════════════════
  //  § 13. 初始化入口（幂等 + 多重保障）
  // ═══════════════════════════════════════════════════════════

  const initLog = logManager.create('init');
  let _errorRedirectCount = 0;
  const MAX_ERROR_REDIRECTS = 3;

  function _isCloudflareChallenge(bodyText) {
    return document.querySelector('#challenge-form, .cf-browser-verification') ||
      /Just a moment|Checking your browser|Verify you are human|Checking if the site connection is secure/.test(bodyText);
  }

  function _handleCloudflareInit() {
    _cloudflareRetryCount++;
    if (_cloudflareRetryCount > CONSTANTS.MAX_CLOUDFLARE_RETRY) {
      initLog.error('CLOUDFLARE_LIMIT', `⚠️ Cloudflare 重试 ${_cloudflareRetryCount} 次超限，真正停止`);
      _cloudflareRetryCount = 0;
      configManager.set('running', false);
      configManager.set('paused', false);
      try { browseEngine.stop(); } catch {}
      return;
    }
    initLog.info('CLOUDFLARE_WAIT', `⏳ Cloudflare 挑战中 (${_cloudflareRetryCount}/${CONSTANTS.MAX_CLOUDFLARE_RETRY})，等待 5 秒...`);
    setTimeout(() => {
      stateManager.state.inited = false;
      initLog.info('CLOUDFLARE_RETRY', '🔄 Cloudflare 等待结束，重新初始化');
      safeInit();
    }, 5000);
  }

  function _isInitErrorPage(bodyText) {
    const _errorSels = ['.page-404', '.error-page-404', '.topic-error', '.page-not-found', '#main .page-404'];
    const _foundErrSel = _errorSels.find(s => document.querySelector(s));
    return _foundErrSel && /页面不存在|Page Not Found|找不到|404|topic not found|已删除|不存在|该话题已被删除/.test(bodyText);
  }

  function _handleInitErrorPage() {
    _errorRedirectCount++;
    if (_errorRedirectCount > MAX_ERROR_REDIRECTS) {
      initLog.warn('ERROR_REDIRECT_LIMIT', `⚠️ 已连续跳转 ${_errorRedirectCount} 次，停止跳转避免死循环`);
      _errorRedirectCount = 0;
      return;
    }
    initLog.warn('ERROR_PAGE_INIT', `⚠️ 检测到错误页面（第 ${_errorRedirectCount} 次），返回首页`);
    // 优先点 Logo（真实选择器：#site-logo 的父级 <a>）
    const errLogo = document.querySelector('#site-logo');
    if (errLogo) { const a = errLogo.closest('a') || errLogo; a.click(); return; }
    // Fallback: 直接导航
    location.href = '/latest';
  }

  function _applyForceStopFromUrl() {
    const urlParams = new URLSearchParams(location.search);
    if (!urlParams.has('stop')) return;
    // 必须调用 stop() 来设置 _aborted=true，否则运行中的 while 循环不会中断
    if (typeof browseEngine !== 'undefined' && typeof browseEngine.stop === 'function') {
      browseEngine.stop();
    }
    configManager.set('running', false);
    configManager.set('paused', false);
    initLog.info('FORCE_STOP', 'URL ?stop 参数，强制停止自动浏览');
  }

  function _setupTabHeartbeat() {
    if (_otherTabActive()) {
      _isSilent = true;
      initLog.info('MULTI_TAB_SILENT', '检测到其他标签页正在运行，本标签页静默');
      return false;
    }
    _writeHB();
    stateManager.regInterval(_writeHB, CONSTANTS.HB_INTERVAL);
    return true;
  }

  function _registerSilentTabRecovery() {
    // 定期检测其他标签页是否关闭
    stateManager.regInterval(() => {
      if (_isSilent && !_otherTabActive()) {
        _isSilent = false;
        initLog.info('MULTI_TAB_RESUME', '其他标签页已关闭，本标签页恢复活跃');
        safeInit();
      }
    }, 10000);
  }

  function _restoreSavedRunState() {
    // 恢复运行状态
    const wasRunning = configManager.get('running');
    const wasPaused = configManager.get('paused');
    const savedVersion = configManager.get('_savedVersion');

    // 版本升级时清除旧运行状态，避免升级后自动恢复进入异常循环
    if (wasRunning && savedVersion && savedVersion !== CONSTANTS.VERSION) {
      initLog.info('VERSION_MISMATCH', `版本升级 ${savedVersion} → ${CONSTANTS.VERSION}，清除旧运行状态`);
      configManager.set('running', false);
      configManager.set('paused', false);
      configManager.set('_startTime', null);
      configManager.set('_pausedTime', 0);
    }

    // 恢复会话开始时间（跨页面刷新保持运行时长）
    const persistedStart = configManager.get('_startTime');
    const persistedPaused = configManager.get('_pausedTime') || 0;

    // 保存当前版本号（供下次启动时检测版本变更）
    configManager.set('_savedVersion', CONSTANTS.VERSION);

    if (wasRunning && !wasPaused && !(savedVersion && savedVersion !== CONSTANTS.VERSION)) {
      initLog.info('STATE_RESTORE', '检测到上次运行状态，3s 后恢复');
      if (persistedStart) {
        stateManager.state.startTime = persistedStart;
        stateManager.state.pausedTime = persistedPaused;
      }
      stateManager.regTimeout(() => {
        // start() 会重置 startTime，这里用 resume 逻辑避免重置
        stateManager.state.enabled = true;
        stateManager.state.paused = false;
        if (!stateManager.state.startTime && persistedStart) {
          stateManager.state.startTime = persistedStart;
          stateManager.state.pausedTime = persistedPaused;
        }
        configManager.set('running', true);
        configManager.set('paused', false);
        uiManager.refresh();
        initLog.info('ENGINE_RESTORE', '▶ 恢复自动浏览');
        navigateManager.refreshSnapshot();
        browseEngine._startHeartbeat?.();
        // 直接触发 _run（不经过 start() 避免重置 startTime）
        browseEngine._run?.();
      }, CONSTANTS.RESUME_DELAY);
    } else if (wasRunning && wasPaused) {
      initLog.info('PAUSE_RESTORE', '检测到暂停状态，等待手动恢复');
      stateManager.state.enabled = true;
      stateManager.state.paused = true;
      if (persistedStart) {
        stateManager.state.startTime = persistedStart;
        stateManager.state.pausedTime = persistedPaused;
      }
      uiManager.refresh();
    }
  }

  function safeInit() {
    if (stateManager.state.inited) return;
    if (!document.body) return;

    // 错误页检测：404/删除/权限页面（Cloudflare 挑战不跳转，等待自动解决）
    const _bodyText = document.body?.innerText || '';

    // Cloudflare 挑战：不跳转，等待挑战自动完成（通常 3-5 秒）
    if (_isCloudflareChallenge(_bodyText)) {
      _handleCloudflareInit();
      return;
    }

    // 404 / 错误页：跳转（带防循环计数器）
    if (_isInitErrorPage(_bodyText)) {
      _handleInitErrorPage();
      return;
    }

    // 非错误页，重置计数器
    _errorRedirectCount = 0;
    _cloudflareRetryCount = 0;

    if (!Utils.isLoggedIn()) return;

    // URL 参数强制停止（调试用）
    _applyForceStopFromUrl();

    // 多标签页检测：其他标签页正在运行则静默
    if (!_setupTabHeartbeat()) return;

    stateManager.state.inited = true;
    initLog.info('INIT', `v${CONSTANTS.VERSION} 初始化`);
    if (BrowserCompat.isSafari) initLog.info('SAFARI_DETECTED', '检测到 Safari 环境，启用兼容模式');
    if (BrowserCompat.isIOS) initLog.info('IOS_DETECTED', '检测到 iOS 设备');

    _registerSilentTabRecovery();

    // 根据配置设置日志级别
    if (configManager.get('debugMode')) {
      logManager.setLevel(logManager.LEVEL.DEBUG);
      initLog.info('DEBUG_INIT', 'DEBUG 模式已开启');
    }

    configManager.validate();

    // 启动时清理超过 100 天的旧历史记录（匹配 Connect 百日滚动窗口）
    stateManager.history.cleanupOldRecords();
    stateManager.history.save();

    try {
      uiManager.mount();
      _startUrlWatcher();
      _startAliveGuard();

      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('打开/关闭面板', () => {
          const el = document.getElementById(PANEL_ID);
          if (el) el.style.display = el.style.display === 'none' ? 'block' : 'none';
        });
      }

      _restoreSavedRunState();
    } catch (e) {
      errorManager.record('init', e.message, e.stack);
      stateManager.state.inited = false;
    }
  }

  /** URL 变化监听（SPA） */
  function _startUrlWatcher() {
    if (window.__LDAB_HISTORY_PATCHED__) return;
    window.__LDAB_HISTORY_PATCHED__ = true;
    const origPush = history.pushState, origReplace = history.replaceState;
    history.pushState = function (...args) { origPush.apply(this, args); _onRouteChange(); };
    history.replaceState = function (...args) { origReplace.apply(this, args); _onRouteChange(); };
    window.addEventListener('popstate', _onRouteChange);

    let last = location.href;
    stateManager.regInterval(() => {
      if (location.href !== last) { last = location.href; _onRouteChange(); }
    }, CONSTANTS.URL_WATCH_INTERVAL);
  }

  let _lastTopicId = null;  // 追踪当前帖子 ID，避免同帖内楼层跳转重置计时器

  function _onRouteChange() {
    initLog.debug('ROUTE_CHANGE', '路由变化:', location.pathname);
    PageRouter.clearCache();
    domCache.invalidate();

    // 路由变化时设置页面开始时间（仅帖子 ID 真正变化时才重置）
    const page = PageRouter.getCurrentPage();
    if (page.type === 'topic') {
      const topicId = page.id;
      if (topicId !== _lastTopicId) {
        // 真正进入了不同的帖子
        stateManager.state.pageStartTime = Date.now();
        _lastTopicId = topicId;
        initLog.debug('TOPIC_TIMER_START', '进入帖子，开始计时');
      }
      // 同帖内楼层跳转（/t/topic/123 → /t/topic/123/2）不重置计时器
    } else {
      stateManager.state.pageStartTime = 0;
      _lastTopicId = null;
    }

    stateManager.regTimeout(() => {
      uiManager.ensureAlive();
      uiManager.refresh();
    }, CONSTANTS.ROUTE_CHANGE_DELAY);
  }

  /** 面板存活守护 */
  function _startAliveGuard() {
    stateManager.regInterval(() => uiManager.ensureAlive(), CONSTANTS.ALIVE_GUARD_INTERVAL);
  }

  // 页面卸载前保存所有脏数据 + 清理心跳
  window.addEventListener('beforeunload', () => {
    // 保存所有脏数据
    stateManager.history.save();
    statsManager.forceSave();

    // 清理本标签页的心跳，防止已关闭标签页阻塞新标签页
    try {
      const raw = localStorage.getItem(CONSTANTS.HB_KEY);
      if (raw && JSON.parse(raw).id === TAB_ID) localStorage.removeItem(CONSTANTS.HB_KEY);
    } catch {}

    // 清理所有定时器（防止内存泄漏）
    stateManager.clearAllTimers();

    // 取消动画帧 + 清理定时器（防止内存泄漏）
    // 注意：不要在脚本触发的导航中调 stop()，否则 running 状态被清除，新页面无法恢复
    if (typeof browseEngine !== 'undefined') {
      browseEngine.stopScroll?.();
    }
  });

  // ─── 多重初始化策略（兼容 Safari） ───

  document.addEventListener('DOMContentLoaded', () => safeInit());
  window.addEventListener('load', () => safeInit());

  const _mo = new MutationObserver(() => {
    if (document.body) { _mo.disconnect(); safeInit(); }
  });
  _mo.observe(document.documentElement, { childList: true });

  // Safari 可能需要更长延迟
  setTimeout(safeInit, 2000);
  setTimeout(safeInit, 5000);

  // 使用 requestIdleCallback（Safari 降级为 setTimeout）
  BrowserCompat.requestIdle(() => safeInit());

})();
