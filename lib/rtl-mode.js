/**
 * Content-scoped RTL layout and typography targeter.
 *
 * Uses semantic DOM selectors first (`.ds-markdown`, `header`, `nav a`,
 * `textarea`, `div[contenteditable="true"]`, `[data-message-id]`) with
 * hashed DeepSeek class names isolated in `LEGACY_SELECTORS` below.
 *
 * Uses a targeted MutationObserver to re-process ONLY mutated subtrees
 * (zero full-document rescans during message streaming).
 * Never toggles `body.rtl` and never mutates React-owned text nodes.
 */
(function () {
  "use strict";
  const DS = window.DS;
  if (!DS || DS.RtlMode) return;

  // Hashed DeepSeek selectors kept in one place for easy maintenance if the host rebuilds.
  const LEGACY_SELECTORS = {
    userBubble: ".fbb737a4",
    historyRow: "._546d736",
    historyActions: "._254829d",
    header: ".f8d1e4c0",
    composerMirror: ".b13855df",
    composerTextarea: 'textarea[class*="27c9245"]',
  };

  const MARK_ATTR = "data-ds-rtl-applied";
  const TITLE_ATTR = "data-ds-rtl-title";
  const CHAT_TEXT_ATTR = "data-ds-chat-text";
  const COMPOSER_ATTR = "data-ds-composer-text";
  const COMPOSER_EMPTY_ATTR = "data-ds-composer-empty";
  const LINK_DIR_ATTR = "data-ds-rtl-link";

  const RTL_CHAR_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g;
  const LTR_CHAR_RE = /[A-Za-z]/g;
  const URL_LIKE_RE = /^(?:https?:\/\/|www\.|mailto:|\/|[a-z0-9.-]+\.[a-z]{2,}(?:\/|$))/i;
  const PATH_LIKE_RE = /^(?:[A-Za-z]:\\|\.{0,2}\/|(?:[\w.-]+\/)+[\w.-]+)$/;

  const STRIP_FOR_DETECT_SEL =
    ".md-code-block, pre, code, kbd, samp, .ds-markdown-math, .katex, .ds-diff-view, .ds-shell-card, .ds-question-card";
  const ISOLATED_SEL =
    ".md-code-block, pre, code, kbd, samp, .ds-markdown-math, .katex, " +
    ".ds-diff-view, .ds-shell-card, .ds-qcard, .ds-extension-ui, " +
    ".ds-diff-preview-overlay, .ds-path-recovery-overlay, .ds-console-errors-overlay, " +
    ".ds-permission-popup-overlay, .ds-token-meter, .ds-token-meter__popup, " +
    ".ds-context-usage__popover, .ds-context-usage-popover, .ds-cmd-autocomplete, " +
    ".ds-shell-settings, .ds-skills-panel, .ds-workspace-picker, .ds-command-palette, .ds-chat-rail, .ds-apply-panel";
  const SKIP_TITLE_SEL =
    ".ds-token-meter, .ds-focus-ring, [role='button'], button, svg, " + LEGACY_SELECTORS.historyActions;
  const MARKDOWN_TEXT_SEL =
    "p, h1, h2, h3, h4, h5, h6, li, td, th, .ds-markdown-paragraph";
  const MARKDOWN_BLOCK_SEL = "ul, ol, blockquote, table";
  const HISTORY_SEL =
    'nav a[href*="/chat/"], aside a[href*="/chat/"], [role="navigation"] a[href*="/chat/"], ' +
    '[class*="history" i] a, ' + LEGACY_SELECTORS.historyRow;
  const HEADER_SEL = 'header, [role="banner"], .the-header, ' + LEGACY_SELECTORS.header;
  const COMPOSER_SEL =
    'textarea, div[contenteditable="true"], ' +
    LEGACY_SELECTORS.composerTextarea + ", " + LEGACY_SELECTORS.composerMirror;
  const USER_MSG_SEL =
    '[data-testid*="user" i], [class*="user-message" i], [data-message-author-role="user"], ' +
    LEGACY_SELECTORS.userBubble;

  let rtlEnabled = false;
  let typoEnabled = false;
  let observer = null;
  let pendingRoots = new Set();
  let flushRaf = 0;

  let scanCount = 0;
  let targetedRootCount = 0;
  let lastRootTag = "";

  function detectTextDir(text) {
    const s = String(text || "");
    const rtlMatches = s.match(RTL_CHAR_RE);
    const ltrMatches = s.match(LTR_CHAR_RE);
    const rtlCount = rtlMatches ? rtlMatches.length : 0;
    const ltrCount = ltrMatches ? ltrMatches.length : 0;
    if (rtlCount === 0 && ltrCount === 0) return null;
    if (rtlCount === 0) return "ltr";
    if (ltrCount === 0) return "rtl";
    // Mixed text: treat as RTL when RTL has a real presence even if English leads.
    if (rtlCount >= 3 && rtlCount >= ltrCount * 0.4) return "rtl";
    return "ltr";
  }

  function detectLinkDir(text) {
    const s = String(text || "").trim();
    if (!s) return null;
    if (URL_LIKE_RE.test(s) || PATH_LIKE_RE.test(s)) return "ltr";
    return detectTextDir(s);
  }

  function extractDetectableText(el) {
    if (!el) return "";
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return el.value || "";
    if (!el.querySelector || !el.querySelector(STRIP_FOR_DETECT_SEL)) {
      return el.textContent || "";
    }
    const clone = el.cloneNode(true);
    clone.querySelectorAll(STRIP_FOR_DETECT_SEL).forEach((n) => n.remove());
    return clone.textContent || "";
  }

  function stampDir(el, dirValue) {
    if (!el || !el.closest || el.closest(ISOLATED_SEL)) return;
    const next = dirValue || "auto";
    if (el.getAttribute("dir") === next && el.getAttribute(MARK_ATTR) === "1") return;
    if (!el.hasAttribute(MARK_ATTR) && el.hasAttribute("dir")) {
      el.dataset.dsRtlPrevDir = el.getAttribute("dir");
    }
    el.setAttribute("dir", next);
    el.setAttribute(MARK_ATTR, "1");
  }

  function clearDir(el) {
    if (!el || !el.hasAttribute || el.getAttribute(MARK_ATTR) !== "1") return;
    if (el.dataset && el.dataset.dsRtlPrevDir !== undefined) {
      el.setAttribute("dir", el.dataset.dsRtlPrevDir);
      delete el.dataset.dsRtlPrevDir;
    } else {
      el.removeAttribute("dir");
    }
    el.removeAttribute(MARK_ATTR);
  }

  function markChatText(el) {
    if (!el || !el.closest || el.closest(ISOLATED_SEL)) return;
    if (typoEnabled) el.setAttribute(CHAT_TEXT_ATTR, "1");
    else el.removeAttribute(CHAT_TEXT_ATTR);
  }

  function applyDirectionIfEnabled(el) {
    if (!el || !el.closest || el.closest(ISOLATED_SEL)) return;
    if (rtlEnabled) {
      stampDir(el, detectTextDir(extractDetectableText(el)) || "auto");
    } else {
      clearDir(el);
    }
  }

  function applyTitleElement(el) {
    if (!el || !el.closest || el.closest(ISOLATED_SEL) || el.closest(SKIP_TITLE_SEL)) return;
    if (rtlEnabled || typoEnabled) el.setAttribute(TITLE_ATTR, "1");
    else el.removeAttribute(TITLE_ATTR);
    applyDirectionIfEnabled(el);
  }

  function findDirectTitleNode(row) {
    if (!row || !row.querySelectorAll) return null;
    const candidates = Array.from(row.querySelectorAll("div, span, h1, h2"));
    for (const el of candidates) {
      if (el.closest(SKIP_TITLE_SEL) || el.closest(ISOLATED_SEL)) continue;
      if (el.querySelector("svg, button, [role='button'], .ds-token-meter, " + LEGACY_SELECTORS.historyActions)) continue;
      const text = (el.textContent || "").trim();
      if (!text) continue;
      if (el.children.length === 0) return el;
    }
    if (row.children && row.children.length === 0 && (row.textContent || "").trim()) {
      return row;
    }
    return null;
  }

  function hasExplicitUserRole(node) {
    if (!node) return false;
    const cls = String(node.className || "").toLowerCase();
    if (/assistant|bot|\bai\b/.test(cls)) return false;
    if (/\buser\b/.test(cls)) return true;
    for (const attr of node.attributes || []) {
      const name = attr.name.toLowerCase();
      if (!/role|author|sender/.test(name)) continue;
      const v = String(attr.value || "").toLowerCase();
      if (v.includes("assistant") || v.includes("bot") || v.includes("ai")) return false;
      if (v.includes("user")) return true;
    }
    return false;
  }

  function findUserBubbles(scope) {
    const out = new Set();
    const ctx = scope && scope.querySelectorAll ? scope : document;
    try {
      ctx.querySelectorAll(USER_MSG_SEL).forEach((el) => {
        if (!el.closest(ISOLATED_SEL) && !el.closest(".ds-markdown")) out.add(el);
      });
    } catch (_) {}

    // Only accept explicit user role markers on [data-message-id] (never index % 2 fallback).
    if (ctx.querySelectorAll) {
      ctx.querySelectorAll("[data-message-id]").forEach((node) => {
        if (node.closest(ISOLATED_SEL) || node.querySelector(".ds-markdown")) return;
        if (hasExplicitUserRole(node)) out.add(node);
      });
    }
    return Array.from(out);
  }

  function processMarkdownContainer(md) {
    if (!md || !md.closest || md.closest(ISOLATED_SEL)) return;

    // If an ancestor [data-message-id] was stamped before .ds-markdown mounted, clean it up.
    const msgHost = md.closest("[data-message-id]");
    if (msgHost && msgHost !== md) {
      if (msgHost.getAttribute(CHAT_TEXT_ATTR) === "1") msgHost.removeAttribute(CHAT_TEXT_ATTR);
      clearDir(msgHost);
    }

    md.querySelectorAll(MARKDOWN_TEXT_SEL).forEach((el) => {
      if (el.closest(ISOLATED_SEL)) return;
      markChatText(el);
      applyDirectionIfEnabled(el);
    });

    md.querySelectorAll(MARKDOWN_BLOCK_SEL).forEach((el) => {
      if (el.closest(ISOLATED_SEL)) return;
      applyDirectionIfEnabled(el);
    });

    md.querySelectorAll("a").forEach((a) => {
      if (a.closest(ISOLATED_SEL)) return;
      if (rtlEnabled) {
        const dir = detectLinkDir(a.textContent || a.getAttribute("href") || "");
        if (dir) a.setAttribute(LINK_DIR_ATTR, dir);
        else a.removeAttribute(LINK_DIR_ATTR);
      } else {
        a.removeAttribute(LINK_DIR_ATTR);
      }
    });
  }

  function processComposerEl(el) {
    if (!el || !el.closest || el.closest(ISOLATED_SEL)) return;
    if (typoEnabled) el.setAttribute(COMPOSER_ATTR, "1");
    else el.removeAttribute(COMPOSER_ATTR);

    const text = el.tagName === "TEXTAREA" || el.tagName === "INPUT"
      ? (el.value || "")
      : (el.textContent || "");
    const isEmpty = !text.trim();

    if (!rtlEnabled) {
      el.removeAttribute(COMPOSER_EMPTY_ATTR);
      clearDir(el);
      return;
    }

    if (isEmpty) {
      el.setAttribute(COMPOSER_EMPTY_ATTR, "1");
      clearDir(el);
      return;
    }

    el.removeAttribute(COMPOSER_EMPTY_ATTR);
    stampDir(el, detectTextDir(text) || "auto");
  }

  function processTitles(scope) {
    const ctx = scope && scope.querySelectorAll ? scope : document;
    try {
      ctx.querySelectorAll(HISTORY_SEL).forEach((row) => {
        if (row.closest(ISOLATED_SEL)) return;
        const titleEl = findDirectTitleNode(row);
        if (titleEl) applyTitleElement(titleEl);
      });
    } catch (_) {}

    const header = (ctx.matches && ctx.matches(HEADER_SEL))
      ? ctx
      : ctx.querySelector ? ctx.querySelector(HEADER_SEL) : null;
    if (header && !header.closest(ISOLATED_SEL)) {
      const titleEl = findDirectTitleNode(header);
      if (titleEl) applyTitleElement(titleEl);
    }
  }

  function processScope(scope, isFullScan) {
    if (!rtlEnabled && !typoEnabled) return;
    const target = scope && scope.querySelectorAll ? scope : document;

    if (isFullScan) scanCount++;
    else {
      targetedRootCount++;
      lastRootTag = target.tagName || "#node";
    }

    // If the scope itself is inside or IS a markdown container, process that container directly.
    if (target.matches && target.matches(".ds-markdown")) {
      processMarkdownContainer(target);
      return;
    }
    const parentMd = target.closest ? target.closest(".ds-markdown") : null;
    if (parentMd) {
      processMarkdownContainer(parentMd);
      return;
    }

    // User messages
    if (target.matches && target.matches(USER_MSG_SEL) && !target.closest(".ds-markdown")) {
      markChatText(target);
      applyDirectionIfEnabled(target);
    }
    findUserBubbles(target).forEach((el) => {
      markChatText(el);
      applyDirectionIfEnabled(el);
    });

    // AI markdown containers
    target.querySelectorAll(".ds-markdown").forEach(processMarkdownContainer);

    // Titles (history rows & top header)
    if (target.matches && target.matches(HISTORY_SEL)) {
      const tEl = findDirectTitleNode(target);
      if (tEl) applyTitleElement(tEl);
    }
    processTitles(target);

    // Composer textarea, contenteditable, and mirror
    if (target.matches && target.matches(COMPOSER_SEL)) processComposerEl(target);
    target.querySelectorAll(COMPOSER_SEL).forEach(processComposerEl);
  }

  function syncComposerWithMirror(mirror) {
    const wrap = mirror && mirror.parentElement;
    if (!wrap || !wrap.querySelectorAll) return;
    wrap.querySelectorAll('textarea, div[contenteditable="true"], ' + LEGACY_SELECTORS.composerTextarea).forEach((el) => {
      if (!el.closest(ISOLATED_SEL)) processComposerEl(el);
    });
  }

  function resolveMutationRoot(node) {
    const el = node && node.nodeType === 1 ? node : (node && node.parentElement);
    if (!el || !el.isConnected) return null;
    if (el === document.body || el === document.documentElement || el.id === "root") return null;
    if (el.closest && el.closest(ISOLATED_SEL)) return null;

    const md = el.closest && el.closest(".ds-markdown");
    if (md) return md;
    const hist = el.closest && el.closest(HISTORY_SEL);
    if (hist) return hist;
    const hdr = el.closest && el.closest(HEADER_SEL);
    if (hdr) return hdr;
    const comp = el.closest && el.closest(COMPOSER_SEL);
    if (comp) {
      if (comp.matches && comp.matches(LEGACY_SELECTORS.composerMirror)) syncComposerWithMirror(comp);
      return comp;
    }
    const userMsg = el.closest && el.closest(USER_MSG_SEL);
    if (userMsg) return userMsg;

    return el;
  }

  function flushPendingRoots() {
    flushRaf = 0;
    if ((!rtlEnabled && !typoEnabled) || !pendingRoots.size) {
      pendingRoots.clear();
      return;
    }
    const list = Array.from(pendingRoots).filter((el) => el && el.isConnected);
    pendingRoots.clear();

    // Deduplicate nested ancestors so each subtree is processed at most once.
    const unique = list.filter((el) => !list.some((other) => other !== el && other.contains && other.contains(el)));
    unique.forEach((root) => processScope(root, false));
  }

  function enqueueMutationTarget(node) {
    const root = resolveMutationRoot(node);
    if (!root) return;
    pendingRoots.add(root);
    if (!flushRaf) {
      flushRaf = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(flushPendingRoots)
        : setTimeout(flushPendingRoots, 16);
    }
  }

  function startObserver() {
    if (observer || !document.body || typeof MutationObserver !== "function") return;
    observer = new MutationObserver((mutations) => {
      if (!rtlEnabled && !typoEnabled) return;
      for (const m of mutations) {
        if (m.type === "characterData") {
          enqueueMutationTarget(m.target);
        } else if (m.type === "childList") {
          if (m.addedNodes && m.addedNodes.length) {
            m.addedNodes.forEach(enqueueMutationTarget);
          } else {
            enqueueMutationTarget(m.target);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    pendingRoots.clear();
    if (flushRaf) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(flushRaf);
      flushRaf = 0;
    }
  }

  function clearRtlAttrs() {
    document.querySelectorAll("[" + MARK_ATTR + "='1']").forEach(clearDir);
    document.querySelectorAll("[" + LINK_DIR_ATTR + "]").forEach((el) => el.removeAttribute(LINK_DIR_ATTR));
    document.querySelectorAll("[" + COMPOSER_EMPTY_ATTR + "]").forEach((el) => el.removeAttribute(COMPOSER_EMPTY_ATTR));
    if (!typoEnabled) {
      document.querySelectorAll("[" + TITLE_ATTR + "='1']").forEach((el) => el.removeAttribute(TITLE_ATTR));
    }
  }

  function captureHostBodyMetrics() {
    if (!document.body || typeof getComputedStyle !== "function") return;
    const rootStyle = document.documentElement.style;
    if (!rootStyle) return;
    const bodyCs = getComputedStyle(document.body);
    if (bodyCs.fontSize) rootStyle.setProperty("--ds-host-body-font-size", bodyCs.fontSize);
    if (bodyCs.lineHeight) rootStyle.setProperty("--ds-host-body-line-height", bodyCs.lineHeight);
  }

  function clearTypoAttrs() {
    document.querySelectorAll("[" + CHAT_TEXT_ATTR + "='1']").forEach((el) => el.removeAttribute(CHAT_TEXT_ATTR));
    document.querySelectorAll("[" + COMPOSER_ATTR + "='1']").forEach((el) => el.removeAttribute(COMPOSER_ATTR));
    if (document.documentElement.style) {
      document.documentElement.style.removeProperty("--ds-host-body-font-size");
      document.documentElement.style.removeProperty("--ds-host-body-line-height");
    }
    if (!rtlEnabled) {
      document.querySelectorAll("[" + TITLE_ATTR + "='1']").forEach((el) => el.removeAttribute(TITLE_ATTR));
    }
  }

  function clearAll() {
    stopObserver();
    clearRtlAttrs();
    clearTypoAttrs();
  }

  function apply(root) {
    if (!rtlEnabled && !typoEnabled) return;
    if (root && root !== document) processScope(root, false);
    else processScope(document, true);
  }

  function updateModes(nextRtl, nextTypo) {
    const prevActive = rtlEnabled || typoEnabled;
    const prevRtl = rtlEnabled;
    const prevTypo = typoEnabled;
    rtlEnabled = !!nextRtl;
    typoEnabled = !!nextTypo;

    if (!rtlEnabled && !typoEnabled) {
      if (prevActive) clearAll();
      return;
    }

    if (prevRtl && !rtlEnabled) clearRtlAttrs();
    if (prevTypo && !typoEnabled) clearTypoAttrs();
    if (typoEnabled && !prevTypo) captureHostBodyMetrics();

    startObserver();
    if (!prevActive || prevRtl !== rtlEnabled || prevTypo !== typoEnabled) {
      apply(document);
    }
  }

  function setEnabled(flag) {
    if (!flag) {
      updateModes(false, false);
      return;
    }
    syncFromAppearance();
  }

  function syncFromAppearance() {
    const paused = document.documentElement.dataset.dsExtensionPaused === "1";
    if (paused) {
      updateModes(false, false);
      return;
    }
    const ap = DS.Appearance;
    const wantRtl = !!(ap && typeof ap.getRtlMode === "function" && ap.getRtlMode());
    const wantTypo = document.documentElement.dataset.dsCustomTypography === "1";
    updateModes(wantRtl, wantTypo);
  }

  function handleComposerEvent(event) {
    if (!rtlEnabled && !typoEnabled) return;
    const el = event.target;
    if (!el || !el.matches || !el.matches(COMPOSER_SEL)) return;
    // Run after paste/reset updates value.
    const run = () => {
      processComposerEl(el);
      const wrap = el.parentElement;
      const mirror = wrap && wrap.querySelector && wrap.querySelector(LEGACY_SELECTORS.composerMirror);
      if (mirror) {
        const text = el.tagName === "TEXTAREA" || el.tagName === "INPUT" ? (el.value || "") : (el.textContent || "");
        if (typoEnabled) mirror.setAttribute(COMPOSER_ATTR, "1");
        if (rtlEnabled) {
          if (!text.trim()) {
            mirror.setAttribute(COMPOSER_EMPTY_ATTR, "1");
            clearDir(mirror);
          } else {
            mirror.removeAttribute(COMPOSER_EMPTY_ATTR);
            stampDir(mirror, detectTextDir(text) || "auto");
          }
        }
      }
    };
    if (event.type === "paste") setTimeout(run, 0);
    else run();
  }

  function scheduleComposerResync(targetEl) {
    const run = () => {
      if (!rtlEnabled && !typoEnabled) return;
      if (targetEl && targetEl.isConnected && !targetEl.closest(ISOLATED_SEL)) {
        processComposerEl(targetEl);
      } else {
        document.querySelectorAll(COMPOSER_SEL).forEach((el) => {
          if (!el.closest(ISOLATED_SEL)) processComposerEl(el);
        });
      }
    };
    setTimeout(run, 0);
    setTimeout(run, 80);
  }

  function handleComposerKeydown(event) {
    if (!rtlEnabled && !typoEnabled) return;
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const el = event.target;
    if (!el || !el.matches || !el.matches(COMPOSER_SEL) || el.closest(ISOLATED_SEL)) return;
    scheduleComposerResync(el);
  }

  function handleComposerSendClick(event) {
    if (!rtlEnabled && !typoEnabled) return;
    const t = event.target;
    if (!t || !t.closest || t.closest(ISOLATED_SEL)) return;
    const btn = t.closest('button, [role="button"]');
    if (!btn) return;
    const meta = (btn.getAttribute("aria-label") || "") + " " + (btn.getAttribute("type") || "");
    if (/send|submit/i.test(meta) || btn.closest("form")) {
      scheduleComposerResync(null);
    }
  }

  document.addEventListener("input", handleComposerEvent, true);
  document.addEventListener("change", handleComposerEvent, true);
  document.addEventListener("paste", handleComposerEvent, true);
  document.addEventListener("focus", handleComposerEvent, true);
  document.addEventListener("keydown", handleComposerKeydown, true);
  document.addEventListener("click", handleComposerSendClick, true);

  window.addEventListener("ds:rtl-mode-change", syncFromAppearance);
  window.addEventListener("ds:typography-change", syncFromAppearance);

  function debug() {
    return {
      rtlEnabled,
      typoEnabled,
      scanCount,
      targetedRootCount,
      lastRootTag,
      titleCount: document.querySelectorAll("[" + TITLE_ATTR + "='1']").length,
      userBubbleCount: findUserBubbles(document).length,
      composerCount: document.querySelectorAll(COMPOSER_SEL).length,
    };
  }

  DS.RtlMode = {
    apply,
    setEnabled,
    syncFromAppearance,
    clearAll,
    detectTextDir,
    detectLinkDir,
    debug,
    LEGACY_SELECTORS,
  };
})();
