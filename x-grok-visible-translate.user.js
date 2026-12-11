// ==UserScript==
// @name         X Grok Visible Translator (Native First)
// @name:zh-TW   X Grok 自動繁中翻譯（原生優先）
// @name:zh-CN   X Grok 自动中文翻译（原生优先）
// @name:ja      X Grok 自動翻訳（ネイティブ優先）
// @name:ko      X Grok 자동 번역 (기본 번역 우선)
// @namespace    ben/x-grok-visible-translator
// @version      1.2.5
// @description  Translates visible posts into X's interface language, preferring X's native control.
// @description:zh-TW 僅翻譯可視貼文；目標語言跟隨 X 介面語言，優先使用 X 原生翻譯。
// @description:zh-CN 仅翻译可见帖子；目标语言跟随 X 界面语言，优先使用 X 原生翻译。
// @description:ja 可視ポストのみを X の表示言語へ翻訳し、X の標準翻訳を優先します。
// @description:ko 보이는 게시물만 X 표시 언어로 번역하며, X 기본 번역을 우선 사용합니다.
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_xmlhttpRequest
// @connect      translate.googleapis.com
// @run-at       document-start
// @license      MIT
// @homepageURL  https://github.com/llpgf/x-grok-visible-translate
// @downloadURL  https://raw.githubusercontent.com/llpgf/x-grok-visible-translate/main/x-grok-visible-translate.user.js
// @updateURL    https://raw.githubusercontent.com/llpgf/x-grok-visible-translate/main/x-grok-visible-translate.user.js
// ==/UserScript==

(() => {
  'use strict';

  // The small queue is intentional: this is an undocumented X endpoint.
  const SETTINGS = { minChars: 10, maxConcurrent: 1, cacheTtlMs: 24 * 60 * 60 * 1000 };
  const API_URL = 'https://api.x.com/2/grok/translation.json';
  const FALLBACK_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  const CACHE_KEY = 'x-grok-visible-translate-cache-v1';
  const UI_LABELS = {
    en: { original: 'Show original', translate: 'Show translation', loading: 'Translating…' },
    'zh-tw': { original: '顯示原文', translate: '顯示翻譯', loading: '翻譯中…' },
    'zh-cn': { original: '显示原文', translate: '显示翻译', loading: '翻译中…' },
    ja: { original: '原文を表示', translate: '翻訳を表示', loading: '翻訳中…' },
    ko: { original: '원문 보기', translate: '번역 보기', loading: '번역 중…' },
  };
  const state = {
    headers: {}, queue: [], active: new Map(), jobs: new Map(), cache: new Map(), observed: new WeakSet(),
    versions: new WeakMap(), signatures: new WeakMap(), retries: new WeakMap(), scanQueued: false, scanRoots: new Set(), cooldownUntil: 0,
    debug: { seen: 0, queued: 0, done: 0, error: 0, noId: 0, skipNative: 0, skipLang: 0, last: '' },
  };

  const idle = window.requestIdleCallback ? (fn) => window.requestIdleCallback(fn, { timeout: 500 }) : (fn) => setTimeout(fn, 200);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function targetLang() {
    const locale = (document.documentElement.lang || 'zh-TW').toLowerCase();
    if (locale === 'zh-hant' || locale.startsWith('zh-hant-')) return 'zh-TW';
    if (locale === 'zh-hans' || locale.startsWith('zh-hans-')) return 'zh-CN';
    return locale;
  }

  function uiLabels() {
    const locale = document.documentElement.lang.toLowerCase();
    if (locale === 'zh-hant' || locale.startsWith('zh-hant-')) return UI_LABELS['zh-tw'];
    if (locale === 'zh-hans' || locale.startsWith('zh-hans-')) return UI_LABELS['zh-cn'];
    return UI_LABELS[locale] || UI_LABELS[locale.split('-')[0]] || UI_LABELS.en;
  }

  function loadCache() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(CACHE_KEY) || '{}');
      const now = Date.now();
      Object.entries(saved).forEach(([id, item]) => {
        if (item && item.at > now - SETTINGS.cacheTtlMs && typeof item.text === 'string') state.cache.set(id, item);
      });
    } catch { /* malformed cache is disposable */ }
  }

  function saveCache() {
    const entries = [...state.cache.entries()].slice(-250);
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries))); } catch { /* cache is optional */ }
  }

  function captureHeaders(headers) {
    if (!headers) return;
    const list = headers instanceof Headers ? [...headers.entries()] : Array.isArray(headers) ? headers : Object.entries(headers);
    for (const [rawName, rawValue] of list) {
      const name = String(rawName).toLowerCase();
      if (['authorization', 'x-csrf-token', 'x-twitter-active-user', 'x-twitter-auth-type'].includes(name) && rawValue) {
        state.headers[name] = String(rawValue);
      }
    }
  }

  // Observe normal X traffic only; do not alter it or log any credentials.
  const originalFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (/api\.x\.com|twitter\.com\/i\/api/.test(url)) {
      captureHeaders(input instanceof Request ? input.headers : null);
      captureHeaders(init?.headers);
    }
    return originalFetch.apply(this, arguments);
  };

  const open = XMLHttpRequest.prototype.open;
  const setHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__xTranslateUrl = String(url); this.__xTranslateHeaders = {}; return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    this.__xTranslateHeaders[String(name).toLowerCase()] = String(value); return setHeader.apply(this, arguments);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (/api\.x\.com|twitter\.com\/i\/api/.test(this.__xTranslateUrl || '')) captureHeaders(this.__xTranslateHeaders);
    return send.apply(this, arguments);
  };

  function tweetIdFor(textNode) {
    const article = textNode.closest('article');
    // Quoted posts live in a nested link card with their own status link;
    // the article's first status link belongs to the outer post.
    const card = textNode.closest('[role="link"]');
    const scope = card && article && card !== article && article.contains(card) ? card : article;
    const match = scope?.querySelector('time')?.closest('a[href*="/status/"]')?.getAttribute('href')?.match(/\/status\/(\d+)/)
      || scope?.querySelector('a[href*="/status/"]')?.getAttribute('href')?.match(/\/status\/(\d+)/);
    if (match) return (textNode.dataset.xGrokTweetId = match[1]);
    // Last-resort compatibility path; X changes this private React shape often.
    for (let node = textNode, depth = 0; node && depth++ < 8; node = node.parentElement) {
      const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'));
      let fiber = key && node[key];
      for (let hops = 0; fiber && hops++ < 12; fiber = fiber.return) {
        const tweet = fiber.memoizedProps?.tweet;
        const id = tweet?.rest_id || tweet?.id_str;
        if (id) return (textNode.dataset.xGrokTweetId = id);
      }
    }
    return null;
  }

  function meaningfulText(text) {
    return text.replace(/https?:\/\/\S+|@\w+|[#\s_\p{Extended_Pictographic}]/gu, '').trim();
  }

  function hasNativeTranslation(article) {
    const originals = new Set(Object.values(UI_LABELS).map((labels) => labels.original));
    return [...(article?.querySelectorAll('button, [role="button"], span') || [])].some((node) => originals.has((node.getAttribute('aria-label') || node.textContent || '').trim()));
  }

  function shouldTranslate(node) {
    const article = node.closest('article');
    const text = meaningfulText(node.textContent || '');
    if (!article || node.dataset.xGrokState || text.length < SETTINGS.minChars) return false;
    if (hasNativeTranslation(article)) { state.debug.skipNative++; return false; }
    const targetBase = targetLang().split('-')[0];
    const language = (node.lang || '').toLowerCase();
    if (language === targetBase || language.startsWith(`${targetBase}-`)) { state.debug.skipLang++; return false; }
    // X sometimes omits lang; skip clearly Chinese text without guessing Japanese/Korean as Chinese.
    const han = (text.match(/\p{Script=Han}/gu) || []).length;
    return !(targetBase === 'zh' && han / Math.max(text.length, 1) > 0.7);
  }

  function parseTranslation(raw) {
    let text = '';
    for (const line of raw.trim().split('\n')) {
      try {
        const json = JSON.parse(line);
        text += json.result?.text || json.translated_text || json.text || '';
      } catch { /* streaming framing can contain non-JSON lines */ }
    }
    return text.trim() || null;
  }

  function csrfCookie() {
    return document.cookie.match(/(?:^|; )ct0=([^;]*)/)?.[1] || '';
  }

  async function translateFallback(text, signal) {
    // X gives many replies no native translate control at all, and the Grok
    // endpoint intermittently rejects requests; a text fallback keeps those
    // replies translated instead of stranded in the original language.
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang())}&dt=t`;
    const body = new URLSearchParams({ q: text }).toString();
    // Page-context fetch is blocked by X's CSP for this host; the userscript
    // request API is not.
    const raw = await new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({ method: 'POST', url, data: body,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          onload: (res) => (res.status >= 200 && res.status < 300 ? resolve(res.responseText) : reject(new Error(`Fallback translation HTTP ${res.status}`))),
          onerror: () => reject(new Error('Fallback translation network error')),
          ontimeout: () => reject(new Error('Fallback translation timeout')), timeout: 15000 });
      } else {
        fetch(url, { method: 'POST', signal, body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
          .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`Fallback translation HTTP ${res.status}`))))
          .then(resolve, reject);
      }
    });
    const data = JSON.parse(raw);
    const translated = (data?.[0] || []).map((segment) => segment?.[0] || '').join('').trim();
    if (!translated) throw new Error('Fallback translation empty');
    return translated;
  }

  async function translate(id, signal, sourceText) {
    const cacheId = `${targetLang()}:${id}`;
    const cached = state.cache.get(cacheId);
    if (cached && cached.at > Date.now() - SETTINGS.cacheTtlMs) return cached.text;
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = {
        authorization: state.headers.authorization || `Bearer ${decodeURIComponent(FALLBACK_BEARER)}`,
        'content-type': 'text/plain;charset=UTF-8', 'x-csrf-token': state.headers['x-csrf-token'] || csrfCookie(),
        'x-twitter-active-user': 'yes', 'x-twitter-client-language': targetLang(),
        ...state.headers,
      };
      const response = await fetch(API_URL, { method: 'POST', credentials: 'include', headers, signal,
        body: JSON.stringify({ content_type: 'POST', id, dst_lang: targetLang() }) });
      const raw = await response.text();
      if (response.ok) {
        const text = parseTranslation(raw);
        if (text) { state.cache.set(cacheId, { text, at: Date.now() }); saveCache(); return text; }
      }
      // Captured headers go stale (csrf rotation etc.); drop them and retry once with the fallback set.
      if ([401, 403].includes(response.status) && attempt === 0) { state.headers = {}; continue; }
      break; // any other failure goes straight to the text fallback below
    }
    if (sourceText) {
      const text = await translateFallback(sourceText, signal);
      state.cache.set(cacheId, { text, at: Date.now() }); saveCache(); return text;
    }
    throw new Error('X translation failed');
  }

  function wrapperFor(node) { return node.parentElement?.querySelector(':scope > .x-grok-translation'); }

  function showLoading(node) {
    let box;
    const timer = setTimeout(() => {
      if (node.dataset.xGrokState !== 'pending') return;
      box = document.createElement('small'); box.className = 'x-grok-translation'; box.textContent = uiLabels().loading;
      node.insertAdjacentElement('afterend', box);
    }, 150);
    return () => { clearTimeout(timer); box?.remove(); };
  }

  function render(node, translated) {
    // Deliberately replace the original in the existing X text node: no second translation block.
    if (!state.versions.has(node)) state.versions.set(node, { original: node.textContent || '', originalLang: node.lang, translated, showingOriginal: false });
    wrapperFor(node)?.remove();
    node.replaceChildren(document.createTextNode(translated));
    node.lang = targetLang();
    addPostToggle(node);
  }

  function pump() {
    if (state.cooldownUntil > Date.now()) { setTimeout(pump, state.cooldownUntil - Date.now()); return; }
    while (state.active.size < SETTINGS.maxConcurrent && state.queue.length) {
      const job = state.queue.shift();
      if (job.cancelled || !job.nodes.size) { state.jobs.delete(job.id); continue; }
      job.started = true; state.active.set(job.id, job);
      translate(job.id, job.controller.signal, job.text).then((text) => {
        if (!job.cancelled) for (const node of job.nodes) if (node.isConnected) { render(node, text); node.dataset.xGrokState = 'done'; state.debug.done++; }
      }).catch((error) => {
        if (job.cancelled || error.name === 'AbortError') return;
        state.debug.error++; state.debug.last = String(error.message || error).slice(0, 80);
        for (const node of job.nodes) {
          if (!node.isConnected) continue;
          node.dataset.xGrokState = 'error';
          const tries = (state.retries.get(node) || 0) + 1;
          state.retries.set(node, tries);
          if (tries <= 3) setTimeout(() => { if (node.isConnected) { delete node.dataset.xGrokState; check(node); } }, 2_000 * tries);
        }
      }).finally(() => {
        for (const stop of job.stopLoading.values()) stop();
        state.active.delete(job.id); state.jobs.delete(job.id); pump();
      });
    }
  }

  function enqueue(node) {
    if (!shouldTranslate(node)) return;
    const id = tweetIdFor(node);
    if (!id) { state.debug.noId++; return; }
    state.debug.queued++;
    node.dataset.xGrokState = 'pending';
    let job = state.jobs.get(id);
    if (job) {
      job.nodes.add(node); job.stopLoading.set(node, showLoading(node)); return;
    }
    job = { id, text: node.textContent || '', nodes: new Set([node]), controller: new AbortController(), cancelled: false, started: false, stopLoading: new Map([[node, showLoading(node)]]) };
    state.jobs.set(id, job); state.queue.push(job); pump();
  }

  const NATIVE_TRANSLATE_LABELS = new Set([
    ...Object.values(UI_LABELS).map((labels) => labels.translate),
    'Translate post', '翻譯貼文', '翻译帖子', '投稿を翻訳', '게시물 번역하기', '게시물 번역',
  ]);
  function nativeTranslateButton(article) {
    if (!article) return null;
    return [...article.querySelectorAll('button, [role="button"]')].find((button) =>
      NATIVE_TRANSLATE_LABELS.has((button.getAttribute('aria-label') || '').trim())
      || NATIVE_TRANSLATE_LABELS.has((button.textContent || '').trim())) || null;
  }

  function addPostToggle(node) {
    if (nativeTranslateButton(node.closest('article')) || node.parentElement?.querySelector(':scope > [data-x-grok-toggle]')) return;
    const slot = document.createElement('div');
    slot.dataset.xGrokToggle = '';
    const button = document.createElement('button');
    button.type = 'button'; button.setAttribute('aria-label', uiLabels().original); button.textContent = uiLabels().original;
    Object.assign(button.style, { border: '0', padding: '0', background: 'transparent', color: 'rgb(29, 155, 240)', cursor: 'pointer', font: 'inherit' });
    button.onclick = (event) => {
      event.preventDefault(); event.stopPropagation();
      const version = state.versions.get(node);
      if (!version) return;
      version.showingOriginal = !version.showingOriginal;
      if (version.showingOriginal) node.dataset.xGrokShowingOriginal = '1';
      else delete node.dataset.xGrokShowingOriginal;
      node.replaceChildren(document.createTextNode(version.showingOriginal ? version.original : version.translated));
      node.lang = version.showingOriginal ? version.originalLang : targetLang();
      const label = version.showingOriginal ? uiLabels().translate : uiLabels().original;
      button.textContent = label; button.setAttribute('aria-label', label);
    };
    slot.append(button); node.parentElement?.insertBefore(slot, node);
  }

  function forceNativeThenFallback(node) {
    if (!shouldTranslate(node)) return;
    const article = node.closest('article');
    const button = nativeTranslateButton(article);
    if (!button) return enqueue(node);
    node.dataset.xGrokState = 'native';
    const before = node.textContent || '';
    button.click(); // Prefer X's own control, but verify it worked — a dead click must not strand the post.
    setTimeout(() => {
      if (!node.isConnected || node.dataset.xGrokState !== 'native') return;
      const worked = hasNativeTranslation(article) || (node.textContent || '') !== before
        || (node.lang || '').toLowerCase().startsWith(targetLang().split('-')[0].toLowerCase());
      if (worked) { node.dataset.xGrokState = 'done'; state.signatures.set(node, { id: tweetIdFor(node), text: node.textContent || '' }); }
      else { delete node.dataset.xGrokState; enqueue(node); }
    }, 2_500);
  }

  function resetNode(node) {
    delete node.dataset.xGrokState; delete node.dataset.xGrokShowingOriginal; delete node.dataset.xGrokNative;
    state.versions.delete(node); state.retries.delete(node);
    node.parentElement?.querySelector(':scope > [data-x-grok-toggle]')?.remove();
    wrapperFor(node)?.remove();
  }

  function isNearViewport(node) {
    const rect = node.getBoundingClientRect();
    return rect.bottom > -200 && rect.top < window.innerHeight + 200;
  }

  // Single entry point, safe to call repeatedly: handles React node recycling
  // (same DOM node reused for a different post after SPA navigation into a
  // detail view), React restoring the original text, and lost toggles.

  // X native auto-translation shows its own "Translated from ... / Show
  // original" row. Those posts are X's to manage: if we translate them too,
  // clicking X's Show original bounces straight back to our translation.
  function hasNativeTranslationRow(node) {
    const article = node.closest('article');
    if (!article) return false;
    return [...article.querySelectorAll('span, button')].some((el) =>
      !el.closest('[data-x-grok-toggle]') && el.children.length === 0 &&
      /^(翻譯自|翻译自|Translated from|翻訳元|顯示原文|显示原文|Show original|原文を表示)/.test((el.textContent || '').trim()));
  }

  function check(node) {
    state.debug.chk = (state.debug.chk || 0) + 1;
    if (!node.isConnected) { state.debug.why = 'disc'; return; }
    const text = node.textContent || '';
    const version = state.versions.get(node);
    if (version && (text === version.translated || text === version.original)) {
      if (!version.showingOriginal && !node.dataset.xGrokShowingOriginal && text === version.original && node.dataset.xGrokState === 'done') render(node, version.translated);
      else addPostToggle(node);
      return;
    }
    const id = tweetIdFor(node);
    const signature = state.signatures.get(node);
    if (signature && (signature.id !== id || signature.text !== text)
        && node.dataset.xGrokState && node.dataset.xGrokState !== 'pending') resetNode(node);
    state.signatures.set(node, { id, text });
    if (node.dataset.xGrokNative) { state.debug.why = 'natflag'; return; }
    if (hasNativeTranslationRow(node)) { node.dataset.xGrokNative = '1'; state.debug.why = 'natrow'; return; }
    if (node.dataset.xGrokState || !isNearViewport(node)) { state.debug.why = node.dataset.xGrokState || 'far'; return; }
    state.debug.why = 'go';
    forceNativeThenFallback(node);
  }

  function cancel(node) {
    const id = node.dataset.xGrokTweetId;
    const job = id && state.jobs.get(id);
    if (!job) return;
    job.stopLoading.get(node)?.(); job.stopLoading.delete(node); job.nodes.delete(node);
    delete node.dataset.xGrokState;
    wrapperFor(node)?.remove();
    if (!job.nodes.size) {
      job.cancelled = true;
      if (job.started) job.controller.abort();
    }
  }

  const visible = new IntersectionObserver((entries) => entries.forEach((entry) => {
    if (entry.isIntersecting) check(entry.target); else cancel(entry.target);
  }), { rootMargin: '200px 0px' });

  function observe(node) {
    if (!state.observed.has(node)) { state.observed.add(node); visible.observe(node); }
    check(node);
  }

  const TEXT_SELECTOR = '[data-testid="tweetText"], article div[lang]';
  function scan(root) {
    const found = new Set();
    if (root instanceof Element && root.matches?.(TEXT_SELECTOR)) found.add(root);
    root.querySelectorAll?.(TEXT_SELECTOR).forEach((node) => found.add(node));
    for (const node of found) {
      // Keep only the outermost text container per post; skip name/header areas.
      if ([...found].some((other) => other !== node && other.contains(node))) continue;
      if (!node.closest('article') || node.closest('[data-testid="User-Name"]')) continue;
      state.debug.seen++; observe(node);
    }
  }

  function queueScan(root) {
    state.scanRoots.add(root);
    if (state.scanQueued) return;
    state.scanQueued = true;
    idle(() => {
      state.scanQueued = false;
      for (const pendingRoot of state.scanRoots) scan(pendingRoot);
      state.scanRoots.clear();
    });
  }

  function start() {
    document.documentElement.dataset.xGrokTranslatorVersion = '1.2.5';
    loadCache(); scan(document);
    new MutationObserver((mutations) => mutations.forEach((mutation) => {
      if (mutation.type === 'characterData') {
        const host = mutation.target.parentElement?.closest('article') || mutation.target.parentElement;
        if (host) queueScan(host);
        return;
      }
      mutation.addedNodes.forEach((node) => { if (node.nodeType === Node.ELEMENT_NODE) queueScan(node); });
    })).observe(document.body, { childList: true, subtree: true, characterData: true });
    // Safety net for SPA route changes and missed mutations (detail-view replies).
    setInterval(() => { if (document.visibilityState === 'visible') scan(document); }, 3_000);
    const badge = document.createElement('div');
    badge.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99999;background:#111;color:#0f0;font:11px monospace;padding:4px 6px;border-radius:4px;pointer-events:none;opacity:.85';
    document.body.append(badge);
    setInterval(() => { const d = state.debug;
      badge.textContent = `xgt1.2.5 seen${d.seen} chk${d.chk||0} why${d.why||'-'} q${d.queued} done${d.done} nat${document.querySelectorAll('[data-x-grok-native]').length} art${document.querySelectorAll('article').length} lang${document.querySelectorAll('article div[lang]').length} vis${document.visibilityState}`; }, 1000);
  document.addEventListener('click', (event) => {
    const more = event.target instanceof Element && event.target.closest('[data-testid="tweet-text-show-more-link"]');
      const article = more?.closest('article');
      if (!article) return;
      setTimeout(() => article.querySelectorAll(TEXT_SELECTOR).forEach((node) => {
        resetNode(node); state.signatures.delete(node); check(node);
      }), 300);
    });
  }

  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', start, { once: true }) : start();
})();
