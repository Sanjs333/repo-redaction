// repo打码 · by ssssan_；基于 ClameCyrus 的《名称替换 V2.5》二次修改。
(() => {
function thCreateOwnedSelection({ enabled, resolveRoot, extendRoot, getIndex, rectangles, getPending, onPreview, onDone, onCancel }) {
  const bindings = new Map();
  let gesture = null;
  let scrollFrame = null;

  function consume(event) {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  }

  function distance(rect, x, y) {
    const dx = Math.max(rect.left - x, 0, x - rect.right);
    const dy = Math.max(rect.top - y, 0, y - rect.bottom);
    return dx * dx + dy * dy * 9;
  }

  function breaks(index) {
    if (index.graphemeBreaks) return index.graphemeBreaks;
    const result = [0];
    const Segmenter = index.nodes[0]?.node.ownerDocument.defaultView.Intl?.Segmenter;
    if (Segmenter) {
      for (const item of new Segmenter(undefined, { granularity: 'grapheme' }).segment(index.text)) {
        if (item.index) result.push(item.index);
      }
    } else {
      let offset = 0;
      for (const char of Array.from(index.text)) { offset += char.length; if (offset < index.text.length) result.push(offset); }
    }
    result.push(index.text.length);
    index.graphemeBreaks = result;
    return result;
  }

  function lowerBound(array, offset) {
    let left = 0, right = array.length;
    while (left < right) { const middle = (left + right) >> 1; if (array[middle] < offset) left = middle + 1; else right = middle; }
    return left;
  }

  function closestCluster(index, around, x, y) {
    const boundaries = breaks(index), centre = lowerBound(boundaries, around);
    let best = null;
    for (let i = Math.max(0, centre - 4); i < Math.min(boundaries.length - 1, centre + 4); i++) {
      const start = boundaries[i], end = boundaries[i + 1];
      for (const rect of rectangles(index, start, end)) {
        const score = distance(rect, x, y);
        if (!best || score < best.score) best = { start, end, rect, score };
      }
    }
    return best;
  }

  function pick(index, root, x, y) {
    const doc = root.ownerDocument;
    try {
      let node, offset;
      if (doc.caretPositionFromPoint) {
        const shadow = root.getRootNode();
        const point = doc.caretPositionFromPoint(x, y, shadow.host ? { shadowRoots: [shadow] } : undefined);
        node = point?.offsetNode; offset = point?.offset;
      }
      if (!node && doc.caretRangeFromPoint) {
        const range = doc.caretRangeFromPoint(x, y);
        node = range?.startContainer; offset = range?.startOffset;
      }
      const item = index.nodes.find(item => item.node === node);
      if (item) {
        const candidate = closestCluster(index, item.start + offset, x, y);
        if (candidate?.score === 0) return candidate;
      }
    } catch {  }

    let nearest = null;
    for (const item of index.nodes) {
      const range = doc.createRange(); range.selectNodeContents(item.node);
      for (const rect of range.getClientRects()) {
        if (rect.width < .5 || rect.height < .5) continue;
        const score = distance(rect, x, y);
        if (!nearest || score < nearest.score) nearest = { item, rect, score };
      }
    }
    if (!nearest) return null;
    const boundaries = breaks(index);
    let left = Math.max(0, lowerBound(boundaries, nearest.item.start));
    let right = Math.min(boundaries.length - 2, lowerBound(boundaries, nearest.item.end) - 1);
    const rtl = doc.defaultView.getComputedStyle(nearest.item.node.parentElement).direction === 'rtl';
    let offset = boundaries[left];
    while (left <= right) {
      const middle = (left + right) >> 1;
      const rect = rectangles(index, boundaries[middle], boundaries[middle + 1])[0];
      offset = boundaries[middle];
      if (!rect) { left = middle + 1; continue; }
      if (rect.bottom < nearest.rect.top + 1) { left = middle + 1; continue; }
      if (rect.top > nearest.rect.bottom - 1) { right = middle - 1; continue; }
      if (x > rect.right) { if (rtl) right = middle - 1; else left = middle + 1; continue; }
      if (x < rect.left) { if (rtl) left = middle + 1; else right = middle - 1; continue; }
      break;
    }
    return closestCluster(index, offset, x, y);
  }

  function handleFor(event) {
    for (const node of event.composedPath?.() ?? [event.target]) {
      if (node?.getAttribute?.('data-th-redaction-handle')) return node;
    }
    return null;
  }

  function begin(event, kind, point, id) {
    if (!enabled(kind) || gesture) return;
    const handle = handleFor(event);
    const pending = handle ? getPending() : null;
    const root = pending?.root ?? resolveRoot(event);
    if (!root) return;
    const index = getIndex(root);
    if (!index.text || !index.nodes.length) return;
    const anchorPoint = handle?.__redactionAnchor;
    const dx = anchorPoint ? point.clientX - anchorPoint.x : 0;
    const dy = anchorPoint ? point.clientY - anchorPoint.y : 0;
    const cluster = pick(index, root, point.clientX - dx, point.clientY - dy);
    if (!cluster) return;
    consume(event);
    gesture = {
      root, index, kind, id, dx, dy, handle: handle?.getAttribute('data-th-redaction-handle'),
      anchorStart: cluster.start, anchorEnd: cluster.end,
      fixed: handle ? (handle.getAttribute('data-th-redaction-handle') === 'start' ? pending.end : pending.start) : null,
      point: { x: point.clientX, y: point.clientY },
      initialPoint: { x: point.clientX, y: point.clientY }, moved: false,
      scrollParent: scrollParent(root), scrollDirection: 0, verticalDirection: 0, verticalTravel: 0,
      tapTarget: handle ? null : event.target?.closest?.('[data-th-redaction-ui="mask"]'), started: Date.now(),
      win: root.ownerDocument.defaultView,
    };
    update(point);
  }

  function update(point, fromScroll = false) {
    const current = gesture;
    if (!current) return;
    if (!current.root.isConnected || current.index.nodes.some(item => !item.node.isConnected)) { cancel(); return; }
    current.moved ||= Math.hypot(point.clientX - current.initialPoint.x, point.clientY - current.initialPoint.y) > (current.handle ? 3 : 6);
    const dy = point.clientY - current.point.y;
    if (!fromScroll && Math.abs(dy) > .5) {
      const direction = Math.sign(dy);
      if (direction !== current.verticalDirection) {
        current.verticalDirection = direction; current.verticalTravel = 0; current.scrollDirection = 0;
      }
      current.verticalTravel += Math.abs(dy);
      if (current.verticalTravel > 6) current.scrollDirection = direction;
    }
    current.point = { x: point.clientX, y: point.clientY };
    if (current.handle && !current.moved) {
      current.moved = Math.hypot(point.clientX - current.initialPoint.x, point.clientY - current.initialPoint.y) > 3;
      if (!current.moved) return;
    }
    const x = point.clientX - current.dx, y = point.clientY - current.dy;
    const expanded = extendRoot?.(current.root, x, y);
    if (expanded && expanded !== current.root) {
      const index = getIndex(expanded);
      const first = index.nodes.find(item => item.node === current.index.nodes[0]?.node);
      // Retain the gesture anchor when the user crosses into another text block.
      // A rerender or an unrelated text change must not shift it onto other text.
      if (first && index.text.slice(first.start, first.start + current.index.text.length) === current.index.text) {
        current.anchorStart += first.start; current.anchorEnd += first.start;
        if (current.fixed !== null) current.fixed += first.start;
        current.root = expanded; current.index = index;
      }
    }
    const cluster = pick(current.index, current.root, x, y);
    if (!cluster) return;
    let start, end;
    if (current.handle) {
      const offset = current.handle === 'start' ? cluster.start : cluster.end;
      start = Math.min(offset, current.fixed); end = Math.max(offset, current.fixed);
    } else if (cluster.start < current.anchorStart) {
      start = cluster.start; end = current.anchorEnd;
    } else { start = current.anchorStart; end = cluster.end; }
    onPreview({ root: current.root, index: current.index, snapshot: current.index.text, start, end });
    armScroll();
  }

  function scrollParent(root) {
    let node = root;
    while (node?.nodeType === 1) {
      const win = root.ownerDocument.defaultView;
      if (/(auto|scroll)/.test(win.getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1) return node;
      node = node.parentElement ?? node.getRootNode()?.host;
    }
    return root.ownerDocument.scrollingElement;
  }

  function scrollBounds(parent) {
    const viewport = thViewportRect(parent.ownerDocument.defaultView);
    if (parent === parent.ownerDocument.scrollingElement) return viewport;
    const rect = parent.getBoundingClientRect();
    return {
      top: Math.max(viewport.top, rect.top + parent.clientTop),
      bottom: Math.min(viewport.bottom, rect.top + parent.clientTop + parent.clientHeight),
      left: Math.max(viewport.left, rect.left + parent.clientLeft),
      right: Math.min(viewport.right, rect.left + parent.clientLeft + parent.clientWidth),
    };
  }

  function armScroll() {
    if (scrollFrame !== null || !gesture?.moved || !gesture.scrollDirection) return;
    const win = gesture.root.ownerDocument.defaultView;
    scrollFrame = win.requestAnimationFrame(() => {
      scrollFrame = null;
      if (!gesture?.moved || !gesture.scrollDirection) return;
      const parent = gesture.scrollParent;
      if (!parent?.isConnected) return;
      const { top, bottom, left, right } = scrollBounds(parent);
      const x = gesture.point.x - gesture.dx;
      const y = gesture.point.y - gesture.dy;
      const edge = Math.min(24, (bottom - top) / 3);
      const delta = right > left && bottom > top && x >= left && x <= right
        ? y < top + edge ? -Math.min(8, (top + edge - y) / 2) : y > bottom - edge ? Math.min(8, (y - bottom + edge) / 2) : 0
        : 0;
      if (Math.sign(delta) !== gesture.scrollDirection) return;
      if (!delta) return;
      const before = parent.scrollTop; parent.scrollTop += delta;
      if (parent.scrollTop !== before) update({ clientX: gesture.point.x, clientY: gesture.point.y }, true);
    });
  }

  function stopScroll() {
    if (scrollFrame !== null && gesture) gesture.win.cancelAnimationFrame(scrollFrame);
    scrollFrame = null;
  }

  function finish(event, point) {
    if (!gesture) return;
    consume(event);
    if (point) update(point);
    const tapTarget = !gesture.moved && Date.now() - gesture.started < 450 ? gesture.tapTarget : null;
    stopScroll(); gesture = null; onDone();
    tapTarget?.click();
  }

  function cancel() {
    if (!gesture) return;
    stopScroll(); gesture = null; onCancel();
  }

  function bind(doc) {
    if (bindings.has(doc)) { bindings.get(doc).sync(); return; }
    const win = doc.defaultView, stops = [];
    let touchActive = false, touchStops = [];
    const listen = (name, handler, options = { capture: true, passive: false }) => {
      win.addEventListener(name, handler, options);
      stops.push(() => win.removeEventListener(name, handler, options));
    };
    const sync = () => {
      const selecting = !!enabled('touch');
      if (selecting === touchActive) return;
      if (gesture?.kind === 'touch' && gesture.root.ownerDocument === doc) cancel();
      for (const stop of touchStops) stop();
      touchStops = []; touchActive = selecting;
      if (!selecting) return;
      const touch = (name, handler) => {
        const options = { capture: true, passive: false };
        win.addEventListener(name, handler, options);
        touchStops.push(() => win.removeEventListener(name, handler, options));
      };
      touch('touchstart', event => {
        if (event.touches.length !== 1) { if (gesture) { consume(event); cancel(); } return; }
        const point = event.changedTouches[0];
        if (point) begin(event, 'touch', point, point.identifier);
      });
      touch('touchmove', event => {
        if (!gesture || gesture.kind !== 'touch' || gesture.root.ownerDocument !== doc) return;
        const point = Array.from(event.touches).find(point => point.identifier === gesture.id);
        if (point) { consume(event); update(point); }
      });
      touch('touchend', event => {
        if (!gesture || gesture.kind !== 'touch' || gesture.root.ownerDocument !== doc) return;
        const point = Array.from(event.changedTouches).find(point => point.identifier === gesture.id);
        if (point) finish(event, point);
      });
      touch('touchcancel', event => { if (gesture?.root.ownerDocument === doc) { consume(event); cancel(); } });
    };
    const pointer = !!win.PointerEvent;
    listen(pointer ? 'pointerdown' : 'mousedown', event => {
      if (event.pointerType === 'touch' || event.button !== 0) return;
      begin(event, 'pointer', event, event.pointerId ?? 0);
    });
    listen(pointer ? 'pointermove' : 'mousemove', event => {
      if (!gesture || gesture.kind !== 'pointer' || gesture.root.ownerDocument !== doc || (event.pointerId ?? 0) !== gesture.id) return;
      consume(event); update(event);
    });
    listen(pointer ? 'pointerup' : 'mouseup', event => {
      if (gesture?.kind === 'pointer' && gesture.root.ownerDocument === doc && (event.pointerId ?? 0) === gesture.id) finish(event, event);
    });
    if (pointer) listen('pointercancel', event => { if (gesture?.kind === 'pointer' && gesture.root.ownerDocument === doc) { consume(event); cancel(); } });
    listen('blur', cancel, { capture: false });
    bindings.set(doc, {
      sync,
      stop() { if (gesture?.root.ownerDocument === doc) cancel(); for (const stop of [...touchStops, ...stops]) stop(); },
    });
    sync();
  }

  return {
    bind, cancel, isDragging: () => gesture !== null,
    syncMode() { for (const entry of bindings.values()) entry.sync(); },
    unbind(doc) { bindings.get(doc)?.stop(); bindings.delete(doc); },
    destroy() { cancel(); for (const entry of bindings.values()) entry.stop(); bindings.clear(); },
  };
}

const TH_THEME_STATES = ['base', 'focus', 'hover', 'active', 'disabled'];
const TH_THEME_EXCLUDED = '.mes,.mes_text,.mes_reasoning,[data-th-redaction-ui="mask"],[data-th-rule-redaction],.TH-redaction-rule-content';
const TH_THEME_SELECTORS = {
  input: 'input:not([type]),input[type="text"],input[type="number"],input[type="url"],input[type="search"],input[type="email"],input[type="password"],textarea,.th-section,.th-home-summary,.th-notice,.th-image-thumb,.th-touch-modes,.th-redaction-meter,.th-preview,[data-th-theme-role="input"]',
  button: 'button,.menu_button,.th-chip,[data-th-theme-role="button"]',
  select: 'select,[data-th-theme-role="select"]',
};
const TH_THEME_TRANSPARENT_GROUPS = '.th-section,.th-home-summary,.th-notice,.th-image-thumb,.th-preview,.th-touch-modes,.th-redaction-meter,.th-chip:not(button)';
const thThemeControllers = new Map();
const thThemeApplied = new WeakMap();
const thThemeVisibility = new WeakMap();

function thUiDocument(win = window) {
  let candidate = win, fallback = win.document, host = null, rank = 0;
  while (candidate) {
    try {
      const doc = candidate.document;
      if (doc.body) fallback = doc;
      const score = doc.querySelector('#chat,#send_form') ? 3 : typeof candidate.SillyTavern?.getContext === 'function' ? 2 : doc.querySelector('.drawer-content') ? 1 : 0;
      if (score && score >= rank) { host = doc; rank = score; }
      if (candidate.parent === candidate) break;
      candidate = candidate.parent;
    } catch { break; } // Keep the closest accessible host across an origin boundary.
  }
  return host ?? fallback;
}

function thThemeContext(contentEl) {
  let rootDoc = contentEl.ownerDocument ?? contentEl, rootWin = rootDoc.defaultView;
  try {
    let candidate = rootWin;
    while (candidate) {
      if (Array.from(candidate.document.querySelectorAll('.drawer-content')).some(drawer => !drawer.closest('.th-repo,' + TH_THEME_EXCLUDED))) {
        rootDoc = candidate.document; rootWin = rootDoc.defaultView;
      }
      if (candidate.parent === candidate) break;
      candidate = candidate.parent;
    }
  } catch {  }
  return { rootDoc, rootWin };
}

function thParseThemeColor(value, doc) {
  if (!value) return null;
  const raw = value.trim().toLowerCase();
  if (raw === 'transparent') return [0, 0, 0, 0];
  const hex = raw.match(/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/);
  if (hex) {
    const digits = hex[1].length < 5 ? [...hex[1]].map(char => char + char).join('') : hex[1];
    return [0, 2, 4].map(offset => parseInt(digits.slice(offset, offset + 2), 16)).concat(digits.length === 8 ? parseInt(digits.slice(6), 16) / 255 : 1);
  }
  const match = raw.match(/^rgba?\(([^)]+)\)$/);
  if (match) {
    const parts = match[1].split(/[\s,\/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const channels = parts.slice(0, 3).map(part => parseFloat(part) * (part.endsWith('%') ? 2.55 : 1));
      const alpha = parts[3] === undefined ? 1 : parseFloat(parts[3]) / (parts[3].endsWith('%') ? 100 : 1);
      if ([...channels, alpha].every(Number.isFinite)) return [...channels, Math.max(0, Math.min(1, alpha))];
    }
  }
  let probe;
  try {
    probe = doc.createElement('span'); probe.setAttribute('data-th-redaction-ui', 'theme-color-probe');
    probe.setAttribute('data-th-theme-owned', '');
    probe.style.setProperty('color', value, 'important');
    if (!probe.style.color) return null;
    probe.style.setProperty('display', 'none', 'important'); doc.body.append(probe);
    const parsed = doc.defaultView.getComputedStyle(probe).color;
    if (/^rgba?\(/i.test(parsed)) return thParseThemeColor(parsed, doc);
    const canvas = doc.createElement('canvas'); canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.fillStyle = parsed; context.fillRect(0, 0, 1, 1);
    const pixel = context.getImageData(0, 0, 1, 1).data;
    return [pixel[0], pixel[1], pixel[2], pixel[3] / 255];
  } catch { return null; } finally { probe?.remove(); }
}

const thThemeRgba = color => `rgba(${color.slice(0, 3).map(channel => Math.round(channel)).join(',')},${color[3]})`;
const thThemeLuma = color => .299 * color[0] + .587 * color[1] + .114 * color[2];
function thThemeComposite(color, behind) {
  return color.slice(0, 3).map((channel, index) => channel * color[3] + behind[index] * (1 - color[3])).concat(1);
}
function thThemeContrast(fg, bg) {
  const luminance = color => color.slice(0, 3).reduce((sum, channel, index) => {
    const n = channel / 255;
    return sum + (n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4) * [.2126, .7152, .0722][index];
  }, 0);
  const a = luminance(fg), b = luminance(bg);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}
function thThemeReadablePair(color, background, fallback, doc) {
  const backdrop = thParseThemeColor(fallback.bg, doc) ?? [32, 36, 43, 1];
  const bg = thParseThemeColor(background, doc);
  const visibleBg = thThemeComposite(bg ?? backdrop, backdrop);
  const fg = thParseThemeColor(color, doc);
  if (fg && thThemeContrast(thThemeComposite(fg, visibleBg), visibleBg) >= 4.5) return { color, bg: background };
  const candidates = [fallback.color, 'rgb(32, 36, 43)', 'rgb(245, 245, 245)'];
  const winner = candidates.map(candidate => ({ color: candidate, contrast: thThemeContrast(thParseThemeColor(candidate, doc) ?? [32, 36, 43, 1], visibleBg) })).sort((a, b) => b.contrast - a.contrast)[0];
  return { color: winner.color, bg: background };
}
function thThemeMix(bg, fg, amount, doc) {
  const a = thParseThemeColor(bg, doc), b = thParseThemeColor(fg, doc);
  return a && b ? thThemeRgba(a.map((channel, i) => i === 3 ? a[3] : channel * (1 - amount) + b[i] * amount)) : bg;
}

function thThemeSelectorList(text) {
  const selectors = []; let start = 0, depth = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') { i++; continue; }
    if (quote) { if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth--;
    else if (char === ',' && !depth) { selectors.push(text.slice(start, i).trim()); start = i + 1; }
  }
  selectors.push(text.slice(start).trim()); return selectors.filter(Boolean);
}
function thThemeStateSelector(selector) {
  let output = '', quote = '', brackets = 0;
  for (let i = 0; i < selector.length; i++) {
    const char = selector[i];
    if (char === '\\') { output += selector.slice(i, i + 2); i++; continue; }
    if (quote) { output += char; if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") quote = char;
    if (char === '[') brackets++; else if (char === ']') brackets--;
    const state = !quote && !brackets && char === ':' && selector[i - 1] !== ':' && selector.slice(i).match(/^:(hover|active|disabled|focus-visible|focus-within|focus)\b/i);
    if (state) { output += `[data-th-theme-state~="${state[1].toLowerCase()}"]`; i += state[0].length - 1; }
    else output += char;
  }
  return output + ':where([data-th-theme-probe])';
}

function thThemeProbeRules({ rootDoc, rootWin }) {
  const visited = new Set();
  function sheetRules(sheet) {
    if (!sheet || visited.has(sheet) || sheet.disabled || sheet.ownerNode?.hasAttribute?.('data-th-theme-owned')) return '';
    if (sheet.media?.mediaText && !rootWin.matchMedia(sheet.media.mediaText).matches) return '';
    visited.add(sheet);
    try { return rules(sheet.cssRules); } catch { return ''; } // Cross-origin CSSOM is intentionally inaccessible.
  }
  function rules(list, parents = null) {
    let output = '';
    for (const rule of Array.from(list ?? [])) {
      if (rule.type === 3) { output += sheetRules(rule.styleSheet); continue; }
      if (rule.selectorText) {
        const own = thThemeSelectorList(rule.selectorText);
        const selectors = parents ? parents.flatMap(parent => own.map(selector => selector.includes('&') ? selector.replace(/&/g, parent) : parent + ' ' + selector)) : own;
        const declarations = Array.from(rule.style ?? []).filter(property => property.startsWith('--') || /^(color|background(?:-.+)?|border(?:-.+)?|box-shadow|outline-color)$/.test(property)).map(property => `${property}:${rule.style.getPropertyValue(property)}${rule.style.getPropertyPriority(property) ? ' !important' : ''};`).join('');
        const targets = selectors.filter(selector => !selector.includes('::') && !/:(before|after)\b/.test(selector)).map(thThemeStateSelector);
        if (declarations && targets.length) output += `${targets.join(',')}{${declarations}}`;
        if (rule.cssRules) output += rules(rule.cssRules, selectors);
      } else if (rule.cssRules) {
        const prefix = rule.cssText.slice(0, rule.cssText.indexOf('{')).trim();
        if (/^@media\b/i.test(prefix) && !rootWin.matchMedia(rule.conditionText).matches) continue;
        if (/^@supports\b/i.test(prefix) && !rootWin.CSS.supports(rule.conditionText)) continue;
        const nested = rules(rule.cssRules, parents);
        if (nested) output += `${prefix}{${nested}}`;
      }
    }
    return output;
  }
  return [...Array.from(rootDoc.styleSheets), ...Array.from(rootDoc.adoptedStyleSheets ?? [])].map(sheetRules).join('\n');
}

function thThemeAuthoredPicker(context, probe) {
  const found = new Set(), visited = new Set(), { rootDoc: doc, rootWin: win } = context;
  const visitSheet = sheet => {
    if (!sheet || visited.has(sheet) || sheet.disabled || sheet.ownerNode?.hasAttribute?.('data-th-theme-owned')) return;
    if (sheet.media?.mediaText && !win.matchMedia(sheet.media.mediaText).matches) return;
    visited.add(sheet); try { visitRules(sheet.cssRules); } catch {  }
  };
  function visitRules(list, parents = null) {
    for (const rule of Array.from(list ?? [])) {
      if (rule.type === 3) { visitSheet(rule.styleSheet); continue; }
      if (rule.selectorText) {
        const own = thThemeSelectorList(rule.selectorText);
        const selectors = parents ? parents.flatMap(parent => own.map(selector => selector.includes('&') ? selector.replace(/&/g, parent) : parent + ' ' + selector)) : own;
        if (selectors.some(selector => {
          if (!selector.endsWith('::picker(select)')) return false;
          try { return probe.matches(selector.slice(0, -'::picker(select)'.length)); } catch { return false; }
        })) for (const property of Array.from(rule.style ?? [])) {
          if (property === 'color') found.add('color');
          if (property === 'background' || property === 'background-color') found.add('bg');
          if (/^border(?:-(?:color|(?:top|right|bottom|left)(?:-color)?))?$/.test(property)) found.add('border');
          if (property === 'border-radius' || /^border-.+-radius$/.test(property)) found.add('radius');
          if (property === 'box-shadow') found.add('shadow');
        }
        if (rule.cssRules) visitRules(rule.cssRules, selectors);
      } else if (rule.cssRules) {
        if (rule.type === 4 && !win.matchMedia(rule.conditionText).matches) continue;
        if (rule.type === 12 && !win.CSS.supports(rule.conditionText)) continue;
        visitRules(rule.cssRules, parents);
      }
    }
  }
  for (const sheet of [...Array.from(doc.styleSheets), ...Array.from(doc.adoptedStyleSheets ?? [])]) visitSheet(sheet);
  return found;
}

function thReadThemeSnapshot(context, { controls = true } = {}) {
  const { rootDoc: doc, rootWin: win } = context;
  const samples = Array.from(doc.querySelectorAll('.drawer-content')).filter(element => !element.closest('.th-repo,' + TH_THEME_EXCLUDED));
  const drawer = samples[0], cs = drawer ? win.getComputedStyle(drawer) : win.getComputedStyle(doc.body);
  const htmlCs = win.getComputedStyle(doc.documentElement);
  const token = (name, fallback) => cs.getPropertyValue(name).trim() || htmlCs.getPropertyValue(name).trim() || fallback;
  const color = drawer ? cs.color : token('--SmartThemeBodyColor', cs.color || '#e7e9ed');
  const parsedBg = thParseThemeColor(token('--SmartThemeBlurTintColor', cs.backgroundColor || '#20242b'), doc) ?? [32, 36, 43, 1];
  parsedBg[3] = Math.max(parsedBg[3], .82);
  const parsedFg = thParseThemeColor(color, doc);
  let bg = thThemeRgba(parsedBg);
  if (parsedFg && thThemeLuma(parsedBg) < 128 && thThemeLuma(parsedFg) < 128) bg = 'rgba(255, 255, 255, 0.88)';
  else if (parsedFg && thThemeLuma(parsedBg) > 180 && thThemeLuma(parsedFg) > 180) bg = 'rgba(32, 36, 43, 0.88)';
  const tokens = Object.fromEntries(['--SmartThemeBlurTintColor', '--SmartThemeBodyColor', '--SmartThemeEmColor', '--SmartThemeQuoteColor', '--SmartThemeBorderColor', '--SmartThemeShadowColor', '--SmartThemeBlurStrength', '--SmartThemeUnderlineColor', '--mainFontFamily'].map(name => [name, token(name, '')]).filter(([, value]) => value));
  const snapshot = { ...context, color, bg, tokens, image: 'none', size: 'auto', position: 'center', repeat: 'no-repeat', controls: {}, accent: token('--SmartThemeQuoteColor', '#9ebcf3') };
  for (const sample of samples) {
    const style = win.getComputedStyle(sample);
    if (style.backgroundImage && style.backgroundImage !== 'none') {
      Object.assign(snapshot, { image: style.backgroundImage, size: style.backgroundSize || 'cover', position: style.backgroundPosition || 'center', repeat: style.backgroundRepeat || 'no-repeat' }); break;
    }
  }
  if (!drawer || !controls) return snapshot;
  const drawerBg = thParseThemeColor(cs.backgroundColor, doc);
  const fallback = { color, bg: drawerBg?.[3] > 0 ? cs.backgroundColor : bg };
  let stateStyle, optionHost;
  const probes = [], ancestors = [];
  for (let element = drawer; element; element = element.parentElement) ancestors.push({ element, state: element.getAttribute('data-th-theme-state') });
  try {
    stateStyle = doc.createElement('style'); stateStyle.setAttribute('data-th-theme-owned', '');
    stateStyle.setAttribute('data-th-redaction-ui', 'theme-state-probe');
    stateStyle.textContent = thThemeProbeRules(context); doc.head.append(stateStyle);
    for (const kind of ['input', 'number', 'url', 'textarea', 'button', 'select', 'option']) {
      const probe = doc.createElement(kind === 'button' ? 'div' : kind === 'number' || kind === 'url' ? 'input' : kind);
      probe.setAttribute('data-th-theme-probe', kind); probe.setAttribute('data-th-theme-owned', '');
      probe.setAttribute('data-th-redaction-ui', 'theme-control-probe'); probe.setAttribute('aria-hidden', 'true'); probe.tabIndex = -1;
      probe.style.cssText = 'position:absolute!important;left:-9999px!important;top:-9999px!important;pointer-events:none!important;opacity:0!important;width:1px!important;height:1px!important;transition:none!important;animation:none!important;';
      if (kind === 'button') { probe.className = 'menu_button'; probe.textContent = 'x'; }
      else if (['input', 'number', 'url'].includes(kind)) { probe.type = kind === 'input' ? 'text' : kind; probe.className = 'text_pole'; }
      else if (kind === 'textarea') probe.className = 'text_pole';
      probes.push(probe);
      if (kind === 'option') {
        const select = doc.createElement('select'); optionHost = select;
        select.setAttribute('data-th-theme-owned', ''); select.setAttribute('data-th-theme-probe', 'option-host');
        select.setAttribute('data-th-theme-state', 'base'); select.setAttribute('data-th-redaction-ui', 'theme-control-probe');
        select.style.cssText = probes.find(element => element.tagName === 'SELECT').style.cssText;
        drawer.append(select); select.append(probe);
        select.selectedIndex = -1;
      }
      else drawer.append(probe);
      snapshot.controls[kind] = {};
    }
    for (const state of TH_THEME_STATES) {
      const forcedState = state === 'active' ? 'hover active' : state === 'focus' ? 'focus focus-visible focus-within' : state;
      for (const { element } of ancestors) element.setAttribute('data-th-theme-state', forcedState);
      for (const probe of probes) {
        probe.setAttribute('data-th-theme-state', forcedState);
        if ('disabled' in probe) probe.disabled = state === 'disabled';
        probe.toggleAttribute('disabled', state === 'disabled'); probe.classList.toggle('disabled', state === 'disabled');
      }
      for (const probe of probes) {
        const kind = probe.getAttribute('data-th-theme-probe'), states = snapshot.controls[kind];
        const style = win.getComputedStyle(probe), rawBg = style.backgroundColor, parsed = thParseThemeColor(rawBg, doc);
        const inputDefault = ['input', 'number', 'url', 'textarea'].includes(kind) && parsed && parsed[3] === 1 && parsed.slice(0, 3).every(channel => channel === 255);
        const behind = kind === 'option' ? snapshot.controls.select.base : fallback;
        const chosenBg = !parsed || parsed[3] === 0 || inputDefault ? behind.bg : rawBg;
        states[state] = thThemeReadablePair(style.color || behind.color, chosenBg, behind, doc);
        if ((state === 'hover' || state === 'active') && states[state].bg === states.base.bg && states[state].color === states.base.color) {
          states[state] = thThemeReadablePair(states[state].color, thThemeMix(states.base.bg, states.base.color, state === 'hover' ? .08 : .15, doc), behind, doc);
        }
      }
    }
    for (const { element } of ancestors) element.setAttribute('data-th-theme-state', 'base');
    for (const probe of probes) {
      probe.removeAttribute('disabled'); probe.classList.remove('disabled');
      if ('disabled' in probe) probe.disabled = false;
      probe.setAttribute('data-th-theme-state', 'base');
    }
    for (const probe of probes) {
      const kind = probe.getAttribute('data-th-theme-probe'), states = snapshot.controls[kind];
      if (kind === 'option') {
        probe.disabled = false; probe.removeAttribute('disabled'); probe.classList.remove('disabled'); probe.setAttribute('data-th-theme-state', 'base'); probe.selected = true;
        for (const { element } of ancestors) element.setAttribute('data-th-theme-state', 'base');
        const selected = win.getComputedStyle(probe), parsed = thParseThemeColor(selected.backgroundColor, doc), behind = snapshot.controls.select.base;
        states.selected = thThemeReadablePair(selected.color, parsed?.[3] > 0 ? selected.backgroundColor : behind.bg, behind, doc);
      }
      if (kind === 'select') {
        probe.disabled = false; probe.removeAttribute('disabled'); probe.classList.remove('disabled'); probe.setAttribute('data-th-theme-state', 'base');
        const picker = win.CSS?.supports?.('appearance', 'base-select') ? win.getComputedStyle(probe, '::picker(select)') : null;
        const authored = picker ? thThemeAuthoredPicker(context, probe) : new Set();
        const pickerBg = thParseThemeColor(picker?.backgroundColor, doc);
        const pair = thThemeReadablePair(authored.has('color') ? picker.color : states.base.color, authored.has('bg') && pickerBg?.[3] > 0 ? picker.backgroundColor : states.base.bg, states.base, doc);
        snapshot.picker = { ...pair, border: authored.has('border') ? picker.borderColor : cs.borderColor, radius: authored.has('radius') ? picker.borderRadius : '8px', shadow: authored.has('shadow') ? picker.boxShadow : `0 6px 20px ${token('--SmartThemeShadowColor', '#0006')}` };
      }
    }
  } finally {
    for (const probe of probes.reverse()) probe.remove(); optionHost?.remove(); stateStyle?.remove();
    for (const { element, state } of ancestors) if (state === null) element.removeAttribute('data-th-theme-state'); else element.setAttribute('data-th-theme-state', state);
  }
  return snapshot;
}

function thThemeRestoreProperty(element, property, entry) {
  if (element.style.getPropertyValue(property) !== entry.last || element.style.getPropertyPriority(property) !== 'important') return;
  if (entry.value) element.style.setProperty(property, entry.value, entry.priority); else element.style.removeProperty(property);
}
function thThemeApplyPlan(surface, plan, kinds) {
  const previous = thThemeApplied.get(surface) ?? { elements: new Map(), kinds: new Map() };
  for (const [element, properties] of previous.elements) {
    for (const [property, entry] of properties) if (!plan.get(element)?.has(property)) { thThemeRestoreProperty(element, property, entry); properties.delete(property); }
    if (!properties.size) previous.elements.delete(element);
  }
  for (const [element, properties] of plan) {
    const saved = previous.elements.get(element) ?? new Map();
    for (const [property, value] of properties) {
      const entry = saved.get(property) ?? { value: element.style.getPropertyValue(property), priority: element.style.getPropertyPriority(property) };
      if (element.style.getPropertyValue(property) !== value || element.style.getPropertyPriority(property) !== 'important') element.style.setProperty(property, value, 'important');
      entry.last = element.style.getPropertyValue(property); saved.set(property, entry);
    }
    previous.elements.set(element, saved);
  }
  for (const [element, original] of previous.kinds) if (!kinds.has(element)) {
    if (original === null) element.removeAttribute('data-th-theme-kind'); else element.setAttribute('data-th-theme-kind', original);
    previous.kinds.delete(element);
  }
  for (const [element, kind] of kinds) {
    if (!previous.kinds.has(element)) previous.kinds.set(element, element.getAttribute('data-th-theme-kind'));
    if (element.getAttribute('data-th-theme-kind') !== kind) element.setAttribute('data-th-theme-kind', kind);
  }
  if (plan.size || kinds.size) thThemeApplied.set(surface, previous); else thThemeApplied.delete(surface);
}

function syncDialogTheme(contentEl, options = {}) {
  if (!contentEl?.isConnected || contentEl.closest(TH_THEME_EXCLUDED) || !contentEl.closest('.th-repo')) return false;
  if (contentEl.closest('.no-theme-sync')) { thThemeApplyPlan(contentEl, new Map(), new Map()); return false; }
  try {
    const snapshot = options.snapshot ?? thReadThemeSnapshot(thThemeContext(contentEl));
    const skipBg = options.skipBg === true || !!contentEl.closest('.drawer-content');
    const plan = new Map(), kinds = new Map();
    const write = (element, property, value) => { const properties = plan.get(element) ?? new Map(); properties.set(property, value); plan.set(element, properties); };
    const tokenRoot = contentEl.closest('.th-repo');
    for (const [property, value] of Object.entries(snapshot.tokens ?? {})) write(tokenRoot, property, value);
    write(tokenRoot, '--th-accent', snapshot.accent);
    if (tokenRoot !== contentEl) {
      write(tokenRoot, '--th-fg', snapshot.color);
      write(tokenRoot, '--th-muted', `color-mix(in srgb,${snapshot.color} 76%,${snapshot.bg})`);
      if (!skipBg) write(tokenRoot, '--th-bg', snapshot.bg);
    }
    if (!skipBg) {
      for (const [property, value] of Object.entries({ '--th-bg': snapshot.bg, color: 'var(--th-fg)', 'background-color': 'var(--th-bg)', 'background-image': snapshot.image, 'background-size': snapshot.size, 'background-position': snapshot.position, 'background-repeat': snapshot.repeat })) write(contentEl, property, value);
    }
    write(contentEl, '--th-fg', snapshot.color);
    write(contentEl, '--th-muted', `color-mix(in srgb,${snapshot.color} 76%,${snapshot.bg})`);
    const accentPair = snapshot.accentPair ??= thThemeReadablePair(snapshot.color, snapshot.accent, snapshot, snapshot.rootDoc);
    write(contentEl, '--th-accent-fg', accentPair.color);
    for (const role of ['input', 'button', 'select']) {
      const selector = TH_THEME_SELECTORS[role] + (options.selectors?.[role] ? ',' + options.selectors[role] : '');
      const targets = [...(contentEl.matches(selector) ? [contentEl] : []), ...contentEl.querySelectorAll(selector)];
      for (const element of targets) {
        if (element.closest('.no-theme-sync,' + TH_THEME_EXCLUDED)) continue;
        const kind = role === 'input' ? element.tagName === 'TEXTAREA' ? 'textarea' : element.matches('input[type="number"]') ? 'number' : element.matches('input[type="url"]') ? 'url' : 'input' : role;
        const states = snapshot.controls[kind]; if (!states) continue;
        kinds.set(element, kind);
        const close = element.classList.contains('th-close-button');
        const group = element.matches(TH_THEME_TRANSPARENT_GROUPS);
        const navRow = element.matches('.th-nav-row,.th-rule-open');
        const shortcut = element.matches('.th-shortcuts > .th-nav-row');
        for (const state of TH_THEME_STATES) {
          const transparent = close || group || navRow && !['hover', 'active'].includes(state);
          write(element, '--th-color-' + state, transparent || shortcut ? snapshot.color : states[state].color);
          write(element, '--th-bg-' + state, shortcut ? `color-mix(in srgb,${snapshot.color} ${state === 'active' ? 14 : state === 'hover' ? 10 : 6}%,transparent)` : transparent ? 'transparent' : states[state].bg);
        }
        write(element, 'color', 'var(--th-state-fg,var(--th-color-base))');
        write(element, 'background-color', close || group ? 'transparent' : 'var(--th-state-bg,var(--th-bg-base))');
        write(element, 'background-image', 'none');
        write(element, 'background-clip', 'border-box'); write(element, '-webkit-text-fill-color', 'currentColor');
        if (role === 'select' && snapshot.picker) {
          for (const [property, value] of Object.entries(snapshot.picker)) write(element, '--th-picker-' + property, value);
          for (const option of element.querySelectorAll('option')) {
            if (option.closest('.no-theme-sync')) continue;
            kinds.set(option, 'option');
            for (const state of TH_THEME_STATES) { write(option, '--th-color-' + state, snapshot.controls.option[state].color); write(option, '--th-bg-' + state, snapshot.controls.option[state].bg); }
            write(option, '--th-color-selected', snapshot.controls.option.selected.color); write(option, '--th-bg-selected', snapshot.controls.option.selected.bg);
            write(option, 'color', 'var(--th-state-fg,var(--th-color-base))'); write(option, 'background-color', 'var(--th-state-bg,var(--th-bg-base))'); write(option, 'background-image', 'none');
          }
        }
      }
    }
    thThemeApplyPlan(contentEl, plan, kinds); return true;
  } catch (error) { console.warn('名称替换：主题同步失败', error); return false; }
}

function thHideThemeSurface(root) {
  let entry = thThemeVisibility.get(root);
  if (!entry) { entry = { value: root.style.getPropertyValue('visibility'), priority: root.style.getPropertyPriority('visibility'), frame: null }; thThemeVisibility.set(root, entry); }
  if (entry.frame !== null) root.ownerDocument.defaultView.cancelAnimationFrame(entry.frame);
  entry.frame = null; root.style.setProperty('visibility', 'hidden', 'important');
}
function thCancelThemeReveal(root) {
  const entry = thThemeVisibility.get(root); if (!entry) return;
  if (entry.frame !== null) root.ownerDocument.defaultView.cancelAnimationFrame(entry.frame);
  if (entry.value) root.style.setProperty('visibility', entry.value, entry.priority); else root.style.removeProperty('visibility');
  thThemeVisibility.delete(root);
}

function thThemeController(context) {
  if (thThemeControllers.has(context.rootDoc)) return thThemeControllers.get(context.rootDoc);
  const { rootDoc: doc, rootWin: win } = context;
  const surfaces = new Set(), stops = [];
  let snapshot = null, palette = null, timer = null, disposed = false, samplingPasses = 0;
  const current = (controls = true) => {
    if (!controls) return palette ??= thReadThemeSnapshot(context, { controls: false });
    if (!snapshot) { snapshot = thReadThemeSnapshot(context); samplingPasses++; }
    return snapshot;
  };
  const schedule = () => {
    if (disposed) return;
    snapshot = null; palette = null; if (timer !== null) win.clearTimeout(timer);
    timer = win.setTimeout(() => { timer = null; for (const surface of surfaces) surface.sync(); }, 300);
  };
  const isOwn = node => (node?.nodeType === 1 ? node : node?.parentElement)?.closest?.('[data-th-theme-owned],[data-th-redaction-ui]');
  const observer = win.MutationObserver ? new win.MutationObserver(mutations => {
    if (mutations.some(mutation => !isOwn(mutation.target) && (mutation.type !== 'childList' || [...mutation.addedNodes, ...mutation.removedNodes].some(node => !isOwn(node))))) schedule();
  }) : null;
  observer?.observe(doc.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
  observer?.observe(doc.body, { attributes: true, attributeFilter: ['style', 'class'] });
  observer?.observe(doc.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'media', 'disabled', 'style'] });
  const drawerObserver = win.MutationObserver ? new win.MutationObserver(schedule) : null;
  const watchDrawers = () => { drawerObserver?.disconnect(); for (const drawer of doc.querySelectorAll('.drawer-content')) if (!drawer.closest('.th-repo,' + TH_THEME_EXCLUDED)) drawerObserver?.observe(drawer, { attributes: true, attributeFilter: ['style', 'class'] }); };
  watchDrawers();
  const structureObserver = win.MutationObserver ? new win.MutationObserver(mutations => {
    const relevant = mutations.some(mutation => !mutation.target.closest?.('.th-repo,#chat,' + TH_THEME_EXCLUDED) && [...mutation.addedNodes, ...mutation.removedNodes].some(node => node.nodeType === 1 && !isOwn(node) && !node.matches('.th-repo') && (node.matches('.drawer-content') || node.querySelector('.drawer-content'))));
    if (relevant) { watchDrawers(); schedule(); }
  }) : null;
  structureObserver?.observe(doc.body, { childList: true, subtree: true });
  const onLoad = event => { if (event.target?.tagName === 'LINK' && event.target.rel === 'stylesheet') schedule(); };
  doc.addEventListener('load', onLoad, true); stops.push(() => doc.removeEventListener('load', onLoad, true));
  win.addEventListener('resize', schedule, { passive: true }); stops.push(() => win.removeEventListener('resize', schedule));
  const controller = { surfaces, current, get samplingPasses() { return samplingPasses; }, dispose() {
    if (disposed) return; disposed = true; observer?.disconnect(); drawerObserver?.disconnect(); structureObserver?.disconnect(); if (timer !== null) win.clearTimeout(timer);
    for (const stop of stops) stop(); thThemeControllers.delete(doc);
  } };
  thThemeControllers.set(doc, controller); return controller;
}

function thRegisterThemeSurface(contentEl, options = {}) {
  const visibilityRoot = options.visibilityRoot ?? contentEl;
  const controller = thThemeController(thThemeContext(contentEl));
  contentEl.setAttribute('data-th-theme-surface', '');
  let disposed = false;
  const binding = {
    element: contentEl,
    prepare() { if (!disposed) controller.current(); },
    sync() {
      if (disposed || !contentEl.isConnected) return false;
      const synced = syncDialogTheme(contentEl, { ...options, snapshot: controller.current(options.sampleControls?.() !== false) });
      if (synced) options.onSync?.(contentEl);
      return synced;
    },
    reveal() {
      if (disposed) return; thHideThemeSurface(visibilityRoot); binding.sync();
      const entry = thThemeVisibility.get(visibilityRoot);
      entry.frame = visibilityRoot.ownerDocument.defaultView.requestAnimationFrame(() => thCancelThemeReveal(visibilityRoot));
    },
    hide() { thCancelThemeReveal(visibilityRoot); },
    destroy() {
      if (disposed) return; disposed = true; thCancelThemeReveal(visibilityRoot);
      thThemeApplyPlan(contentEl, new Map(), new Map()); contentEl.removeAttribute('data-th-theme-surface');
      controller.surfaces.delete(binding); if (!controller.surfaces.size) controller.dispose();
    },
  };
  controller.surfaces.add(binding); binding.sync(); return binding;
}

function thDestroyThemeUi(doc) {
  for (const controller of Array.from(thThemeControllers.values())) for (const surface of Array.from(controller.surfaces)) if (surface.element.ownerDocument === doc) surface.destroy();
}

const TH_THEME_TARGET = ':is(.th-repo[data-th-theme-kind],.th-repo [data-th-theme-kind])';
const TH_THEME_SELECT = ':is(select.th-repo,.th-repo select)';
const TH_THEME_CSS = `
.th-repo,.th-repo :where(*){background-clip:border-box!important;-webkit-background-clip:border-box!important;-webkit-text-fill-color:currentColor!important}
.th-repo .th-nav-copy,.th-repo .th-nav-copy>span{background:none!important;box-shadow:none!important}
.th-repo .th-close-button,.th-repo .th-close-button:where(:hover,:active,:focus,:disabled){background:none!important;border-color:transparent!important;box-shadow:none!important}
.th-repo [class*="fa-"]{font-family:"Font Awesome 6 Free"!important;font-weight:900!important;font-style:normal!important;color:var(--th-fa-color,inherit)!important;background:none!important;background-image:none!important;width:var(--th-fa-width,auto)!important;height:var(--th-fa-height,auto)!important}
${TH_THEME_TARGET}{--th-state-fg:var(--th-color-base)!important;--th-state-bg:var(--th-bg-base)!important}
@supports(appearance:base-select){${TH_THEME_TARGET}:where([data-th-theme-kind=option]):where(:checked){--th-state-fg:var(--th-color-selected,var(--th-color-base))!important;--th-state-bg:var(--th-bg-selected,var(--th-bg-base))!important}}
${TH_THEME_TARGET}:where(:focus-visible){--th-state-fg:var(--th-color-focus)!important;--th-state-bg:var(--th-bg-focus)!important}
@media(hover:hover){${TH_THEME_TARGET}:where(:hover){--th-state-fg:var(--th-color-hover)!important;--th-state-bg:var(--th-bg-hover)!important}}
${TH_THEME_TARGET}:where(:active){--th-state-fg:var(--th-color-active)!important;--th-state-bg:var(--th-bg-active)!important}
${TH_THEME_TARGET}:where(:disabled,[disabled],.disabled,[aria-disabled=true]){--th-state-fg:var(--th-color-disabled)!important;--th-state-bg:var(--th-bg-disabled)!important}
${TH_THEME_TARGET}:where([data-th-theme-kind=button]):is(.th-primary,.th-active,[aria-pressed=true]){--th-state-fg:var(--th-accent-fg,var(--th-fg))!important;--th-state-bg:var(--th-accent)!important}
@media(hover:hover){${TH_THEME_TARGET}:where([data-th-theme-kind=button]):is(.th-primary,.th-active,[aria-pressed=true]):hover{--th-state-bg:color-mix(in srgb,var(--th-accent) 88%,var(--th-accent-fg))!important}}
${TH_THEME_TARGET}:where([data-th-theme-kind=button]):is(.th-primary,.th-active,[aria-pressed=true]):active{--th-state-bg:color-mix(in srgb,var(--th-accent) 78%,var(--th-accent-fg))!important}
${TH_THEME_TARGET}:where([data-th-theme-kind=button]):is(.th-primary,.th-active,[aria-pressed=true]):disabled{--th-state-fg:var(--th-color-disabled)!important;--th-state-bg:var(--th-bg-disabled)!important}
${TH_THEME_TARGET} .th-muted,${TH_THEME_TARGET}>.fa-solid{color:inherit!important}
${TH_THEME_TARGET}>.fa-solid{--th-fa-color:inherit!important}
${TH_THEME_TARGET} .th-muted{opacity:.76}
.th-repo [data-th-fa]:not(#th-theme-icon-guard):not(#th-theme-icon-guard)::before{content:var(--th-fa-glyph)!important;font-family:"Font Awesome 6 Free"!important;font-weight:900!important;color:inherit!important;background:none!important;background-image:none!important;background-clip:border-box!important;-webkit-background-clip:border-box!important;width:auto!important;height:auto!important;-webkit-text-fill-color:currentColor!important}
${TH_THEME_SELECT},${TH_THEME_SELECT}:where(:hover,:active,:focus,:disabled){background-image:none!important;background-repeat:no-repeat!important}
.th-repo .th-effect-select>.fa-chevron-down{display:none!important}
@supports(appearance:base-select){
  ${TH_THEME_SELECT},${TH_THEME_SELECT}::picker(select){appearance:base-select!important}
  ${TH_THEME_SELECT}{position:relative;white-space:nowrap;padding-inline-end:24px}
  ${TH_THEME_SELECT}::picker(select){background-color:var(--th-picker-bg,var(--th-bg))!important;color:var(--th-picker-color,var(--th-fg))!important;background-image:none!important;background-repeat:no-repeat!important;border:1px solid var(--th-picker-border,var(--th-border));border-radius:var(--th-picker-radius,8px);box-shadow:var(--th-picker-shadow,0 6px 20px var(--th-shadow));padding:4px;max-height:min(320px,60vh);overflow:auto;font:inherit}
  ${TH_THEME_SELECT}::picker-icon{position:absolute;inset-inline-end:8px;top:50%;transform:translateY(-50%);background:none!important;color:inherit!important;margin:0;font-size:10px}
  ${TH_THEME_SELECT} option{border-radius:5px;padding:7px 9px;font:inherit}
  ${TH_THEME_SELECT} option::checkmark{display:none!important}
}
@supports not (appearance:base-select){${TH_THEME_SELECT}{appearance:auto!important;-webkit-appearance:menulist!important;background-image:none!important}}
`;

const TH_STORAGE_KEY = 'repo_redaction';
const TH_IMAGE_FOLDER = 'repo-redaction';
const TH_STORAGE_VERSION = 1;
const TH_SETTINGS_FILE = 'repo-redaction-settings.json';
const TH_SETTINGS_PATH = '/user/files/' + TH_SETTINGS_FILE;
const thUploadedImages = new Map();
let thStorageHost = null;

function thTavernStorageHost() {
  if (thStorageHost) return thStorageHost;
  const windows = [window];
  try {
    let parentWindow = window;
    while (parentWindow.parent !== parentWindow) {
      const next = parentWindow.parent;
      void next.document;
      windows.unshift(next); parentWindow = next;
    }
  } catch {}
  for (const hostWindow of windows) {
    const candidates = [hostWindow.SillyTavern];
    if (hostWindow === window && typeof SillyTavern !== 'undefined') candidates.push(SillyTavern);
    for (const candidate of candidates) {
      try {
        const context = typeof candidate?.getContext === 'function' ? candidate.getContext() : candidate;
        if (context?.extensionSettings && typeof context.getRequestHeaders === 'function') {
          return (thStorageHost = { window: hostWindow, context });
        }
      } catch {}
    }
  }
  throw new Error('酒馆未提供账号文件保存接口，请更新酒馆和酒馆助手后重试。');
}

function thStorageFailure(error, operation, { timedOut = false, navigating = false, canceled = false, timeout = 30000 } = {}) {
  if (error?.storageCode) return error;
  const aborted = error?.name === 'AbortError' || error?.code === 20 || /\boperation (?:was )?aborted\b/i.test(error?.message ?? '');
  let message, code;
  if (timedOut) { code = 'timeout'; message = operation + '超时（' + timeout / 1000 + ' 秒），连接较慢，请稍后重试。'; }
  else if (navigating) { code = 'navigation'; message = '页面已切换，' + operation + '已中断，本次结果尚未确认。'; }
  else if (aborted || canceled) { code = canceled ? 'canceled' : 'interrupted'; message = operation + '被取消，本次结果尚未确认，请重试。'; }
  else if (error?.name === 'TypeError') { code = 'network'; message = operation + '失败，请检查酒馆连接后重试。'; }
  else return error;
  const failure = new Error(message); failure.cause = error; failure.storageCode = code;
  return failure;
}

async function thStorageRequest(path, options = {}, readResponse = response => response) {
  const host = thTavernStorageHost(), upload = path === '/api/images/upload' || path === '/api/files/upload';
  const { signal: externalSignal, storageOperation, storageTimeout, ...requestOptions } = options;
  const timeout = storageTimeout ?? (upload ? 60000 : 30000);
  const operation = storageOperation ?? (upload ? '上传图片' : path === TH_SETTINGS_PATH ? '读取名称替换配置' : '读取备份图片');
  const safeRead = ['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase());
  let activeController = null, navigating = false, canceled = !!externalSignal?.aborted;
  const onNavigation = () => { navigating = true; activeController?.abort(); };
  const onCancel = () => { canceled = true; activeController?.abort(); };
  host.window.addEventListener('pagehide', onNavigation, { once: true });
  externalSignal?.addEventListener('abort', onCancel, { once: true });
  try {
    for (let attempt = 0; ; attempt++) {
      if (navigating || canceled) throw thStorageFailure(new host.window.DOMException('The operation was aborted.', 'AbortError'), operation, { navigating, canceled });
      const controller = new host.window.AbortController(); activeController = controller;
      let timedOut = false, failure;
      const timer = host.window.setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
      try {
        const response = await host.window.fetch(new host.window.URL(path, host.window.location.href).href, {
          credentials: 'same-origin', cache: 'no-store',
          ...requestOptions, headers: { ...host.context.getRequestHeaders(), ...options.headers }, signal: controller.signal,
        });
        return await readResponse(response);
      } catch (error) { failure = thStorageFailure(error, operation, { timedOut, navigating, canceled, timeout }); }
      finally { host.window.clearTimeout(timer); activeController = null; }
      if (!safeRead || attempt || !['timeout', 'network', 'interrupted'].includes(failure?.storageCode)) throw failure;
      await new Promise(resolve => host.window.setTimeout(resolve, 250));
    }
  } finally { host.window.removeEventListener('pagehide', onNavigation); externalSignal?.removeEventListener('abort', onCancel); }
}

function thStoredImagePath(source) {
  if (typeof source !== 'string' || !source || /^data:/i.test(source)) return null;
  try {
    const host = thTavernStorageHost(), base = new host.window.URL(host.window.location.href);
    const url = new host.window.URL(source, base);
    if (url.origin !== base.origin) return null;
    const path = url.pathname;
    if (/^\/user\/images\/repo-redaction\/[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(path) ||
        /^\/user\/files\/repo-redaction-image-[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(path)) return path;
  } catch {}
  return null;
}

function thImageFields(value) {
  const fields = [];
  for (const key of ['user_image_url', 'char_image_url']) if (typeof value[key] === 'string') fields.push([value, key]);
  for (const profile of value.custom_profiles ?? []) {
    for (const rule of profile.rules ?? []) if (typeof rule.image_url === 'string') fields.push([rule, 'image_url']);
  }
  return fields;
}

function thBlobDataUrl(blob) {
  const host = thTavernStorageHost();
  return new Promise((resolve, reject) => {
    const reader = new host.window.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(new Error('图片文件读取失败。'));
    reader.readAsDataURL(blob);
  });
}

async function thUploadDataImage(source) {
  if (thUploadedImages.has(source)) return thUploadedImages.get(source);
  const task = (async () => {
    const match = source.match(/^data:(image\/[a-zA-Z0-9.+-]+)((?:;[^,]*)?),(.*)$/s);
    if (!match) throw new Error('图片数据格式无效。');
    const host = thTavernStorageHost();
    const formats = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/x-ms-bmp': 'bmp', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico' };
    const format = formats[match[1].toLowerCase()];
    if (!format) throw new Error('酒馆不支持保存这种图片格式。');
    let data = match[3];
    if (/;base64(?:;|$)/i.test(match[2])) {
      data = data.replace(/\s/g, '');
      host.window.atob(data);
    } else {
      const bytes = new host.window.TextEncoder().encode(decodeURIComponent(data));
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      data = host.window.btoa(binary);
    }
    const bytes = new Uint32Array(4); host.window.crypto.getRandomValues(bytes);
    const id = Array.from(bytes, value => value.toString(16).padStart(8, '0')).join('');
    const nativeImage = ['png', 'jpg', 'gif', 'webp', 'bmp'].includes(format);
    const { response, result } = await thStorageRequest(nativeImage ? '/api/images/upload' : '/api/files/upload', {
      method: 'POST', body: JSON.stringify(nativeImage
        ? { image: data, format, ch_name: TH_IMAGE_FOLDER, filename: 'image-' + id }
        : { name: 'repo-redaction-image-' + id + '.' + format, data }),
    }, async response => ({ response, result: response.ok ? await response.json() : null }));
    if (!response.ok) throw new Error('图片保存到酒馆用户目录失败，请检查连接后重试。');
    const path = thStoredImagePath(result.path);
    if (!path) throw new Error('酒馆返回了无效的图片文件路径。');
    return path;
  })();
  thUploadedImages.set(source, task);
  try { return await task; }
  catch (error) { thUploadedImages.delete(source); throw error; }
}

async function thSaveImageReferences(value) {
  const copy = structuredClone(value);
  for (const [object, key] of thImageFields(copy)) {
    object[key] = object[key].trim();
    if (/^data:/i.test(object[key])) object[key] = await thUploadDataImage(object[key]);
    else object[key] = thStoredImagePath(object[key]) ?? object[key];
  }
  return copy;
}

async function thExportImageReferences(value) {
  const copy = structuredClone(value), images = new Map();
  for (const [object, key] of thImageFields(copy)) {
    const path = thStoredImagePath(object[key]);
    if (!path) continue;
    if (!images.has(path)) {
      const { response, blob } = await thStorageRequest(path, {}, async response => ({ response, blob: response.ok ? await response.blob() : null }));
      if (!response.ok) throw new Error('备份所需的图片文件读取失败，请检查文件和连接后重试。');
      if (!blob.type.startsWith('image/')) throw new Error('备份所需的图片文件已损坏或不存在。');
      images.set(path, await thBlobDataUrl(blob));
    }
    object[key] = images.get(path);
  }
  return copy;
}

async function thReadSettingsFile() {
  const { response, value } = await thStorageRequest(TH_SETTINGS_PATH, {}, async response => {
    if (!response.ok) return { response, value: null };
    try { return { response, value: await response.json() }; }
    catch (error) {
      if (error?.name !== 'SyntaxError') throw error;
      throw new Error('名称替换配置文件格式无效，原文件已保留，请从备份恢复。');
    }
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('名称替换配置读取失败，请检查酒馆连接后重试。');
  if (value?.version !== TH_STORAGE_VERSION || !value.user_name_replace || !M.safeParse(value.user_name_replace).success) {
    throw new Error('已有名称替换配置文件的格式不受支持，原文件已保留。');
  }
  return value;
}

async function thWriteSettingsFile(value) {
  const host = thTavernStorageHost();
  const bytes = new host.window.TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const { response, result } = await thStorageRequest('/api/files/upload', {
    method: 'POST', body: JSON.stringify({ name: TH_SETTINGS_FILE, data: host.window.btoa(binary) }),
    storageOperation: '保存名称替换配置', storageTimeout: 30000,
  }, async response => ({ response, result: response.ok ? await response.json() : null }));
  if (!response.ok) throw new Error('名称替换配置保存失败，请检查酒馆连接后重试。');
  if (String(result?.path ?? '').replace(/^\/+/, '') !== TH_SETTINGS_PATH.slice(1)) throw new Error('酒馆返回了无效的配置文件路径，本次保存尚未确认。');
}

function thStorageError(error, migration = false) {
  console.error('[名称替换] ' + (migration ? '旧数据迁移失败' : '保存失败'), error);
  try { toastr.error(migration ? '旧配置迁移未完成，原脚本变量已保留。可在设置中重新保存。' : error.message || '保存失败，请重试。'); } catch {}
}

async function thFindLegacySettings(extensions) {
  const currentId = getScriptId();
  let variables = null, readError = null;
  try { variables = await getVariables({ type: 'script', script_id: currentId }); }
  catch (error) { readError = error; }
  const hasSettings = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
  if (hasSettings(variables?.user_name_replace)) return { settings: variables.user_name_replace, scriptId: currentId };

  const candidates = [], seen = new WeakSet(), ids = new Set();
  const collect = (value, enabled = true, depth = 0) => {
    if (!value || typeof value !== 'object' || seen.has(value) || depth > 10) return;
    seen.add(value);
    if (Array.isArray(value)) { for (const child of value) collect(child, enabled, depth + 1); return; }
    const active = enabled && value.enabled !== false;
    if (value.type === 'script' && hasSettings(value.data?.user_name_replace)) {
      const ownScript = /^名称替换(?:\s|v|V|$)/.test(value.name ?? '') ||
        (typeof value.content === 'string' && value.content.includes('th_user_name_replace_backup') && value.content.includes('user_name_replace'));
      if (ownScript && (!value.id || !ids.has(value.id)) && M.safeParse(value.data.user_name_replace).success) {
        if (value.id) ids.add(value.id);
        const version = String(value.name ?? '').match(/[vV](\d+(?:\.\d+)*)/);
        candidates.push({ settings: value.data.user_name_replace, scriptId: value.id ?? currentId,
          score: (value.id === currentId ? 10000 : 0) + (active ? 1000 : 0), version: version ? version[1].split('.').map(Number) : [0] });
      }
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'data' && typeof child === 'object') collect(child, active, depth + 1);
    }
  };
  const host = thTavernStorageHost();
  const helper = host.window.TavernHelper;
  const reader = typeof getScriptTrees === 'function' ? getScriptTrees : helper?.getScriptTrees;
  if (typeof reader === 'function') {
    for (const type of ['global', 'character', 'preset']) {
      try { collect(await reader.call(helper, { type })); } catch {}
    }
  }
  if (!candidates.length) {
    for (const [key, value] of Object.entries(extensions)) {
      if (/tavern.?helper|js.?slash.?runner/i.test(key) || Array.isArray(value?.script?.scripts)) collect(value);
    }
  }
  candidates.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
      const difference = (b.version[i] || 0) - (a.version[i] || 0);
      if (difference) return difference;
    }
    return 0;
  });
  if (candidates.length) return { ...candidates[0], fromLibrary: true };
  if (readError) throw readError;
  return { settings: variables?.user_name_replace ?? {}, scriptId: currentId };
}

function thCreateSettingsStore() {
  const host = thTavernStorageHost(), extensions = host.context.extensionSettings;
  let current = null, initial = null, revision = 0;
  let pending = null, writing = false, timer = null, filePersisted = false;
  const flushWaiters = [];
  const normalize = value => {
    const settings = M.parse(value);
    settings.custom_profiles = le(settings, ce(settings.custom_profiles, settings.custom_rules_raw));
    settings.custom_rules_raw = '';
    return settings;
  };
  const stored = () => {
    const envelope = extensions[TH_STORAGE_KEY];
    if (envelope === undefined) return null;
    if (envelope?.version !== TH_STORAGE_VERSION || !envelope.user_name_replace) throw new Error('已有名称替换配置的格式不受支持，原数据已保留。');
    return envelope;
  };
  async function write(settings, metadata = {}) {
    const previous = stored();
    const value = await thSaveImageReferences(settings);
    const envelope = { ...previous, ...metadata, version: TH_STORAGE_VERSION, user_name_replace: value };
    extensions[TH_STORAGE_KEY] = envelope;
    try { await thWriteSettingsFile(envelope); filePersisted = true; return value; }
    catch (error) {
      if (extensions[TH_STORAGE_KEY] === envelope) {
        if (previous === null) delete extensions[TH_STORAGE_KEY];
        else extensions[TH_STORAGE_KEY] = previous;
      }
      throw error;
    }
  }
  function finishFlush() {
    if (!writing && !pending) for (const resolve of flushWaiters.splice(0)) resolve();
  }
  function schedule(immediate = false) {
    if (timer !== null) host.window.clearTimeout(timer);
    timer = null;
    if (writing || !pending) return;
    timer = host.window.setTimeout(drain, immediate ? 0 : 600);
  }
  async function drain() {
    timer = null;
    if (writing || !pending) return;
    const batch = pending; pending = null; writing = true;
    try {
      const persisted = stored(), base = normalize(persisted?.user_name_replace ?? initial);
      const next = { ...base, ...batch.patch };
      const saved = filePersisted && persisted && JSON.stringify(next) === JSON.stringify(base) ? base : await write(next);
      if (revision === batch.revision) current = saved;
      for (const waiter of batch.waiters) waiter.resolve(saved);
    } catch (error) {
      if (revision === batch.revision) current = normalize(stored()?.user_name_replace ?? initial);
      for (const waiter of batch.waiters) waiter.reject(error);
      thStorageError(error);
    } finally {
      writing = false;
      if (pending) schedule(true);
      finishFlush();
    }
  }
  return {
    get: () => current,
    async load() {
      const file = await thReadSettingsFile();
      if (file) { extensions[TH_STORAGE_KEY] = file; filePersisted = true; }
      const previous = stored();
      const legacy = previous ? null : await thFindLegacySettings(extensions);
      initial = normalize(previous?.user_name_replace ?? legacy.settings);
      current = initial;
      if (!filePersisted || !previous || JSON.stringify(previous.user_name_replace) !== JSON.stringify(initial) || thImageFields(initial).some(([object, key]) => /^data:/i.test(object[key]))) {
        try {
          current = await write(initial, previous ? {} : {
            migrated_from_script_id: legacy.scriptId,
            ...(legacy.fromLibrary ? { migrated_from_script_library: true } : {}),
          });
        } catch (error) { thStorageError(error, !previous); }
      }
      return current;
    },
    save(value, options = {}) {
      const before = current, next = normalize(value), requestRevision = ++revision;
      const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));
      current = next;
      if (!Object.keys(patch).length && !pending && !writing && filePersisted && stored() && JSON.stringify(stored().user_name_replace) === JSON.stringify(current)) return Promise.resolve(current);
      const task = new Promise((resolve, reject) => {
        pending ??= { patch: {}, waiters: [], revision: requestRevision, immediate: false };
        Object.assign(pending.patch, patch);
        pending.waiters.push({ resolve, reject }); pending.revision = requestRevision;
        pending.immediate ||= options.immediate === true;
      });
      task.catch(() => {});
      schedule(pending.immediate);
      return task;
    },
    flush() {
      if (!pending && !writing) return Promise.resolve();
      schedule(true);
      return new Promise(resolve => flushWaiters.push(resolve));
    },
  };
}

const TH_FA_GLYPHS = {
  'arrow-left': 'f060', xmark: 'f00d', check: 'f00c', 'chevron-right': 'f054', 'circle-info': 'f05a', minus: 'f068',
  cloud: 'f0c2', square: 'f0c8', water: 'f773', strikethrough: 'f0cc', 'spell-check': 'f891', highlighter: 'f591',
  eye: 'f06e', grip: 'f58d', 'arrows-rotate': 'f021', 'box-archive': 'f187', plus: '2b', 'circle-check': 'f058',
  circle: 'f111', folder: 'f07b', link: 'f0c1', copy: 'f0c5', trash: 'f1f8', image: 'f03e', font: 'f031',
  'chevron-down': 'f078', 'chevron-up': 'f077', user: 'f007', 'user-pen': 'f4ff', 'link-slash': 'f127', 'layer-group': 'f5fd',
  'angles-left': 'f100', 'angles-right': 'f101', 'file-export': 'f56e', 'file-import': 'f56f',
  'ellipsis-vertical': 'f142', 'power-off': 'f011', sliders: 'f1de', 'grip-vertical': 'f58e', 'rotate-left': 'f2ea',
  eraser: 'f12d', 'eye-slash': 'f070', 'angle-down': 'f107', 'angle-up': 'f106', 'arrow-rotate-left': 'f0e2',
  hand: 'f256', 'i-cursor': 'f246', slash: 'f715', 'vector-square': 'f5cb', 'grip-lines': 'f7a4', 'arrows-up-down-left-right': 'f047',
};
function thSetFaIcon(icon, name) {
  if (icon.dataset.thFa === name) return;
  if (icon.dataset.thFa) icon.classList.remove('fa-' + icon.dataset.thFa);
  icon.classList.add('fa-solid', 'fa-fw', 'fa-' + name); icon.dataset.thFa = name;
  if (TH_FA_GLYPHS[name]) icon.style.setProperty('--th-fa-glyph', JSON.stringify(String.fromCodePoint(parseInt(TH_FA_GLYPHS[name], 16))), 'important');
  for (const [property, value] of Object.entries({ 'font-family': '"Font Awesome 6 Free"', 'font-weight': '900', 'font-style': 'normal', color: 'var(--th-fa-color,inherit)', background: 'none', 'background-image': 'none', width: 'var(--th-fa-width,auto)', height: 'var(--th-fa-height,auto)' })) icon.style.setProperty(property, value, 'important');
}
function thFa(doc, name) {
  const icon = doc.createElement('i');
  thSetFaIcon(icon, name);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function thButtonContent(button, icon, label, iconOnly = false) {
  const key = icon + ':' + label + ':' + iconOnly;
  if (button.__thContent === key) return;
  button.__thContent = key;
  button.replaceChildren(thFa(button.ownerDocument, icon));
  if (!iconOnly) { const span = button.ownerDocument.createElement('span'); span.textContent = label; button.append(span); }
  button.setAttribute('aria-label', label); button.title = label;
  button.classList.toggle('th-icon-button', iconOnly);
}

function thRuleImageThumbnail(doc, source, rule, size = 46) {
  const crop = thRuleImageCrop(rule, null, source);
  const shape = thRuleImageShape(rule);
  const width = shape === 'original' ? thImageDimension(rule.image_width) ?? TH_IMAGE_DEFAULT_SIZE : 1;
  const height = shape === 'original' ? thImageDimension(rule.image_height) ?? TH_IMAGE_DEFAULT_SIZE : 1;
  const scale = size / Math.max(width, height);
  const image = we(doc, source, '替换图片预览', { ...rule, image_source: 'custom', image_position_x: crop.x, image_position_y: crop.y, image_zoom: crop.zoom, image_shape: shape, image_width: width * scale, image_height: height * scale });
  thSetStyles(image, { display: 'block', margin: '0', 'max-width': '100%', 'max-height': '100%' });
  return image;
}

const thActivationGuards = new WeakMap();
function thActivationGuard(doc) {
  if (thActivationGuards.has(doc)) return thActivationGuards.get(doc);
  let touch = null;
  const reset = () => { touch = null; };
  const consume = event => {
    if (!touch || event.detail === 0 || Date.now() > touch.until) return;
    touch = null; event.preventDefault(); event.stopImmediatePropagation();
  };
  doc.addEventListener('pointerdown', reset, true);
  doc.addEventListener('click', consume, true);
  const guard = { hold() { touch = { until: Date.now() + 800 }; }, destroy() { doc.removeEventListener('pointerdown', reset, true); doc.removeEventListener('click', consume, true); } };
  thActivationGuards.set(doc, guard); return guard;
}

function thDestroyUi(doc) {
  thActivationGuards.get(doc)?.destroy(); thActivationGuards.delete(doc);
  thDestroyThemeUi(doc);
  doc.getElementById('th-repo-ui-style-' + getScriptId())?.remove();
}

function thHasOpenSelect(doc) {
  try { return !!doc.querySelector(':is(select.th-repo,.th-repo select):open'); } catch { return false; }
}

function thViewportRect(win) {
  const viewport = win.visualViewport;
  const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
  const width = viewport?.width > 0 ? viewport.width : win.innerWidth;
  const height = viewport?.height > 0 ? viewport.height : win.innerHeight;
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function thFitSettingsViewport(root) {
  const win = root.ownerDocument.defaultView, stops = [];
  let frame = null, signature = '';
  const fit = () => {
    const rect = thViewportRect(win), next = [rect.left, rect.top, rect.width, rect.height].join(':');
    if (signature === next) return;
    signature = next;
    Object.assign(root.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px', right: 'auto', bottom: 'auto' });
    root.style.setProperty('--th-viewport-height', rect.height + 'px');
    root.dataset.compact = String(rect.width <= 640);
  };
  const schedule = () => { if (frame === null) frame = win.requestAnimationFrame(() => { frame = null; fit(); }); };
  const listen = (target, name) => { target.addEventListener(name, schedule, { passive: true }); stops.push(() => target.removeEventListener(name, schedule)); };
  listen(win, 'resize');
  if (win.visualViewport) { listen(win.visualViewport, 'resize'); listen(win.visualViewport, 'scroll'); }
  fit();
  return { refresh: fit, destroy() { if (frame !== null) win.cancelAnimationFrame(frame); for (const stop of stops) stop(); } };
}

async function thReadLocalImage(file, win, active) {
  const extensions = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon' };
  const type = file.type?.startsWith('image/') ? file.type : !file.type || file.type === 'application/octet-stream' ? extensions[file.name.split('.').pop().toLowerCase()] : '';
  if (!type) throw new Error('Unsupported image');
  const source = await new Promise((resolve, reject) => {
    const reader = new win.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(new Error('Image read failed'));
    reader.readAsDataURL(file.type === type ? file : file.slice(0, file.size, type));
  });
  if (!active()) return null;
  const picture = await new Promise((resolve, reject) => {
    const image = new win.Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Image decode failed'));
    image.src = source;
  });
  if (!active()) return null;
  if (['image/png', 'image/jpeg'].includes(type) && Math.max(picture.naturalWidth, picture.naturalHeight) > 1024) {
    const ratio = 1024 / Math.max(picture.naturalWidth, picture.naturalHeight);
    const canvas = win.document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(picture.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(picture.naturalHeight * ratio));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image resize failed');
    context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high';
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL(type, .9);
  }
  return source;
}

function thCreateToolbarFloat(root, header, getSettings, saveSettings, onMove) {
  const doc = root.ownerDocument, win = doc.defaultView, stops = [];
  let drag = null, placementSignature = '';
  const listen = (target, type, handler, options) => { target.addEventListener(type, handler, options); stops.push(() => target.removeEventListener(type, handler, options)); };
  const clamp = (value, min, max) => Math.max(min, Math.min(Math.max(min, max), value));
  function place() {
    if (drag || !root.offsetWidth) return;
    const settings = getSettings(), rect = root.getBoundingClientRect();
    const bottom = Math.max(8, parseFloat(win.getComputedStyle(root).getPropertyValue('--th-safe-bottom')) || 0);
    const x = settings.selection_toolbar_x === null ? win.innerWidth / 2 : settings.selection_toolbar_x * win.innerWidth;
    const y = settings.selection_toolbar_y === null ? win.innerHeight - rect.height / 2 - bottom : settings.selection_toolbar_y * win.innerHeight;
    root.style.left = clamp(x - rect.width / 2, 8, win.innerWidth - rect.width - 8) + 'px';
    root.style.top = clamp(y - rect.height / 2, 8, win.innerHeight - rect.height - bottom) + 'px';
    root.style.bottom = 'auto'; root.style.transform = 'none';
  }
  function refresh() {
    const settings = getSettings();
    root.dataset.collapsed = String(!!settings.selection_toolbar_collapsed);
    const signature = [settings.selection_toolbar_x, settings.selection_toolbar_y, settings.selection_toolbar_collapsed, win.innerWidth, win.innerHeight, root.style.display].join(':');
    if (signature !== placementSignature) { placementSignature = signature; place(); }
  }
  listen(header, 'pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false || event.target.closest('button,select,input')) return;
    event.preventDefault(); event.stopPropagation();
    const rect = root.getBoundingClientRect();
    const bottom = Math.max(8, parseFloat(win.getComputedStyle(root).getPropertyValue('--th-safe-bottom')) || 0);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, width: rect.width, height: rect.height, bottom, moved: false };
    header.setPointerCapture?.(event.pointerId);
  });
  listen(header, 'pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    drag.moved ||= Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4;
    if (!drag.moved) return;
    event.preventDefault(); event.stopPropagation(); onMove?.();
    root.style.left = clamp(drag.left + event.clientX - drag.x, 8, win.innerWidth - drag.width - 8) + 'px';
    root.style.top = clamp(drag.top + event.clientY - drag.y, 8, win.innerHeight - drag.height - drag.bottom) + 'px';
  });
  listen(header, 'pointerup', event => {
    if (!drag || event.pointerId !== drag.id) return;
    if (drag.moved) {
      const rect = root.getBoundingClientRect();
      saveSettings({ ...getSettings(), selection_toolbar_x: clamp((rect.left + rect.width / 2) / win.innerWidth, 0, 1), selection_toolbar_y: clamp((rect.top + rect.height / 2) / win.innerHeight, 0, 1) });
      thActivationGuard(doc).hold();
    }
    drag = null; refresh();
  });
  listen(header, 'pointercancel', () => { drag = null; refresh(); });
  listen(win, 'resize', place);
  if (win.visualViewport) listen(win.visualViewport, 'resize', place);
  const observer = win.ResizeObserver ? new win.ResizeObserver(place) : null;
  observer?.observe(root); refresh();
  return { refresh, destroy() { observer?.disconnect(); for (const stop of stops) stop(); } };
}

function thActivate(button, action, { maxDuration = Infinity } = {}) {
  let press = null;
  const guard = thActivationGuard(button.ownerDocument);
  button.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false || button.disabled) return;
    press = { id: event.pointerId, type: event.pointerType, x: event.clientX, y: event.clientY, started: Date.now() };
  });
  button.addEventListener('pointercancel', () => { press = null; if (Number.isFinite(maxDuration)) guard.hold(); });
  button.addEventListener('pointerup', event => {
    const start = press; press = null;
    if (!start || start.id !== event.pointerId || start.type === 'mouse' || button.disabled) return;
    guard.hold();
    event.preventDefault(); event.stopPropagation();
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 8 && Date.now() - start.started < maxDuration) action(event);
  });
  let lastTouch = null;
  if (!button.ownerDocument.defaultView.PointerEvent && Number.isFinite(maxDuration)) {
    button.addEventListener('touchstart', event => { const point = event.touches[0]; lastTouch = point ? { x: point.clientX, y: point.clientY, started: Date.now(), blocked: event.touches.length !== 1, ended: 0 } : null; }, { passive: true });
    button.addEventListener('touchmove', event => { const point = event.touches[0]; if (lastTouch && point) lastTouch.blocked ||= Math.hypot(point.clientX - lastTouch.x, point.clientY - lastTouch.y) > 8; }, { passive: true });
    button.addEventListener('touchend', () => { if (lastTouch) { lastTouch.blocked ||= Date.now() - lastTouch.started >= maxDuration; lastTouch.ended = Date.now(); } }, { passive: true });
    button.addEventListener('touchcancel', () => { if (lastTouch) { lastTouch.blocked = true; lastTouch.ended = Date.now(); } }, { passive: true });
  }
  button.addEventListener('click', event => {
    event.preventDefault(); event.stopPropagation();
    if (event.isTrusted && event.detail && lastTouch?.blocked && Date.now() - lastTouch.ended < 800) return;
    if (!button.disabled) action(event);
  });
}

function thUiStyles(doc) {
  const id = 'th-repo-ui-style-' + getScriptId();
  let style = doc.getElementById(id);
  if (style) return style;
  style = doc.createElement('style'); style.id = id;
  style.setAttribute('data-th-redaction-ui', 'theme-style');
  style.setAttribute('data-th-theme-owned', '');
  style.textContent = `
.th-repo{--th-bg:var(--SmartThemeBlurTintColor,#20242b);--th-fg:var(--SmartThemeBodyColor,#e7e9ed);--th-muted:var(--SmartThemeEmColor,color-mix(in srgb,var(--th-fg) 68%,var(--th-bg)));--th-accent:var(--SmartThemeQuoteColor,#9ebcf3);--th-border:var(--SmartThemeBorderColor,#4b515b);--th-shadow:var(--SmartThemeShadowColor,#0008);--th-soft:color-mix(in srgb,var(--th-fg) 5%,transparent);color:var(--th-fg);font-family:var(--mainFontFamily,system-ui,sans-serif);font-size:13px;line-height:1.5;box-sizing:border-box}
.th-repo :where(*){box-sizing:border-box;text-shadow:none;-webkit-tap-highlight-color:transparent}
.th-repo [hidden]{display:none!important}
.th-repo{--th-outline:color-mix(in srgb,var(--th-fg) 18%,transparent)}
.th-repo :where(button,input,textarea,select){box-sizing:border-box;font:inherit;color:inherit;text-shadow:none;box-shadow:none;margin:0}
.th-repo button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:6px 10px;border:1px solid var(--th-border);border-radius:8px;background:transparent;cursor:pointer;touch-action:manipulation;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
@media(hover:hover){.th-repo button:hover{background:var(--th-soft)}}
.th-repo button:focus-visible,.th-repo :where(input,textarea,select):focus-visible{outline:2px solid var(--th-accent);outline-offset:2px}
.th-repo button:disabled{opacity:.4;cursor:default}
.th-repo .th-icon-button{width:32px;min-width:32px;padding:6px;border-color:transparent}
.th-repo .th-primary{background:var(--th-accent);border-color:var(--th-accent);color:var(--th-bg);font-weight:650}
@media(hover:hover){.th-repo .th-primary:hover{background:color-mix(in srgb,var(--th-accent) 85%,var(--th-fg))}}
.th-repo .th-active{color:var(--th-accent);background:color-mix(in srgb,var(--th-accent) 12%,transparent);border-color:color-mix(in srgb,var(--th-accent) 45%,var(--th-border))}
.th-repo .th-muted{color:var(--th-muted);font-size:11px;line-height:1.55}
.th-repo .th-label{font-size:12px;font-weight:650}
.th-repo .th-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border:1px solid var(--th-border);border-radius:5px;background:transparent;color:var(--th-muted);font-size:10px;white-space:nowrap}
.th-repo .th-chip.is-current{color:var(--th-accent);border-color:var(--th-accent);background:transparent}
.th-repo .th-field{display:grid;gap:5px;min-width:0}
.th-repo :where(input[type=text],input[type=url],input[type=number],textarea,select){width:100%;min-width:0;min-height:34px;padding:7px 9px;background:var(--th-soft);border:1px solid var(--th-border);border-radius:8px;outline:none}
.th-repo textarea{resize:vertical;min-height:64px;max-height:180px;line-height:1.6}
.th-repo input[type=range]{width:100%;min-height:0;accent-color:var(--th-accent)}
.th-repo .th-range-row{display:grid;grid-template-columns:auto minmax(60px,1fr) auto;align-items:center;gap:8px;min-width:0;min-height:24px}
.th-repo .th-range-row>.th-label{white-space:nowrap}
.th-repo .th-range-row>output{font-size:11px;color:var(--th-muted);min-width:32px;text-align:right;font-variant-numeric:tabular-nums}
.th-repo .th-range-row input[type=range]{min-width:0;margin:0}
.th-repo .th-switch{appearance:none;-webkit-appearance:none;display:block;position:relative;width:32px;height:18px;min-width:32px;padding:0;border:1px solid var(--th-border);border-radius:18px;background:var(--th-soft);outline:none;box-shadow:none;transform:none;filter:none;overflow:hidden;cursor:pointer;flex:0 0 auto;transition:background .15s}
.th-repo .th-switch:focus-visible{outline:2px solid var(--th-accent);outline-offset:2px}
.th-repo .th-switch:before{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:var(--th-muted);box-shadow:none;clip-path:none;transform:none;transform-origin:center;transition:transform .15s}
.th-repo .th-switch:checked{background:var(--th-accent);border-color:var(--th-accent)}
.th-repo .th-switch:checked:before{transform:translateX(14px);background:var(--th-bg)}
.th-repo .th-switch-row{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:38px;padding:4px 0}
.th-repo .th-switch-row>div{display:grid;gap:3px;min-width:0}
.th-repo .th-switch-row>div>span:first-child{font-weight:550}
.th-repo .th-section{display:grid;gap:8px;min-width:0;padding:10px 12px;border:1px solid var(--th-border);border-radius:8px;background:transparent}
.th-repo .th-stack{display:grid;gap:10px;min-width:0}
.th-repo .th-home-summary{padding:6px 12px;background:transparent;border:1px solid var(--th-border);border-radius:8px}
.th-repo .th-shortcuts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.th-repo .th-shortcuts>.th-nav-row{padding:10px;min-height:60px;border:1px solid var(--th-outline);border-radius:10px;gap:9px;background:color-mix(in srgb,var(--th-fg) 6%,transparent);transition:background-color .15s,border-color .15s}
@media(hover:hover){.th-repo .th-shortcuts>.th-nav-row:hover{background:color-mix(in srgb,var(--th-fg) 10%,transparent);border-color:color-mix(in srgb,var(--th-accent) 40%,var(--th-outline))}}
.th-repo .th-shortcuts>.th-nav-row:active{background:color-mix(in srgb,var(--th-fg) 14%,transparent)}
.th-repo .th-shortcuts>.th-nav-row>.fa-solid:first-child{--th-fa-width:28px;--th-fa-height:28px;--th-fa-color:var(--th-accent);display:grid;place-items:center;width:28px;height:28px;flex:0 0 28px;color:var(--th-accent);border-radius:7px;font-size:13px}
.th-repo .th-shortcuts>.th-nav-row>.fa-solid:last-child{display:none}
.th-repo .th-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.th-repo .th-nav-row{display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;min-height:42px;text-align:left;justify-content:flex-start;border:0;border-radius:6px;background:transparent}
.th-repo .th-nav-row>.fa-solid{--th-fa-color:var(--th-muted);color:var(--th-muted);font-size:12px}
.th-repo .th-nav-row>.fa-solid:last-child{font-size:10px}
.th-repo .th-nav-copy{display:grid;gap:2px;flex:1;min-width:0}
.th-repo .th-nav-copy>span:first-child{font-weight:600}
.th-repo .th-nav-copy>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.th-repo .th-nav-list{display:grid;padding:3px;border:1px solid var(--th-border);border-radius:8px;background:transparent}
.th-repo .th-nav-list>.th-nav-row+.th-nav-row{border-top:1px solid color-mix(in srgb,var(--th-border) 55%,transparent)}
.th-repo .th-choice-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.th-repo .th-choice{display:flex;align-items:center;justify-content:flex-start;gap:8px;min-height:38px;text-align:left;padding:8px 10px}
.th-repo .th-choice>.fa-solid{font-size:12px}
.th-repo .th-choice.th-active{border-color:var(--th-accent)}
.th-repo .th-rule-modes{grid-template-columns:repeat(3,minmax(0,1fr))}
.th-repo .th-rule-modes>.th-choice{justify-content:center;gap:6px;padding:8px 6px;white-space:nowrap}
.th-repo .th-image-source-choices{grid-template-columns:repeat(3,minmax(0,1fr))}
.th-repo .th-image-shape-choices{grid-template-columns:repeat(4,minmax(0,1fr));gap:5px}
.th-repo .th-image-option-row>.th-choice{justify-content:center;min-width:0;gap:4px;padding:8px 4px;font-size:12px;white-space:nowrap}
.th-repo .th-rule-list{display:grid;gap:6px}
.th-repo .th-rule-row{display:flex;align-items:center;gap:8px;padding:5px 8px;border:1px solid var(--th-border);border-radius:8px;background:transparent}
.th-repo .th-rule-row>.th-rule-open{display:flex;align-items:center;gap:10px;flex:1;min-width:0;border:0;background:transparent;padding:8px 12px;text-align:left;justify-content:flex-start}
.th-repo .th-rule-open>.fa-solid{--th-fa-color:var(--th-muted);font-size:12px;color:var(--th-muted)}
.th-repo .th-rule-open>.fa-solid:first-child{--th-fa-width:18px;flex:0 0 18px;text-align:center}
.th-repo .th-rule-row>.th-rule-open>.th-nav-copy>span{white-space:normal;overflow-wrap:anywhere}
.th-repo .th-empty{padding:28px 14px;text-align:center;display:grid;justify-items:center;gap:12px;color:var(--th-muted)}
.th-repo .th-empty>.fa-solid{font-size:26px}
.th-repo .th-preview{display:flex;align-items:center;justify-content:center;min-height:42px;padding:10px;border:1px solid var(--th-border);border-radius:8px;overflow:hidden;font-size:15px}
.th-repo .th-notice{display:flex;align-items:flex-start;gap:8px;padding:9px 12px;background:transparent;border:1px solid var(--th-border);border-radius:7px;color:var(--th-muted);font-size:11px;line-height:1.6}
.th-repo .th-notice>.fa-solid{--th-fa-color:var(--th-accent);color:var(--th-accent);margin-top:4px}
.th-repo .th-error{color:var(--th-accent);padding:10px 12px;border:1px solid var(--th-border);border-radius:9px}
.th-repo .th-form-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.th-repo .th-disclosure{border:1px solid var(--th-border);border-radius:8px;overflow:hidden}
.th-repo .th-disclosure>.th-disclosure-toggle{display:flex;width:100%;justify-content:flex-start;border:0;border-radius:0;padding:7px 9px;gap:8px;font-size:12px}
.th-repo .th-disclosure-toggle>span{flex:1;text-align:left}
.th-repo .th-disclosure-toggle>.fa-solid:last-child{--th-fa-color:var(--th-muted);font-size:10px;color:var(--th-muted);transition:transform .15s}
.th-repo .th-disclosure-toggle[aria-expanded=true]>.fa-solid:last-child{transform:rotate(180deg)}
.th-repo .th-disclosure-body{display:grid;gap:8px;padding:0 9px 9px}
.th-repo .th-disclosure-body[hidden]{display:none}
.th-repo .th-image-upload{display:flex;align-items:center;gap:8px;min-width:0}
.th-repo .th-image-upload.th-avatar-upload{flex-direction:column;align-items:center;gap:6px;text-align:center}
.th-repo .th-avatar-upload .th-image-upload-copy{flex:0 0 auto;width:100%;justify-items:center;text-align:center}
.th-repo .th-avatar-upload .th-image-upload-copy>.th-muted{white-space:normal;overflow:visible;text-overflow:clip}
.th-repo .th-image-thumb{display:grid;place-items:center;flex:0 0 48px;width:48px;height:48px;border:1px solid var(--th-border);border-radius:7px;overflow:hidden;background:transparent;color:var(--th-muted)}
.th-repo .th-image-thumb img{display:block;width:100%;height:100%;object-fit:contain}
.th-repo .th-image-adjustment-body{padding:10px}
.th-repo .th-image-crop-stage{display:grid;place-items:center;min-height:188px;padding:10px;border:1px solid var(--th-outline);border-radius:8px;overflow:hidden;touch-action:pan-y;user-select:none;-webkit-user-select:none;cursor:grab}
.th-repo .th-image-crop-stage.is-move-mode{touch-action:none}
.th-repo .th-image-crop-stage.is-dragging{cursor:grabbing}
.th-repo .th-image-crop-stage:focus-visible{outline:2px solid var(--th-accent);outline-offset:2px}
.th-repo .th-image-crop-stage>*{pointer-events:none}
.th-repo .th-image-crop-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.th-repo .th-image-crop-actions>button{flex:1}
.th-repo .th-rule-thumb{display:inline-grid;place-items:center;flex:0 0 28px;width:28px;height:28px;overflow:hidden;border:1px solid var(--th-outline);background:transparent;box-sizing:border-box}
.th-repo .th-rule-thumb img{display:block;width:100%;height:100%;object-fit:contain}
.th-repo .th-rule-list .th-rule-open>.fa-solid:first-child{--th-fa-width:28px;flex-basis:28px}
.th-repo .th-image-size-row>input[type=number]{width:76px;min-width:0;min-height:30px;padding:5px 6px;text-align:right}
.th-repo .th-chat-preview{display:block;position:relative;isolation:isolate}
.th-repo .th-chat-preview::before{content:"";position:absolute;inset:calc(var(--th-chat-preview-blur-radius,0px)*-2);z-index:-1;pointer-events:none;background:inherit;filter:var(--th-chat-preview-background-filter,none)}
.th-repo .th-image-upload-copy{display:grid;gap:3px;flex:1;min-width:0}
.th-repo .th-image-upload-copy button{max-width:100%;justify-content:flex-start;padding:5px 7px;font-size:12px}
.th-repo .th-image-upload-copy button span{white-space:normal;text-align:left}
.th-repo .th-image-upload-copy>.th-muted{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px}
.th-repo .th-image-upload-copy>.th-error{white-space:normal}
.th-repo .th-image-upload>.th-icon-button{flex:0 0 auto}
.th-repo :is(.th-section,.th-home-summary,.th-nav-list,.th-rule-row,.th-notice,.th-image-thumb,.th-preview,.th-chip,.th-redaction-meter,.th-touch-modes,.th-disclosure){border-color:var(--th-outline)}
.th-repo-overlay{position:fixed;inset:0;z-index:2147483600;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--th-shadow) 55%,transparent);padding:max(12px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));overscroll-behavior:contain}
.th-repo-overlay[hidden]{display:none!important}
.th-repo .th-dialog{position:relative;inset:auto;transform:none;margin:0;width:min(480px,100%);max-width:100%;height:auto;max-height:min(680px,100%);display:flex;flex-direction:column;overflow:hidden;background:var(--th-bg);backdrop-filter:blur(var(--SmartThemeBlurStrength,10px));-webkit-backdrop-filter:blur(var(--SmartThemeBlurStrength,10px));border:1px solid var(--th-border);border-radius:14px;box-shadow:0 12px 36px var(--th-shadow)}
.th-repo-overlay[data-compact=true]{align-items:center;padding:max(12px,env(safe-area-inset-top)) max(10px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(10px,env(safe-area-inset-left))}
.th-repo .th-dialog-header{display:flex;align-items:center;gap:8px;flex:0 0 auto;padding:10px 14px;border:0;color:var(--th-fg);letter-spacing:normal;text-transform:none}
.th-repo .th-dialog-title{display:grid;gap:2px;flex:1;min-width:0;text-align:left}
.th-repo .th-dialog-heading{display:flex;align-items:center;gap:7px;min-width:0}
.th-repo .th-dialog-mark{--th-fa-width:16px;--th-fa-color:var(--th-accent);flex:0 0 16px;font-size:14px;text-align:center}
.th-repo .th-dialog-title h2{font:650 15px/1.4 var(--mainFontFamily,system-ui);color:var(--th-fg);margin:0;padding:0;flex:1;min-width:0;text-align:left;letter-spacing:normal;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.th-repo .th-dialog-title>.th-muted{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.th-repo .th-dialog-body{padding:12px 14px;overflow:auto;overscroll-behavior:contain;flex:1 1 auto;min-height:0;-webkit-overflow-scrolling:touch}
.th-repo .th-dialog-footer{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex:0 0 auto;padding:8px 12px;border-top:1px solid var(--th-border)}
.th-repo .th-dialog-footer>.th-muted{flex:1}
.th-repo-dock{position:fixed;z-index:2147483570;display:flex;align-items:center;gap:4px;padding:0;width:max-content;background:transparent;border:0;box-shadow:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;max-width:100vw}
.th-repo-dock .th-dock-grip{position:relative;touch-action:none;cursor:grab;border:0;background:transparent!important;border-radius:3px;width:34px;min-width:34px;height:54px;min-height:54px;padding:0;opacity:.6}
.th-repo-dock .th-dock-grip[aria-expanded=true]{opacity:1}
.th-repo-dock .th-dock-rail{position:absolute;top:3px;bottom:3px;left:0;width:8px;border-radius:3px;background:color-mix(in srgb,var(--SmartThemeBodyColor,#e7e9ed) 42%,transparent);pointer-events:none}
.th-repo-dock .th-dock-dot{position:absolute;left:2px;top:7px;width:5px;height:5px;border-radius:50%;background:var(--SmartThemeEmColor,color-mix(in srgb,var(--SmartThemeBodyColor,#e7e9ed) 68%,var(--SmartThemeBlurTintColor,#20242b)));pointer-events:none}
.th-repo-dock[data-enabled=true] .th-dock-dot{background:var(--SmartThemeUnderlineColor,var(--SmartThemeQuoteColor,#9ebcf3))}
.th-repo-dock[data-mode=true] .th-dock-dot,.th-repo-dock[data-sync=true] .th-dock-dot{background:var(--SmartThemeQuoteColor,#9ebcf3)}
.th-repo-dock .th-dock-grip>.fa-solid{--th-fa-width:6px;--th-fa-color:var(--SmartThemeBlurTintColor,#20242b);position:absolute;left:1px;top:19px;width:6px;font-size:8px;color:var(--SmartThemeBlurTintColor,#20242b);pointer-events:none}
.th-repo-dock .th-dock-actions{display:flex;align-items:center;gap:4px}
.th-repo-dock[data-side=right]{flex-direction:row-reverse}
.th-repo-dock[data-side=right] .th-dock-rail{left:auto;right:0}
.th-repo-dock[data-side=right] .th-dock-dot{left:auto;right:2px}
.th-repo-dock[data-side=right] .th-dock-grip>.fa-solid{left:auto;right:1px}
.th-repo-dock .th-dock-action{width:28px;min-width:28px;height:28px;min-height:28px;padding:0;border:0;border-radius:6px;flex-shrink:0;white-space:nowrap;background:color-mix(in srgb,var(--th-fg) 58%,transparent);color:var(--th-bg);box-shadow:0 3px 9px color-mix(in srgb,var(--th-shadow) 50%,transparent);font-size:14px}
.th-repo-dock .th-dock-action[aria-pressed=true]{color:var(--th-bg);background:var(--th-accent)}
@media(hover:hover){.th-repo-dock .th-dock-action:hover{filter:brightness(1.12)}}
.th-repo-dock .th-dock-actions[hidden]{display:none!important}
.th-repo-dock .th-sync-active{color:var(--th-accent)}
.th-repo[data-th-redaction-ui=toolbar]{position:fixed;display:none;z-index:2147483610;flex-direction:column;gap:7px;padding:9px 10px;width:min(320px,calc(100vw - 16px));max-width:calc(100vw - 16px);min-width:0;left:50%;transform:translateX(-50%);bottom:max(8px,env(safe-area-inset-bottom));background:var(--th-bg);color:var(--th-fg);border:1px solid var(--th-border);border-radius:12px;box-shadow:0 5px 18px var(--th-shadow);user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;touch-action:manipulation}
.th-repo .th-redaction-header{display:flex;align-items:center;gap:5px;min-width:0;cursor:move;touch-action:none}
.th-repo[data-th-redaction-ui=toolbar]{--th-safe-bottom:env(safe-area-inset-bottom,0px)}
.th-repo .th-toolbar-grip{display:grid;place-items:center;flex:0 0 14px;width:14px;align-self:stretch;font-size:10px;color:var(--th-muted)}
.th-repo .th-redaction-status{display:flex;align-items:center;gap:8px;flex:1;min-width:0}
.th-repo .th-redaction-symbol{display:grid;place-items:center;flex:0 0 16px;width:16px;height:26px;color:var(--th-accent);font-size:12px}
.th-repo .th-redaction-copy{display:grid;gap:1px;min-width:0}
.th-repo .th-redaction-title{display:flex;align-items:center;gap:5px;min-width:0}
.th-repo .th-redaction-label{min-width:0;font-size:12px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.th-repo .th-redaction-meter{padding:1px 5px;border:1px solid var(--th-border);border-radius:4px;background:transparent;color:var(--th-muted);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.th-repo .th-redaction-meter[data-selected=true]{color:var(--th-accent);border-color:var(--th-accent);background:transparent}
.th-repo .th-redaction-meter[hidden]{display:none}
.th-repo .th-redaction-actions{display:grid;grid-template-columns:32px minmax(76px,1fr) 28px 28px 28px 54px;gap:4px;min-width:0;align-items:center}
.th-repo[data-th-redaction-ui=toolbar] button{min-height:32px;padding:5px 9px;gap:5px;white-space:nowrap;font-size:12px}
.th-repo[data-th-redaction-ui=toolbar] .th-icon-button{width:32px;min-width:32px;padding:5px;border-color:transparent}
.th-repo[data-th-redaction-ui=toolbar] .th-redaction-header button{min-height:26px;padding:3px 6px;border:0;background:var(--th-soft);font-size:11px}
.th-repo[data-th-redaction-ui=toolbar] .th-redaction-header .th-icon-button{width:26px;min-width:26px;background:transparent}
.th-repo .th-touch-modes{display:flex;gap:2px;flex:0 0 auto;padding:2px;border:1px solid var(--th-border);border-radius:7px;background:transparent}
.th-repo .th-touch-modes[hidden]{display:none!important}
.th-repo[data-th-redaction-ui=toolbar] .th-touch-modes button{min-height:24px;padding:2px 6px;border:1px solid transparent;border-radius:4px;background:transparent}
.th-repo[data-th-redaction-ui=toolbar] .th-touch-modes button[aria-pressed=true]{background:var(--th-bg);color:var(--th-fg);border-color:var(--th-border);box-shadow:0 1px 2px var(--th-shadow);font-weight:650}
.th-repo[data-th-redaction-ui=toolbar] .th-redaction-actions>.th-icon-button:not([data-redaction-tool]){width:28px;min-width:28px}
.th-repo[data-th-redaction-ui=toolbar] [data-redaction-tool]{background:var(--th-soft);color:var(--th-accent);border-radius:8px}
.th-repo[data-th-redaction-ui=toolbar] .th-primary{min-width:54px;width:100%;margin-left:0;padding:5px 6px}
.th-repo[data-th-redaction-ui=toolbar] .th-primary>.fa-solid{display:none}
.th-repo .th-effect-select{position:relative;display:block;width:auto;min-width:0}
.th-repo .th-effect-select>.fa-solid{--th-fa-color:var(--th-muted);position:absolute;right:8px;top:50%;transform:translateY(-50%);font-size:9px;color:var(--th-muted);pointer-events:none}
.th-repo .th-effect-select>.th-effect-icon{left:9px;right:auto;font-size:11px}
.th-repo[data-th-redaction-ui=toolbar] select{appearance:none;-webkit-appearance:none;width:100%;min-width:0;min-height:32px;padding:5px 5px 5px 25px;border:0;background:var(--th-soft);border-radius:8px;font-size:12px}
.th-repo select option{background:var(--th-bg);color:var(--th-fg)}
.th-repo .th-redaction-hint{font-size:11px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.th-repo[data-th-redaction-ui=toolbar][data-collapsed=true]{width:max-content;padding:5px 7px;border-radius:10px}
.th-repo[data-th-redaction-ui=toolbar][data-collapsed=true] :where(.th-redaction-actions,.th-redaction-hint,.th-touch-modes){display:none}
.th-repo[data-th-redaction-ui=toolbar][data-collapsed=true] .th-redaction-status{gap:5px}
@media(max-width:640px){.th-repo-overlay{align-items:center;padding:max(12px,env(safe-area-inset-top)) max(10px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(10px,env(safe-area-inset-left))}.th-repo .th-dialog{width:min(480px,100%);max-height:min(680px,100%);border-radius:14px}.th-repo .th-dialog-header{padding:10px 12px}.th-repo .th-dialog-body{padding:12px}.th-repo-overlay button{min-height:36px}.th-repo-overlay .th-icon-button{width:36px;min-width:36px}.th-repo .th-shortcuts>.th-nav-row{padding:8px;gap:7px}.th-repo .th-shortcuts .th-nav-copy>.th-muted{font-size:10px}.th-repo .th-shortcuts .th-nav-copy>span:first-child{font-size:12px}.th-repo .th-dialog-footer>.th-muted{font-size:10px}}
@media(prefers-reduced-motion:reduce){.th-repo :where(*,*:before,*:after){transition:none!important}}
${TH_THEME_CSS}
`;
  doc.head.append(style); return style;
}

function thCreateSettingsUI(getSettings, saveSettings, onApply) {
  const doc = thUiDocument();
  thUiStyles(doc);
  let draft = null, history = [], page = { name: 'home' }, disposed = false, refreshAvatarPreview = null;
  const imageAdjustmentViews = new Map();
  let stopImageAdjustment = null;
  let saving = false, exporting = false, saveError = '', saved = false, draftBaseline = null;
  const liveSettingKeys = new Set([
    'enabled', 'replace_message_content', 'replace_message_header_names', 'replace_echo_theater', 'replace_qianye_theater',
    'rule_redaction_strength', 'selection_redaction_enabled', 'selection_redaction_tool', 'selection_redaction_style', 'selection_redaction_strength',
    'selection_toolbar_x', 'selection_toolbar_y', 'selection_toolbar_collapsed',
    'fab_enabled', 'fab_auto_show', 'fab_pos_x', 'fab_pos_y', 'fab_show_content_sync_button',
  ]);
  let ruleReferences = new WeakMap(), profileReferences = new WeakSet();
  let livePending = 0, liveFailed = false, profileSelection = null, applyTimer = null, draftProfileSelected = false;
  const liveFields = new Map(), liveControls = new Set();
  const pendingImages = new Set();
  const root = doc.createElement('div'); root.className = 'th-repo th-repo-overlay'; root.hidden = true;
  thHideThemeSurface(root);
  root.setAttribute('data-th-redaction-ui', 'settings');
  const modal = doc.createElement('section'); modal.className = 'th-dialog';
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', '名称替换设置');
  root.append(modal); doc.documentElement.append(root);
  const viewport = thFitSettingsViewport(root);
  const theme = thRegisterThemeSurface(modal, { visibilityRoot: root, sampleControls: () => !root.hidden, onSync: thSyncChatPreviews });
  const make = (tag, className = '', text = '', parent = null) => {
    const element = doc.createElement(tag); element.className = className;
    if (text) element.textContent = text; if (parent) parent.append(element); return element;
  };
  const button = (icon, label, action, parent, iconOnly = false, primary = false) => {
    const element = make('button', primary ? 'th-primary' : '', '', parent); element.type = 'button';
    thButtonContent(element, icon, label, iconOnly);
    thActivate(element, event => { const result = action(event); updateImageSaving(); return result; }); return element;
  };
  const header = make('header', 'th-dialog-header', '', modal);
  const back = button('arrow-left', '返回', () => { page = history.pop() ?? { name: 'home' }; render(); }, header, true);
  const titleWrap = make('div', 'th-dialog-title', '', header);
  const heading = make('div', 'th-dialog-heading', '', titleWrap);
  const titleIcon = thFa(doc, 'highlighter'); titleIcon.classList.add('th-dialog-mark'); heading.append(titleIcon);
  const title = make('h2', '', 'repo打码', heading);
  const subtitle = make('span', 'th-muted', '', titleWrap);
  const closeButton = button('xmark', '关闭设置', close, header, true);
  closeButton.classList.add('th-close-button');
  const body = make('div', 'th-dialog-body', '', modal);
  const footer = make('footer', 'th-dialog-footer', '', modal);
  const footerNote = make('span', 'th-muted', '保存后生效', footer);
  footerNote.setAttribute('role', 'status'); footerNote.setAttribute('aria-live', 'polite');
  const cancelButton = button('xmark', '取消', close, footer);
  const saveButton = button('check', '保存', commit, footer, false, true);
  saveButton.setAttribute('data-image-ready', '');
  const draftSignature = value => JSON.stringify({ ...Object.fromEntries(Object.entries(value).filter(([key]) => !liveSettingKeys.has(key))), custom_profiles: value.custom_profiles.map(profile => ({ ...profile, ...(profileReferences.has(profile) ? { binding_type: undefined, binding_name: undefined } : {}), rules: profile.rules.map(rule => {
    const storedEffect = thRuleRedactionStyle(rule), effect = rule.replacement_mode === 'redaction' && storedEffect === 'none' ? 'blur' : storedEffect;
    const combined = !rule.replacement_mode && Number(!!rule.replacement_text.trim()) + Number(!!Q(rule.image_url)) + Number(effect !== 'none') > 1;
    return { ...rule, ...(ruleReferences.has(rule) ? { enabled: undefined } : {}), replacement_mode: combined ? 'legacy' : thRuleReplacementMode(rule), redaction_style: effect, blurred: effect !== 'none' };
  }) })) });
  const hasChanges = () => draft !== null && draftBaseline !== null && draftSignature(draft) !== draftBaseline;
  function updateImageSaving() {
    const profile = draft && page.id && draft.custom_profiles.find(profile => profile.id === page.id);
    const usesAvatar = rule => thRuleReplacementMode(rule) === 'image' && thRuleImageSource(rule) !== 'custom';
    const watchAvatar = !disposed && !root.hidden && profile && (page.name === 'rule' ? profile.rules[page.index] && usesAvatar(profile.rules[page.index]) : page.name === 'profile' && profile.rules.some(usesAvatar));
    if (watchAvatar) thAvatarChangeListeners.add(avatarChanged);
    else thAvatarChangeListeners.delete(avatarChanged);
    const loading = pendingImages.size > 0, locked = saving || exporting, dirty = hasChanges();
    if (dirty && !locked) saved = false;
    const showActions = dirty || loading || saving;
    saveButton.hidden = cancelButton.hidden = !showActions;
    footer.hidden = !showActions && !saved && !saveError && !exporting;
    footerNote.textContent = saving ? '正在保存…' : exporting ? '正在读取备份图片…' : loading ? '正在读取图片…' : saveError || (saved ? '已保存' : '有未保存的修改');
    footerNote.classList.toggle('th-error', !!saveError && !locked && !loading);
    for (const control of modal.querySelectorAll('[data-image-ready]')) control.disabled = loading || locked;
    for (const control of modal.querySelectorAll('[data-redaction-entry]')) thButtonContent(control, 'highlighter', dirty ? '保存并进入划词打码' : '进入划词打码');
    closeButton.disabled = cancelButton.disabled = back.disabled = locked;
    body.inert = locked;
  }
  const go = next => { history.push(page); page = next; render(); };
  const active = () => draft.custom_profiles.find(profile => profile.id === draft.active_custom_profile_id) ?? draft.custom_profiles[0];
  const profileFor = id => draft.custom_profiles.find(profile => profile.id === id);
  const storedRule = (settings, reference) => settings.custom_profiles.find(profile => profile.id === reference.profileId)?.rules.filter(rule => rule.source === reference.source)[reference.occurrence];
  function loadDraft(settings) {
    draft = M.parse(structuredClone(settings));
    draft.custom_profiles = de(draft).map(profile => ({ ...profile, rules: profile.rules.map(ae) }));
    draft.active_custom_profile_id = me(draft).id; draft.fab_enabled = G(draft);
    ruleReferences = new WeakMap(); profileReferences = new WeakSet(); draftProfileSelected = false;
    for (const profile of draft.custom_profiles) {
      const stored = settings.custom_profiles.find(item => item.id === profile.id);
      if (!stored) continue;
      profileReferences.add(profile);
      const used = new Set();
      for (const rule of profile.rules) {
        const index = stored.rules.findIndex((item, index) => !used.has(index) && JSON.stringify(ae(item)) === JSON.stringify(rule));
        if (index < 0) continue;
        used.add(index);
        ruleReferences.set(rule, { profileId: profile.id, source: stored.rules[index].source, occurrence: stored.rules.slice(0, index).filter(item => item.source === stored.rules[index].source).length });
      }
    }
    draftBaseline = draftSignature(draft);
  }
  function applyLive(defer = false) {
    if (applyTimer !== null) doc.defaultView.clearTimeout(applyTimer);
    applyTimer = null;
    if (disposed) return;
    if (defer) applyTimer = doc.defaultView.setTimeout(() => { applyTimer = null; if (!disposed) onApply(); }, 80);
    else onApply();
  }
  function saveLive(patch, fields, { immediate = false, defer = false, profileId = null } = {}) {
    if (disposed || saving || exporting) return Promise.resolve(false);
    const editDraft = draft;
    for (const field of fields) { field.write(draft, field.value); liveFields.set(field.key, field); }
    let selection = null;
    if (profileId !== null) {
      const context = thGetProfileContextVersion();
      if (!profileSelection || profileSelection.context !== context) profileSelection = { previous: thGetManualProfile(), applied: null, context };
      selection = profileSelection;
      thSetManualProfile(profileId);
    }
    saveError = ''; saved = false; livePending++;
    const task = saveSettings({ ...getSettings(), ...patch }, { immediate });
    applyLive(defer); updateImageSaving();
    return task.then(value => {
      if (selection) selection.applied = value.active_custom_profile_id;
      return true;
    }, error => {
      liveFailed = true;
      if (!disposed && draft === editDraft) saveError = '自动保存失败，已恢复原设置。' + (error.message || '请重试。');
      return false;
    }).finally(() => {
      if (--livePending) return;
      if (profileSelection) {
        if (profileSelection.context === thGetProfileContextVersion()) thSetManualProfile(profileSelection.applied ?? profileSelection.previous);
        profileSelection = null;
      }
      const current = getSettings();
      if (!disposed && draft) {
        let refresh = false;
        for (const field of liveFields.values()) { const value = field.read(current); field.write(draft, value); refresh ||= field.structural && value !== field.value; }
        for (const sync of liveControls) sync();
        if (refresh && !root.hidden && ['home', 'profiles', 'profile', 'binding'].includes(page.name)) renderPreservingFocus();
        updateImageSaving();
      }
      liveFields.clear();
      if (liveFailed) applyLive();
      liveFailed = false;
    });
  }
  function liveSettings(patch, options) {
    if ('fab_enabled' in patch) patch = { ...patch, fab_auto_show: patch.fab_enabled };
    if (patch.replace_message_content === true) patch = { ...patch, enabled: true };
    const fields = Object.entries(patch).map(([key, value]) => ({ key, value, read: settings => settings[key], write: (target, value) => { target[key] = value; } }));
    return saveLive(patch, fields, options);
  }
  function useProfile(profile) {
    if (!profileReferences.has(profile)) { liveFields.delete('active_custom_profile_id'); draftProfileSelected = true; draft.active_custom_profile_id = profile.id; render(); return; }
    draftProfileSelected = false;
    const field = { key: 'active_custom_profile_id', structural: true, value: profile.id, read: settings => me(settings).id, write: (target, value) => {
      target.active_custom_profile_id = value;
      if (draftBaseline) { const baseline = JSON.parse(draftBaseline); baseline.active_custom_profile_id = value; draftBaseline = JSON.stringify(baseline); }
    } };
    saveLive({ active_custom_profile_id: profile.id }, [field], { immediate: true, profileId: profile.id });
    render();
  }
  function setRuleEnabled(rule, value) {
    rule.enabled = value;
    const reference = ruleReferences.get(rule), current = getSettings();
    if (!reference || !storedRule(current, reference)) return;
    const profiles = structuredClone(current.custom_profiles);
    storedRule({ custom_profiles: profiles }, reference).enabled = value;
    const field = { key: JSON.stringify(reference), value, read: settings => storedRule(settings, reference)?.enabled ?? value, write: (target, enabled) => {
      for (const profile of target.custom_profiles) for (const item of profile.rules) {
        const bound = ruleReferences.get(item);
        if (bound && JSON.stringify(bound) === JSON.stringify(reference)) item.enabled = enabled;
      }
    } };
    saveLive({ custom_profiles: profiles }, [field]);
  }
  function setBinding(profile, type, name) {
    const update = profiles => {
      if (type) for (const item of profiles) if (item.binding_type === type && item.binding_name === name) { item.binding_type = null; item.binding_name = ''; }
      const target = profiles.find(item => item.id === profile.id);
      target.binding_type = type; target.binding_name = name;
    };
    if (!profileReferences.has(profile)) { update(draft.custom_profiles); return; }
    const current = getSettings(), profiles = structuredClone(current.custom_profiles); update(profiles);
    const fields = [];
    for (const next of profiles) {
      const previous = current.custom_profiles.find(item => item.id === next.id);
      for (const key of ['binding_type', 'binding_name']) if (next[key] !== previous[key]) fields.push({
        key: next.id + ':' + key, structural: true, value: next[key], read: settings => settings.custom_profiles.find(item => item.id === next.id)?.[key] ?? (key === 'binding_type' ? null : ''),
        write: (target, value) => { const item = target.custom_profiles.find(item => item.id === next.id); if (item && profileReferences.has(item)) item[key] = value; },
      });
    }
    fields.push({ key: 'active_custom_profile_id', structural: true, value: me({ ...current, custom_profiles: profiles }).id, read: settings => me(settings).id, write: (target, value) => {
      target.active_custom_profile_id = value;
      if (draftBaseline) { const baseline = JSON.parse(draftBaseline); baseline.active_custom_profile_id = value; draftBaseline = JSON.stringify(baseline); }
    } });
    saveLive({ custom_profiles: profiles }, fields);
  }
  const switchRow = (parent, label, description, key, object = draft, after = null) => {
    const row = make('label', 'th-switch-row', '', parent), copy = make('div', '', '', row);
    make('span', '', label, copy); if (description) make('span', 'th-muted', description, copy);
    const input = make('input', 'th-switch', '', row); input.type = 'checkbox'; input.checked = !!object[key]; input.setAttribute('aria-label', label);
    input.addEventListener('change', () => { if (object === draft) liveSettings({ [key]: input.checked }); else setRuleEnabled(object, input.checked); after?.(); });
    liveControls.add(() => { if (input.isConnected) input.checked = !!object[key]; }); return input;
  };
  const field = (parent, label, value, onInput, { hint = '', multiline = false, placeholder = '', key = '', type = 'text' } = {}) => {
    const wrap = make('label', 'th-field', '', parent); make('span', 'th-label', label, wrap);
    const input = make(multiline ? 'textarea' : 'input', '', '', wrap); if (!multiline) input.type = type;
    input.value = value ?? ''; input.placeholder = placeholder;
    if (key) input.setAttribute('data-custom-field', key);
    input.addEventListener('input', () => onInput(input.value));
    if (hint) make('span', 'th-muted', hint, wrap); return input;
  };
  const slider = (parent, label, key, setting) => {
    const wrap = make('label', 'th-range-row', '', parent); make('span', 'th-label', label, wrap);
    const input = make('input', '', '', wrap); input.type = 'range'; input.min = '1'; input.max = '20'; input.step = '1'; input.value = String(draft[key]);
    const output = make('output', '', '', wrap);
    input.setAttribute('data-redaction-setting', setting);
    const sync = () => { if (input.isConnected) { input.value = String(draft[key]); output.textContent = input.value + 'px'; } };
    input.addEventListener('input', () => { output.textContent = input.value + 'px'; liveSettings({ [key]: Number(input.value) }, { defer: true }); });
    liveControls.add(sync); sync(); return input;
  };
  const nav = (parent, icon, label, detail, action, chip = '') => {
    const row = make('button', 'th-nav-row', '', parent); row.type = 'button'; row.append(thFa(doc, icon));
    const copy = make('span', 'th-nav-copy', '', row); make('span', '', label, copy); if (detail) make('span', 'th-muted', detail, copy);
    if (chip) make('span', 'th-chip', chip, row); row.append(thFa(doc, 'chevron-right')); thActivate(row, action); return row;
  };
  const choice = (parent, items, value, change, { radio = false, label = '' } = {}) => {
    const grid = make('div', 'th-choice-grid', '', parent);
    let selectedValue = value;
    if (radio) { grid.setAttribute('role', 'radiogroup'); grid.setAttribute('aria-label', label); }
    const select = selected => {
      for (const sibling of grid.children) {
        const active = sibling.dataset.value === selected;
        sibling.classList.toggle('th-active', active); sibling.setAttribute(radio ? 'aria-checked' : 'aria-pressed', String(active));
        if (radio) sibling.tabIndex = active ? 0 : -1;
      }
    };
    for (const [index, item] of items.entries()) {
      const element = button(item.icon, item.label, () => { if (selectedValue !== item.value) { change(item.value); selectedValue = item.value; } select(item.value); }, grid);
      element.classList.add('th-choice'); element.dataset.value = item.value;
      if (radio) {
        element.setAttribute('role', 'radio'); element.setAttribute('aria-label', item.ariaLabel || item.label);
        element.addEventListener('keydown', event => {
          const step = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
          if (!step && !['Home', 'End'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length;
          grid.children[next].click(); grid.children[next].focus();
        });
      }
      if (item.hint) make('span', 'th-muted', item.hint, element);
    }
    select(value);
    grid.__thSelect = value => { selectedValue = value; select(value); };
    return grid;
  };
  const notice = (parent, text) => { const row = make('div', 'th-notice', '', parent); row.append(thFa(doc, 'circle-info')); make('span', '', text, row); };
  const effectItems = [
    { value: 'none', icon: 'minus', label: '不打码' },
    { value: 'frosted', icon: 'cloud', label: '矩形磨砂' },
    { value: 'block', icon: 'square', label: '方块遮盖' },
    { value: 'blur', icon: 'water', label: '文字模糊' },
    { value: 'lines', icon: 'strikethrough', label: '墨线遮盖' },
  ];
  const renderEffects = (parent, rule, updatePreview = null, allowNone = true) => {
    make('span', 'th-label', '打码效果', parent);
    const effect = thRuleRedactionStyle(rule), selected = !allowNone && effect === 'none' ? 'blur' : effect;
    const grid = choice(parent, allowNone ? effectItems : effectItems.filter(item => item.value !== 'none'), selected, value => { rule.redaction_style = value; rule.blurred = value !== 'none'; if (!allowNone) rule.replacement_mode = 'redaction'; updatePreview?.(); });
    grid.setAttribute('data-custom-field', 'redaction_style'); return grid;
  };

  function renderHome(container) {
    const current = active();
    const summary = make('div', 'th-home-summary', '', container);
    switchRow(summary, '启用名称替换', current.name + ' · ' + current.rules.length + ' 条规则', 'enabled');
    const shortcuts = make('div', 'th-shortcuts', '', container);
    nav(shortcuts, 'spell-check', '替换规则', '配置与匹配', () => go({ name: 'profiles' }));
    nav(shortcuts, 'highlighter', '划词打码', '临时截图遮盖', () => go({ name: 'redaction' }));
    const list = make('div', 'th-nav-list', '', container);
    nav(list, 'eye', '显示与作用范围', '', () => go({ name: 'display' }));
    nav(list, 'grip', '悬浮控件', '', () => go({ name: 'floating' }), draft.fab_enabled ? '显示' : '隐藏');
    nav(list, 'arrows-rotate', '正文同步', '', () => go({ name: 'sync' }), draft.replace_message_content ? '开启' : '关闭');
    nav(list, 'box-archive', '导入与导出', '', () => go({ name: 'backup' }));
  }

  function renderProfiles(container) {
    const tools = make('div', 'th-form-toolbar', '', container);
    make('span', 'th-muted', draft.custom_profiles.length + ' 个配置', tools);
    button('plus', '新建配置', () => {
      const profile = { id: ne(), name: '配置 ' + (draft.custom_profiles.length + 1), rules: se(), binding_type: null, binding_name: '' };
      draft.custom_profiles.push(profile); go({ name: 'profile', id: profile.id });
    }, tools);
    const list = make('div', 'th-rule-list', '', container);
    for (const profile of draft.custom_profiles) {
      const row = make('div', 'th-rule-row', '', list);
      const chosen = draft.active_custom_profile_id === profile.id;
      const use = button(chosen ? 'circle-check' : 'circle', '使用配置：' + profile.name, () => useProfile(profile), row, true);
      use.classList.toggle('th-active', chosen);
      use.setAttribute('aria-pressed', String(chosen));
      const open = button('folder', profile.name, () => go({ name: 'profile', id: profile.id }), row);
      open.className = 'th-rule-open'; open.replaceChildren(thFa(doc, 'folder'));
      const copy = make('span', 'th-nav-copy', '', open); make('span', '', profile.name, copy);
      make('span', 'th-muted', profile.rules.length + ' 条规则' + (profile.binding_name ? ' · ' + profile.binding_name : ''), copy);
      if (chosen) make('span', 'th-chip is-current', '当前', open);
      open.append(thFa(doc, 'chevron-right'));
    }
  }

  function renderProfile(container, profile, avatars = new Map()) {
    field(container, '配置名称', profile.name, value => { profile.name = value; title.textContent = value || '配置详情'; });
    const tools = make('div', 'th-form-toolbar', '', container);
    button('plus', '新增规则', () => { profile.rules.push({ enabled: true, source: '', replacement_text: '', image_url: '', blurred: false, redaction_style: 'none', replacement_mode: 'text' }); go({ name: 'rule', id: profile.id, index: profile.rules.length - 1 }); }, tools, false, true);
    const actions = make('div', 'th-inline', '', tools);
    button('link', '绑定配置', () => go({ name: 'binding', id: profile.id }), actions, true);
    button('copy', '复制配置', () => { const copy = structuredClone(profile); copy.id = ne(); copy.name += ' 副本'; copy.binding_type = null; copy.binding_name = ''; draft.custom_profiles.push(copy); go({ name: 'profile', id: copy.id }); }, actions, true);
    const remove = button('trash', '删除配置', () => { draft.custom_profiles = draft.custom_profiles.filter(item => item.id !== profile.id); if (draft.active_custom_profile_id === profile.id) draft.active_custom_profile_id = draft.custom_profiles[0].id; page = { name: 'profiles' }; history = [{ name: 'home' }]; render(); }, actions, true);
    remove.disabled = draft.custom_profiles.length === 1;
    if (profile.binding_name) make('span', 'th-chip', (profile.binding_type === 'char' ? '角色 · ' : '用户 · ') + profile.binding_name, container);
    const list = make('div', 'th-rule-list', '', container);
    if (!profile.rules.length) { const empty = make('div', 'th-empty', '', list); empty.append(thFa(doc, 'spell-check')); make('span', '', '这里还没有规则', empty); }
    profile.rules.forEach((rule, index) => {
      const row = make('div', 'th-rule-row', '', list);
      const input = make('input', 'th-switch', '', row); input.type = 'checkbox'; input.checked = rule.enabled; input.setAttribute('aria-label', '启用规则：' + (rule.source || '新规则'));
      input.addEventListener('change', () => setRuleEnabled(rule, input.checked));
      liveControls.add(() => { if (input.isConnected) input.checked = rule.enabled; });
      const open = make('button', 'th-rule-open', '', row); open.type = 'button'; open.setAttribute('aria-label', '编辑规则：' + (rule.source || '新规则'));
      const effective = thEffectiveRule(rule, avatars), effect = thRuleRedactionStyle(effective), mode = thRuleReplacementMode(rule);
      const imageSource = thRuleImageSource(rule), imageURL = mode === 'image' ? effective.image_url : '';
      if (mode === 'image' && imageURL) {
        const thumb = make('span', 'th-rule-thumb', '', open), shape = thRuleImageShape(rule);
        thumb.setAttribute('data-image-rule-thumb', ''); thumb.style.borderRadius = shape === 'circle' ? '50%' : shape === 'rounded' ? '6px' : '0';
        const picture = thRuleImageThumbnail(doc, imageURL, rule, 28), image = picture.matches('img') ? picture : picture.querySelector('img');
        image.alt = '';
        image.addEventListener('error', () => { if (thumb.isConnected) thumb.replaceWith(thFa(doc, 'image')); }, { once: true });
        thumb.append(picture);
      } else open.append(thFa(doc, mode === 'image' ? 'image' : mode === 'text' ? 'font' : effectItems.find(item => item.value === effect)?.icon || 'water'));
      const copy = make('span', 'th-nav-copy', '', open); make('span', '', rule.source || '新规则', copy);
      const effectLabel = effectItems.find(item => item.value === effect)?.label;
      make('span', 'th-muted', mode === 'text' ? rule.replacement_text || '隐藏匹配文字' : mode === 'image' ? imageSource === 'char_avatar' ? '当前角色头像' : imageSource === 'user_avatar' ? '当前用户头像' : '图片替换' : effectLabel || '文字模糊', copy);
      open.append(thFa(doc, 'chevron-right')); thActivate(open, () => go({ name: 'rule', id: profile.id, index }));
    });
  }

  function renderRule(container, profile, rule) {
    switchRow(container, '启用这条规则', '', 'enabled', rule);
    field(container, '匹配文字', rule.source, value => { rule.source = value; updatePreview(); }, { multiline: true, key: 'source', placeholder: '{{user}}、{{char}} 或其他文字', hint: '多个词可用逗号、分号或换行分隔。{{user}} 与 {{char}} 会跟随当前聊天。' });
    make('span', 'th-label', '替换方式', container);
    let mode = thRuleReplacementMode(rule);
    const modes = choice(container, [
      { value: 'text', icon: 'font', label: '文字', ariaLabel: '文字替换' },
      { value: 'image', icon: 'image', label: '图片', ariaLabel: '图片替换' },
      { value: 'redaction', icon: 'eye-slash', label: '打码' },
    ], mode, value => {
      cancelCropDrag();
      mode = value; rule.replacement_mode = value;
      uploadVersion++; if (imageOperation) pendingImages.delete(imageOperation); imageOperation = null;
      uploadButton.disabled = imageUrl.disabled = false; removeImage.disabled = !Q(rule.image_url);
      updateModePanels(); updateImageControls(); updatePreview(); updateImageSaving();
    }, { radio: true, label: '替换方式' });
    modes.classList.add('th-rule-modes'); modes.setAttribute('data-custom-field', 'replacement_mode');
    const legacyCombination = !rule.replacement_mode && Number(!!rule.replacement_text.trim()) + Number(!!Q(rule.image_url)) + Number(thRuleRedactionStyle(rule) !== 'none') > 1;
    const legacyNote = make('span', 'th-muted', legacyCombination ? '旧规则包含组合效果；切换方式后按当前选项处理。' : '', container);
    const textBody = make('div', 'th-rule-mode-panel th-stack', '', container); textBody.dataset.ruleMode = 'text';
    field(textBody, '替换文字', rule.replacement_text, value => { rule.replacement_text = value; updatePreview(); }, { multiline: true, key: 'replacement_text', hint: '可用 *斜体*、**粗体** 或 `代码`。留空会隐藏匹配文字。' });
    const imageBody = make('div', 'th-rule-mode-panel th-stack', '', container); imageBody.dataset.ruleMode = 'image';
    make('span', 'th-label', '图片来源', imageBody);
    const sources = choice(imageBody, [
      { value: 'custom', icon: 'image', label: '自定义', ariaLabel: '自定义图片' },
      { value: 'char_avatar', icon: 'user', label: '角色头像', ariaLabel: '当前角色头像' },
      { value: 'user_avatar', icon: 'user-pen', label: '用户头像', ariaLabel: '当前用户头像' },
    ], thRuleImageSource(rule), value => {
      cancelCropDrag();
      rule.image_source = value;
      uploadVersion++; if (imageOperation) pendingImages.delete(imageOperation); imageOperation = null;
      uploadButton.disabled = imageUrl.disabled = false;
      updateImageControls(); updatePreview(); updateImageSaving();
    }, { radio: true, label: '图片来源' });
    sources.classList.add('th-image-option-row', 'th-image-source-choices');
    sources.setAttribute('data-custom-field', 'image_source');
    const uploadRow = make('div', 'th-image-upload', '', imageBody);
    const thumbnail = make('div', 'th-image-thumb', '', uploadRow); thumbnail.setAttribute('data-image-preview', '');
    const uploadCopy = make('div', 'th-image-upload-copy', '', uploadRow);
    const fileInput = make('input', '', '', imageBody); fileInput.type = 'file'; fileInput.accept = 'image/*'; fileInput.hidden = true; fileInput.setAttribute('data-image-upload', '');
    const uploadButton = button('image', '选择本地图片', () => fileInput.click(), uploadCopy);
    const imageStatus = make('span', 'th-muted', '', uploadCopy); imageStatus.setAttribute('role', 'status'); imageStatus.setAttribute('aria-live', 'polite');
    let filename = '', uploadVersion = 0, imageOperation = null, imageAvatars = new Map();
    const removeImage = button('trash', '移除图片', () => {
      uploadVersion++; filename = ''; rule.image_url = '';
      updateImageControls(); updatePreview();
    }, uploadRow, true);
    const imageUrl = field(imageBody, '图片 URL', /^data:/i.test(rule.image_url) || thStoredImagePath(rule.image_url) ? '' : rule.image_url, value => {
      uploadVersion++; filename = ''; rule.image_url = value;
      updateImageControls(); updatePreview();
    }, { key: 'image_url', type: 'url', placeholder: 'https://…', hint: '也可以填写图片链接。大尺寸 PNG / JPG 会自动缩小。' });
    make('span', 'th-label', '图片形状', imageBody);
    let imageShape = thRuleImageShape(rule);
    const shapes = choice(imageBody, [
      { value: 'original', icon: 'image', label: '原图' }, { value: 'circle', icon: 'circle', label: '圆形' },
      { value: 'square', icon: 'square', label: '方形' }, { value: 'rounded', icon: 'image', label: '圆角' },
    ], imageShape, value => {
      imageShape = value; rule.image_shape = value;
      if (value !== 'original') rule.image_width = rule.image_height = Math.max(thImageDimension(rule.image_width) ?? 0, thImageDimension(rule.image_height) ?? 0) || null;
      updateImageSizes(); updatePreview();
    });
    shapes.classList.add('th-image-option-row', 'th-image-shape-choices');
    const imageSizes = make('div', 'th-stack', '', imageBody), squareSize = make('div', '', '', imageBody), sizeControls = [];
    const imageSizeControl = (parent, key, label, read, write) => {
      const row = make('label', 'th-range-row th-image-size-row', '', parent); make('span', 'th-label', label, row);
      const range = make('input', '', '', row); range.type = 'range'; range.min = '0'; range.max = '512'; range.step = '1'; range.setAttribute('aria-label', '图片' + label + '（px）'); range.setAttribute('data-image-range', key);
      const number = make('input', '', '', row); number.type = 'number'; number.min = '0'; number.step = 'any'; number.placeholder = String(TH_IMAGE_DEFAULT_SIZE); number.title = '0 或留空使用默认 ' + TH_IMAGE_DEFAULT_SIZE + 'px'; number.inputMode = 'decimal'; number.setAttribute('aria-label', '图片' + label + '（px）'); number.setAttribute('data-custom-field', key);
      const sync = () => { const value = read(); range.max = String(Math.max(512, Number(range.max), Math.ceil(value ?? 0))); range.step = value !== null && !Number.isInteger(value) ? 'any' : '1'; range.value = String(value ?? 0); number.value = value ?? ''; };
      const apply = value => { rule.image_shape = imageShape; write(thImageDimension(value)); sync(); updatePreview(); };
      range.addEventListener('input', () => apply(Math.round(Number(range.value)))); number.addEventListener('input', () => apply(number.value)); number.addEventListener('blur', sync);
      sizeControls.push(sync); sync();
    };
    imageSizeControl(imageSizes, 'image_width', '宽度', () => thImageDimension(rule.image_width), value => { rule.image_width = value; });
    imageSizeControl(imageSizes, 'image_height', '高度', () => thImageDimension(rule.image_height), value => { rule.image_height = value; });
    imageSizeControl(squareSize, 'image_size', '大小', () => Math.max(thImageDimension(rule.image_width) ?? 0, thImageDimension(rule.image_height) ?? 0) || null, value => { rule.image_width = rule.image_height = value; });
    make('span', 'th-muted', '默认 25 × 25px，0 或留空恢复默认。原图在设定尺寸内保持比例，圆形、方形和圆角保持等边。', imageBody);
    const viewKey = profile.id + ':' + page.index;
    const adjustmentView = imageAdjustmentViews.get(viewKey) ?? { open: false, touchMove: false, touchDevice: doc.defaultView.navigator.maxTouchPoints > 0 || doc.defaultView.matchMedia('(pointer: coarse)').matches };
    imageAdjustmentViews.set(viewKey, adjustmentView);
    const framing = make('div', 'th-disclosure', '', imageBody); imageBody.insertBefore(framing, imageSizes);
    const adjustmentToggle = button('chevron-down', '调整头像', () => {
      adjustmentView.open = !adjustmentView.open;
      if (!adjustmentView.open) { adjustmentView.touchMove = false; cancelCropDrag(); }
      syncAdjustmentView(); if (adjustmentView.open) updatePreview(false);
    }, framing);
    adjustmentToggle.classList.add('th-disclosure-toggle'); adjustmentToggle.setAttribute('data-image-adjustment-toggle', '');
    const adjustmentBody = make('div', 'th-stack th-image-adjustment-body', '', framing); adjustmentBody.setAttribute('data-image-adjustment', ''); adjustmentBody.id = 'th-image-adjustment-' + ne();
    adjustmentToggle.setAttribute('aria-controls', adjustmentBody.id);
    const cropStage = make('div', 'th-image-crop-stage', '', adjustmentBody); cropStage.setAttribute('data-image-crop-stage', ''); cropStage.setAttribute('role', 'group'); cropStage.setAttribute('aria-label', '拖动调整图片位置'); cropStage.tabIndex = 0;
    const gestureHint = make('span', 'th-muted', '', adjustmentBody);
    const zoomRow = make('label', 'th-range-row', '', adjustmentBody); make('span', 'th-label', '放大', zoomRow);
    const zoomRange = make('input', '', '', zoomRow); zoomRange.type = 'range'; zoomRange.min = '1'; zoomRange.max = '4'; zoomRange.step = '.01'; zoomRange.setAttribute('aria-label', '放大倍率'); zoomRange.setAttribute('data-image-crop', 'image_zoom');
    const zoomOutput = make('output', '', '', zoomRow);
    const cropFields = make('div', 'th-image-crop-fields', '', adjustmentBody); cropFields.setAttribute('data-image-crop-fields', '');
    const cropControls = [];
    const cropControl = (key, label, min, max, step, read) => {
      const number = field(cropFields, label, '', value => {
        const crop = thRuleImageCrop(rule, imageAvatars);
        crop[key === 'image_position_x' ? 'x' : key === 'image_position_y' ? 'y' : 'zoom'] = thImageCropValue(value, key === 'image_zoom' ? 1 : 50, min, max);
        thSetRuleImageCrop(rule, crop, imageAvatars); updatePreview(false);
      }, { type: 'number', key });
      number.min = String(min); number.max = String(max); number.step = key === 'image_zoom' ? '.01' : 'any'; number.inputMode = 'decimal';
      const sync = () => { number.value = String(read(thRuleImageCrop(rule, imageAvatars))); };
      cropControls.push(sync);
    };
    cropControl('image_position_x', '横向（%）', 0, 100, 1, crop => crop.x);
    cropControl('image_position_y', '纵向（%）', 0, 100, 1, crop => crop.y);
    cropControl('image_zoom', '倍率（×）', 1, 4, .05, crop => crop.zoom);
    zoomRange.addEventListener('input', () => { thSetRuleImageCrop(rule, { ...thRuleImageCrop(rule, imageAvatars), zoom: Number(zoomRange.value) }, imageAvatars); updatePreview(false); });
    const cropActions = make('div', 'th-inline th-image-crop-actions', '', adjustmentBody);
    const moveCropButton = button('hand', '移动头像', () => { cancelCropDrag(); adjustmentView.touchMove = !adjustmentView.touchMove; syncAdjustmentView(); }, cropActions);
    moveCropButton.setAttribute('data-image-crop-move', '');
    const resetCrop = button('arrow-rotate-left', '恢复默认', () => { thSetRuleImageCrop(rule, { x: 50, y: 50, zoom: 1 }, imageAvatars); updatePreview(false); }, cropActions);
    const memoryHint = make('span', 'th-muted', '', adjustmentBody);
    let cropDrag = null, cropPinch = null, cropRaf = null, pendingCrop = null, suppressTouchScroll = false, adjustmentSource = null;
    function cancelCropDrag() {
      if (cropRaf !== null) doc.defaultView.cancelAnimationFrame(cropRaf);
      cropRaf = null; pendingCrop = null;
      const previous = cropDrag; cropDrag = cropPinch = null; suppressTouchScroll = false; cropStage.classList.remove('is-dragging');
      if (previous?.pointer && cropStage.hasPointerCapture?.(previous.id)) cropStage.releasePointerCapture(previous.id);
    }
    stopImageAdjustment = cancelCropDrag;
    function flushCropDrag() {
      if (cropRaf !== null) doc.defaultView.cancelAnimationFrame(cropRaf);
      cropRaf = null;
      const gesture = cropPinch ?? cropDrag;
      if (!gesture || !pendingCrop || mode !== 'image' || disposed || root.hidden || !imageBody.isConnected || saving || exporting) return;
      if (gesture.source !== thRuleImageUrl(rule, imageAvatars)) { cancelCropDrag(); return; }
      thSetRuleImageCrop(rule, pendingCrop, imageAvatars); pendingCrop = null; updatePreview(false); updateImageSaving();
    }
    function moveCrop(point, id) {
      if (!cropDrag || id !== cropDrag.id) return;
      const dx = point.clientX - cropDrag.x, dy = point.clientY - cropDrag.y;
      if (!cropDrag.moved && Math.hypot(dx, dy) < 3) return;
      cropDrag.moved = true;
      pendingCrop = { ...cropDrag.crop,
        x: Math.abs(cropDrag.overflowX) < .5 ? cropDrag.crop.x : cropDrag.crop.x - dx * 100 / cropDrag.overflowX,
        y: Math.abs(cropDrag.overflowY) < .5 ? cropDrag.crop.y : cropDrag.crop.y - dy * 100 / cropDrag.overflowY };
      if (cropRaf === null) cropRaf = doc.defaultView.requestAnimationFrame(flushCropDrag);
    }
    function cropLayout() {
      const image = cropStage.querySelector('img');
      if (mode !== 'image' || !image?.naturalWidth || !image.naturalHeight) return null;
      const frame = image.parentElement.classList.contains('th-image-frame') ? image.parentElement : image;
      const rect = frame.getBoundingClientRect(), crop = thRuleImageCrop(rule, imageAvatars);
      const ratio = doc.defaultView.getComputedStyle(image).objectFit === 'contain' ? Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight) : Math.max(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
      return { rect, crop, source: thRuleImageUrl(rule, imageAvatars), contentWidth: image.naturalWidth * ratio, contentHeight: image.naturalHeight * ratio };
    }
    function startCropDrag(point, id, pointer) {
      const layout = cropLayout(); if (!layout) return false;
      cropDrag = { id, pointer, x: point.clientX, y: point.clientY, crop: layout.crop, source: layout.source,
        overflowX: layout.contentWidth * layout.crop.zoom - layout.rect.width, overflowY: layout.contentHeight * layout.crop.zoom - layout.rect.height, moved: false };
      cropStage.classList.add('is-dragging'); return true;
    }
    cropStage.addEventListener('pointerdown', event => {
      if (event.pointerType === 'touch' || cropDrag || cropPinch || event.button !== 0 || !startCropDrag(event, event.pointerId, true)) return;
      cropStage.setPointerCapture(event.pointerId); cropStage.classList.add('is-dragging'); event.preventDefault();
    });
    cropStage.addEventListener('pointermove', event => { if (event.pointerType !== 'touch') moveCrop(event, event.pointerId); });
    cropStage.addEventListener('pointerup', event => { if (event.pointerType === 'touch' || !cropDrag?.pointer || event.pointerId !== cropDrag.id) return; moveCrop(event, event.pointerId); flushCropDrag(); cancelCropDrag(); });
    cropStage.addEventListener('pointercancel', event => { if (cropDrag?.pointer && event.pointerId === cropDrag.id) cancelCropDrag(); });
    cropStage.addEventListener('lostpointercapture', event => { if (cropDrag?.pointer && event.pointerId === cropDrag.id) cancelCropDrag(); });
    const preventTouch = event => { if (event.cancelable) event.preventDefault(); };
    function startCropPinch(touches) {
      const layout = cropLayout(); if (!layout || touches.length < 2) return false;
      const first = touches[0], second = touches[1], cx = (first.clientX + second.clientX) / 2 - layout.rect.left, cy = (first.clientY + second.clientY) / 2 - layout.rect.top;
      const width = layout.contentWidth * layout.crop.zoom, height = layout.contentHeight * layout.crop.zoom;
      cropPinch = { ...layout, ids: [first.identifier, second.identifier], distance: Math.max(8, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)),
        anchorX: thImageCropValue((cx + (width - layout.rect.width) * layout.crop.x / 100) / width, .5, 0, 1),
        anchorY: thImageCropValue((cy + (height - layout.rect.height) * layout.crop.y / 100) / height, .5, 0, 1) };
      suppressTouchScroll = true; cropStage.classList.add('is-dragging'); return true;
    }
    cropStage.addEventListener('touchstart', event => {
      if (!adjustmentView.touchDevice) { adjustmentView.touchDevice = true; syncAdjustmentView(); }
      if (event.touches.length >= 2) {
        flushCropDrag(); cancelCropDrag(); if (startCropPinch(event.touches)) preventTouch(event);
      } else if (event.touches.length === 1) {
        suppressTouchScroll = false;
        if (adjustmentView.touchMove) { const point = event.touches[0]; if (startCropDrag(point, point.identifier, false)) preventTouch(event); }
      }
    }, { passive: false });
    cropStage.addEventListener('touchmove', event => {
      if (cropPinch) {
        const points = Array.from(event.touches), first = points.find(point => point.identifier === cropPinch.ids[0]), second = points.find(point => point.identifier === cropPinch.ids[1]);
        if (!first || !second) return;
        preventTouch(event);
        const zoom = Number(thImageCropValue(cropPinch.crop.zoom * Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY) / cropPinch.distance, 1, 1, 4).toFixed(2));
        const cx = (first.clientX + second.clientX) / 2 - cropPinch.rect.left, cy = (first.clientY + second.clientY) / 2 - cropPinch.rect.top;
        const width = cropPinch.contentWidth * zoom, height = cropPinch.contentHeight * zoom, dx = width - cropPinch.rect.width, dy = height - cropPinch.rect.height;
        pendingCrop = { zoom, x: Math.abs(dx) < .5 ? cropPinch.crop.x : (cropPinch.anchorX * width - cx) * 100 / dx,
          y: Math.abs(dy) < .5 ? cropPinch.crop.y : (cropPinch.anchorY * height - cy) * 100 / dy };
        if (cropRaf === null) cropRaf = doc.defaultView.requestAnimationFrame(flushCropDrag);
      } else if (cropDrag && !cropDrag.pointer) {
        const point = Array.from(event.touches).find(point => point.identifier === cropDrag.id);
        if (point) { preventTouch(event); moveCrop(point, point.identifier); }
      } else if (suppressTouchScroll) preventTouch(event);
    }, { passive: false });
    cropStage.addEventListener('touchend', event => {
      const pinching = !!cropPinch;
      if (cropDrag || cropPinch) flushCropDrag();
      cancelCropDrag();
      if (event.touches.length >= 2 && startCropPinch(event.touches)) preventTouch(event);
      else if (event.touches.length === 1) {
        if (adjustmentView.touchMove) { const point = event.touches[0]; startCropDrag(point, point.identifier, false); preventTouch(event); }
        else if (pinching) { suppressTouchScroll = true; preventTouch(event); }
      }
    }, { passive: false });
    cropStage.addEventListener('touchcancel', cancelCropDrag, { passive: true });
    cropStage.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key) || !cropStage.querySelector('img')) return;
      event.preventDefault(); const crop = thRuleImageCrop(rule, imageAvatars), step = event.shiftKey ? 10 : 1;
      if (event.key === 'ArrowLeft') crop.x += step; if (event.key === 'ArrowRight') crop.x -= step;
      if (event.key === 'ArrowUp') crop.y += step; if (event.key === 'ArrowDown') crop.y -= step;
      thSetRuleImageCrop(rule, crop, imageAvatars); updatePreview(false); updateImageSaving();
    });
    function syncAdjustmentView() {
      const avatar = thRuleImageSource(rule) !== 'custom';
      thButtonContent(adjustmentToggle, adjustmentView.open ? 'chevron-up' : 'chevron-down', avatar ? '调整头像' : '调整图片');
      adjustmentToggle.setAttribute('aria-expanded', String(adjustmentView.open)); adjustmentBody.hidden = !adjustmentView.open;
      const touchDevice = adjustmentView.touchDevice || doc.defaultView.navigator.maxTouchPoints > 0 || doc.defaultView.matchMedia('(pointer: coarse)').matches;
      moveCropButton.hidden = !touchDevice; moveCropButton.setAttribute('aria-pressed', String(!!adjustmentView.touchMove)); moveCropButton.classList.toggle('th-active', !!adjustmentView.touchMove);
      const moveLabel = avatar ? '移动头像' : '移动图片';
      thButtonContent(moveCropButton, 'hand', adjustmentView.touchMove ? '完成移动' : moveLabel);
      cropStage.classList.toggle('is-move-mode', !!adjustmentView.touchMove);
      gestureHint.textContent = touchDevice ? adjustmentView.touchMove ? '单指移动图片，双指缩放；完成后可继续上下滚动。' : `单指上下滚动，双指缩放；点“${moveLabel}”可拖动定位。` : '拖动图片调整位置，也可用方向键微调。';
      memoryHint.textContent = avatar ? '按头像记住构图，保存后生效；新头像默认居中。' : '保存后应用到这条图片规则。';
    }
    function updateCropStage(source) {
      if (!adjustmentView.open) return;
      const signature = JSON.stringify([source, thRuleImageShape(rule), rule.image_width, rule.image_height, thRuleImageCrop(rule, imageAvatars, source)]);
      if (cropStage.__thImagePaint === signature) return;
      cropStage.__thImagePaint = signature;
      cropStage.replaceChildren(source ? thRuleImageThumbnail(doc, source, rule, 176) : thFa(doc, 'image'));
      cropStage.querySelector('img')?.setAttribute('draggable', 'false');
    }
    const redactionBody = make('div', 'th-rule-mode-panel th-stack', '', container); redactionBody.dataset.ruleMode = 'redaction';
    const preview = make('div', 'th-preview th-chat-preview no-theme-sync', '', container);
    let syncRuleStrength = () => {};
    function updateImageSizes() { imageSizes.hidden = imageShape !== 'original'; squareSize.hidden = imageShape === 'original'; for (const sync of sizeControls) sync(); }
    function updateModePanels() {
      textBody.hidden = mode !== 'text'; imageBody.hidden = mode !== 'image'; redactionBody.hidden = mode !== 'redaction';
      legacyNote.hidden = !legacyCombination || !!rule.replacement_mode;
      if (mode === 'image' && preview.parentElement !== imageBody) imageBody.insertBefore(preview, framing);
      else if (mode !== 'image' && preview.parentElement !== container) container.append(preview);
    }
    function updateImageControls(avatars = null) {
      imageAvatars = avatars ?? new Map();
      imageShape = thRuleImageShape(rule); shapes.__thSelect(imageShape); updateImageSizes();
      const avatar = thRuleImageSource(rule) !== 'custom';
      const source = thRuleImageUrl(rule, imageAvatars), stored = !avatar && thStoredImagePath(source), local = !avatar && (/^data:/i.test(source) || !!stored);
      if (adjustmentSource !== source) { cancelCropDrag(); adjustmentView.touchMove = false; adjustmentSource = source; }
      syncAdjustmentView();
      zoomRange.disabled = moveCropButton.disabled = !source; for (const input of cropFields.querySelectorAll('input')) input.disabled = !source;
      uploadRow.classList.toggle('th-avatar-upload', avatar);
      uploadButton.hidden = removeImage.hidden = avatar;
      imageUrl.closest('.th-field').hidden = avatar;
      imageUrl.value = local ? '' : rule.image_url;
      updateImageThumbnail(source);
      thButtonContent(uploadButton, 'image', source ? '更换本地图片' : '选择本地图片');
      removeImage.disabled = !source;
      imageStatus.classList.remove('th-error');
      imageStatus.textContent = avatar ? source ? thRuleImageSource(rule) === 'char_avatar' ? '当前角色头像' : '当前用户头像' : '暂未获取到头像' : filename || (source ? stored ? '已保存到酒馆用户目录' : local ? '保存时写入用户目录' : '使用图片链接' : '保存时写入用户目录');
      imageStatus.title = stored || imageStatus.textContent;
    }
    function updateImageThumbnail(source = thRuleImageUrl(rule, imageAvatars)) {
      const shape = thRuleImageShape(rule), signature = JSON.stringify([source, shape, rule.image_width, rule.image_height, thRuleImageCrop(rule, imageAvatars, source)]);
      if (thumbnail.__thImagePaint === signature) return;
      thumbnail.__thImagePaint = signature;
      thSetStyles(thumbnail, { 'border-radius': shape === 'circle' ? '50%' : shape === 'rounded' ? '18%' : '0' });
      thumbnail.replaceChildren(source ? thRuleImageThumbnail(doc, source, rule) : thFa(doc, 'image'));
    }
    function updatePreview(syncChat = true) {
      const effective = thEffectiveRule(rule, imageAvatars);
      for (const sync of cropControls) sync();
      const crop = thRuleImageCrop(rule, imageAvatars); resetCrop.disabled = crop.x === 50 && crop.y === 50 && crop.zoom === 1;
      zoomRange.value = String(crop.zoom); zoomOutput.textContent = Number(crop.zoom.toFixed(2)) + '×';
      if (mode === 'image') { updateImageThumbnail(effective.image_url); updateCropStage(effective.image_url); }
      syncRuleStrength(effective);
      if (syncChat) thSyncChatPreview(preview);
      const rendered = $e(fe(ie(rule.source)[0] || '') || '示例文字', effective, draft, doc);
      if (mode === 'image') preview.replaceChildren(doc.createTextNode('示例'), rendered, doc.createTextNode('消息'));
      else preview.replaceChildren(rendered);
    }
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0]; fileInput.value = ''; if (!file) return;
      const editDraft = draft, version = ++uploadVersion, operation = {};
      imageOperation = operation;
      pendingImages.add(operation); updateImageSaving();
      const active = () => !disposed && !root.hidden && draft === editDraft && pendingImages.has(operation) && version === uploadVersion && editDraft.custom_profiles.includes(profile) && profile.rules.includes(rule);
      uploadButton.disabled = imageUrl.disabled = removeImage.disabled = true;
      imageStatus.classList.remove('th-error'); imageStatus.textContent = '正在读取图片…';
      try {
        const source = await thReadLocalImage(file, doc.defaultView, active);
        if (!active() || !source) return;
        rule.image_url = source; filename = file.name;
        if (imageBody.isConnected) { updateImageControls(); updatePreview(); }
      } catch {
        if (active() && imageBody.isConnected) { imageStatus.classList.add('th-error'); imageStatus.textContent = '图片读取失败，请选择可打开的图片。'; imageStatus.title = imageStatus.textContent; }
      } finally {
        pendingImages.delete(operation); if (imageOperation === operation) imageOperation = null; updateImageSaving();
        if (draft === editDraft && version === uploadVersion && imageBody.isConnected) { uploadButton.disabled = imageUrl.disabled = false; removeImage.disabled = !Q(rule.image_url); }
      }
    });
    renderEffects(redactionBody, rule, updatePreview, false);
    const strengthGroup = make('div', 'th-stack', '', redactionBody);
    const strengthRow = make('label', 'th-range-row', '', strengthGroup);
    make('span', 'th-label', '模糊强度', strengthRow);
    const strengthInput = make('input', '', '', strengthRow); strengthInput.type = 'range'; strengthInput.min = '1'; strengthInput.max = '20'; strengthInput.step = '0.1';
    strengthInput.setAttribute('aria-label', '模糊强度'); strengthInput.setAttribute('data-custom-field', 'redaction_strength');
    const strengthOutput = make('output', '', '', strengthRow);
    const strengthTools = make('div', 'th-inline', '', strengthGroup);
    const useDefault = button('arrow-rotate-left', '使用默认', () => { rule.redaction_strength = null; updatePreview(); }, strengthTools);
    syncRuleStrength = effective => {
      const inherited = rule.redaction_strength == null, value = Math.max(1, Math.min(20, rule.redaction_strength ?? draft.rule_redaction_strength ?? 4));
      strengthInput.value = String(value); strengthOutput.textContent = (inherited ? '默认 ' : '') + value + 'px'; useDefault.disabled = inherited;
      const effect = thRuleRedactionStyle(effective); strengthGroup.hidden = effect !== 'blur' && effect !== 'frosted';
    };
    strengthInput.addEventListener('input', () => { rule.redaction_strength = Number(strengthInput.value); updatePreview(); updateImageSaving(); });
    make('span', 'th-muted', '遮盖匹配到的原文字，保留它的位置。', redactionBody);
    refreshAvatarPreview = avatars => { if (imageBody.isConnected && mode === 'image' && thRuleImageSource(rule) !== 'custom') { updateImageControls(avatars); updatePreview(); } };
    updateImageSizes(); updateModePanels(); updateImageControls(); updatePreview();
    button('trash', '删除这条规则', () => { profile.rules.splice(page.index, 1); page = { name: 'profile', id: profile.id }; history.pop(); render(); }, container);
  }

  function renderBinding(container, profile) {
    notice(container, '绑定后，切换到对应角色或用户时会自动使用该配置。');
    const list = make('div', 'th-nav-list', '', container);
    for (const [type, name, icon, label] of [['char', Y(), 'user', '当前角色'], ['user', X(), 'user-pen', '当前用户']]) {
      const row = nav(list, icon, label, name || '当前未选择', () => { setBinding(profile, type, name); page = history.pop(); render(); }); row.disabled = !name;
    }
    if (profile.binding_name) button('link-slash', '解除绑定', () => { setBinding(profile, null, ''); page = history.pop(); render(); }, container);
  }

  function renderRedaction(container) {
    notice(container, '工具条左侧图标依次切换划词、直线与矩形。选字或拖动绘制后，点“打码”固定遮盖。手机选“选字”或“绘制”操作，选“滚动”滑动页面。');
    const enter = button('highlighter', '进入划词打码', async () => { if (!hasChanges() || await commit()) { close(); thSelectionRedactor?.enterMode(); } }, container, false, true);
    enter.setAttribute('data-image-ready', ''); enter.setAttribute('data-redaction-entry', '');
    const preview = make('div', 'th-preview', '', container);
    const usesBlur = effect => effect === 'blur' || effect === 'frosted';
    const update = () => {
      preview.replaceChildren(); const sample = make('span', '', '这几句话暂时隐藏', preview);
      thApplyRuleRedaction(sample, { redaction_style: draft.selection_redaction_style }, { rule_redaction_strength: draft.selection_redaction_strength });
      strength.parentElement.hidden = !usesBlur(draft.selection_redaction_style);
      const hasBlurRules = me(getSettings()).rules.some(rule => rule.enabled && rule.source.trim() && rule.redaction_strength == null && usesBlur(thRuleRedactionStyle(thEffectiveRule(rule))));
      ruleStrength.parentElement.hidden = ruleNote.hidden = !hasBlurRules;
    };
    const effects = choice(container, effectItems.filter(item => item.value !== 'none'), draft.selection_redaction_style, value => { liveSettings({ selection_redaction_style: value }); thSelectionRedactor?.setEffect(value); update(); });
    liveControls.add(() => { if (effects.isConnected) { effects.__thSelect(draft.selection_redaction_style); update(); } });
    const strength = slider(container, '划词模糊强度', 'selection_redaction_strength', 'selection-strength'); strength.addEventListener('input', update);
    const ruleStrength = slider(container, '规则模糊强度', 'rule_redaction_strength', 'rule-strength');
    const ruleNote = make('span', 'th-muted', '使用默认强度的模糊与磨砂规则', container); update();
    notice(container, '划词、直线与矩形共用效果选择，切换工具保留当前效果；模糊与磨砂使用同一强度。退出打码模式会清除全部临时遮盖，关闭工具条会保留遮盖。');
  }

  function renderDisplay(container) {
    notice(container, '当前规则也会应用到首页、普通弹窗及可访问网页中的普通文字，输入框和编辑区自动跳过。');
    const section = make('div', 'th-section', '', container);
    switchRow(section, '遮盖消息标题名字', '处理楼层顶部的用户名和角色名', 'replace_message_header_names');
    switchRow(section, '回声小剧场', '应用当前配置的显示规则', 'replace_echo_theater');
    switchRow(section, '千夜浮梦', '应用当前配置的显示规则', 'replace_qianye_theater');
  }

  function renderFloating(container) {
    switchRow(container, '显示悬浮控件', '在聊天页面快速开关、打码和打开设置', 'fab_enabled');
    make('span', 'th-label', '停靠位置', container);
    const sides = choice(container, [{ value: 'left', icon: 'angles-left', label: '左侧' }, { value: 'right', icon: 'angles-right', label: '右侧' }], draft.fab_pos_x < .5 ? 'left' : 'right', value => liveSettings({ fab_pos_x: value === 'left' ? .015 : .985 }));
    liveControls.add(() => { if (sides.isConnected) sides.__thSelect(draft.fab_pos_x < .5 ? 'left' : 'right'); });
    switchRow(container, '显示正文同步按钮', '把正文同步操作加入悬浮控件', 'fab_show_content_sync_button');
  }

  function renderSync(container) {
    notice(container, '正文同步会写回聊天记录，影响发送给模型的内容。截图打码通常只需要显示替换或划词打码。');
    switchRow(container, '同步替换正文内容', '切换聊天或卸载脚本时，会关闭同步并检查原文备份', 'replace_message_content');
  }

  function renderBackup(container) {
    notice(container, '导出文件包含配置名称、绑定信息、替换规则和本地图片。导入后点击“保存”，图片会写入当前酒馆用户目录。');
    button('file-export', '导出规则配置', async () => {
      if (pendingImages.size || saving || exporting) return;
      exporting = true; saveError = ''; updateImageSaving();
      try {
        const value = await thExportImageReferences(S.parse({ ...ue(draft), custom_profiles: ce(draft.custom_profiles, '') }));
        if (disposed) return;
        const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
        const link = doc.createElement('a'); link.href = url; link.download = '名称替换规则配置.json'; doc.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 0);
      } catch (error) { saveError = error.message || '导出失败，请重试。'; }
      finally { exporting = false; updateImageSaving(); }
    }, container).setAttribute('data-image-ready', '');
    const input = make('input', '', '', container); input.type = 'file'; input.accept = 'application/json,.json'; input.hidden = true;
    button('file-import', '导入规则配置', () => input.click(), container);
    input.addEventListener('change', async () => {
      const file = input.files?.[0]; if (!file) return;
      const editDraft = draft;
      try {
        const value = S.parse(JSON.parse(await file.text()));
        if (disposed || root.hidden || draft !== editDraft) return;
        draft.custom_profiles = ce(value.custom_profiles, '');
        draft.active_custom_profile_id = value.active_custom_profile_id;
        draftProfileSelected = true; liveFields.delete('active_custom_profile_id');
        go({ name: 'profiles' });
      } catch { make('div', 'th-error', '导入失败，请检查规则配置文件。', container); }
      input.value = '';
    });
    make('div', 'th-muted', '导入后可继续检查配置，点击“保存”才会生效。', container);
  }

  function renderPreservingFocus(avatars = null) {
    const focused = doc.activeElement, scrollTop = body.scrollTop;
    const key = focused?.getAttribute('data-custom-field'), label = focused?.closest('.th-field')?.querySelector('.th-label')?.textContent;
    const start = focused?.selectionStart, end = focused?.selectionEnd;
    render(avatars); body.scrollTop = scrollTop;
    const input = [...body.querySelectorAll('input,textarea')].find(input => key ? input.getAttribute('data-custom-field') === key : label && input.closest('.th-field')?.querySelector('.th-label')?.textContent === label);
    if (input) { input.focus({ preventScroll: true }); if (start !== null && start !== undefined) input.setSelectionRange(start, end); }
  }
  function render(avatars = null) {
    if (!draft) return;
    stopImageAdjustment?.(); stopImageAdjustment = null;
    refreshAvatarPreview = null;
    liveControls.clear();
    const titles = { home: 'repo打码', profiles: '规则配置', profile: '配置详情', rule: '编辑规则', binding: '绑定配置', redaction: '划词打码', display: '显示与作用范围', floating: '悬浮控件', sync: '正文同步', backup: '导入与导出' };
    title.textContent = page.name === 'profile' ? profileFor(page.id)?.name || titles.profile : titles[page.name];
    titleIcon.hidden = page.name !== 'home';
    subtitle.hidden = page.name === 'home';
    subtitle.textContent = page.name === 'home' ? '' : 'repo打码 / ' + titles[page.name];
    back.hidden = !history.length; back.style.display = history.length ? '' : 'none';
    body.replaceChildren(); body.scrollTop = 0;
    const content = make('div', 'th-stack', '', body);
    const profile = page.id ? profileFor(page.id) : null;
    if (page.name === 'home') renderHome(content);
    else if (page.name === 'profiles') renderProfiles(content);
    else if (page.name === 'profile' && profile) renderProfile(content, profile, avatars ?? new Map());
    else if (page.name === 'rule' && profile?.rules[page.index]) renderRule(content, profile, profile.rules[page.index]);
    else if (page.name === 'binding' && profile) renderBinding(content, profile);
    else if (page.name === 'redaction') renderRedaction(content);
    else if (page.name === 'display') renderDisplay(content);
    else if (page.name === 'floating') renderFloating(content);
    else if (page.name === 'sync') renderSync(content);
    else if (page.name === 'backup') renderBackup(content);
    updateImageSaving();
    theme.sync();
  }

  function close() { if (saving || exporting) return; stopImageAdjustment?.(); root.hidden = true; theme.hide(); pendingImages.clear(); saveError = ''; updateImageSaving(); }
  async function commit() {
    if (pendingImages.size || saving || exporting || disposed) return false;
    if (!hasChanges()) return true;
    const incomplete = draft.custom_profiles.find(profile => profile.rules.some(rule => rule.enabled && !rule.source.trim()));
    if (incomplete) {
      const index = incomplete.rules.findIndex(rule => rule.enabled && !rule.source.trim());
      history = [{ name: 'home' }, { name: 'profiles' }, { name: 'profile', id: incomplete.id }]; page = { name: 'rule', id: incomplete.id, index }; render();
      make('div', 'th-error', '请先填写这条规则的匹配文字。', body);
      body.querySelector('[data-custom-field="source"]')?.focus(); return false;
    }
    const latest = getSettings(), selectedProfile = draftProfileSelected, profileContext = thGetProfileContextVersion();
    const profiles = ce(draft.custom_profiles.map(profile => {
      const currentProfile = profileReferences.has(profile) && latest.custom_profiles.find(item => item.id === profile.id);
      return { ...profile, ...(currentProfile ? { binding_type: currentProfile.binding_type, binding_name: currentProfile.binding_name } : {}), name: profile.name.trim() || '配置', rules: profile.rules.map(rule => {
      const reference = ruleReferences.get(rule), current = reference && storedRule(latest, reference);
      return ae(current ? { ...rule, enabled: current.enabled } : rule);
    }).filter(rule => rule.source.trim()) }; }), '');
    for (const pending of draft.custom_profiles.filter(profile => !profileReferences.has(profile) && profile.binding_type && profile.binding_name)) {
      for (const profile of profiles) if (profile.id !== pending.id && profile.binding_type === pending.binding_type && profile.binding_name === pending.binding_name) { profile.binding_type = null; profile.binding_name = ''; }
    }
    const live = Object.fromEntries([...liveSettingKeys].map(key => [key, latest[key]]));
    const value = M.parse({ ...draft, ...live, custom_profiles: profiles, ui_theme: 'tavern', user_enabled: false, char_enabled: false, custom_enabled: true, fab_layout: 'horizontal', fab_expanded: false });
    saving = true; saveError = ''; updateImageSaving();
    try {
      const persisted = await saveSettings(value, { immediate: true });
      if (disposed) return false;
      const current = persisted ?? getSettings();
      if (selectedProfile && profileContext === thGetProfileContextVersion()) { thSetManualProfile(current.active_custom_profile_id); profileSelection = null; }
      loadDraft(current); saved = true;
      const scrollTop = body.scrollTop;
      render(); body.scrollTop = scrollTop;
      onApply(); return true;
    } catch (error) { saveError = error.message || '保存失败，请重试。'; return false; }
    finally { saving = false; updateImageSaving(); }
  }
  const escape = event => { if (event.key === 'Escape' && !root.hidden && !thHasOpenSelect(doc)) { event.stopImmediatePropagation(); close(); } };
  doc.addEventListener('keydown', escape, true);
  root.addEventListener('click', event => { if (event.target === root) close(); });
  const markEdited = () => { if (!saving && !exporting) updateImageSaving(); };
  body.addEventListener('input', markEdited);
  body.addEventListener('change', markEdited);
  body.addEventListener('click', markEdited);
  const stopSelectionState = thSelectionRedactor?.onStateChange(() => {
    if (disposed || root.hidden || !draft || page.name !== 'redaction') return;
    const effect = getSettings().selection_redaction_style;
    if (draft.selection_redaction_style === effect) return;
    draft.selection_redaction_style = effect;
    for (const sync of liveControls) sync();
  });
  const avatarChanged = avatars => {
    if (disposed || root.hidden || !draft) return;
    if (page.name === 'rule') refreshAvatarPreview?.(avatars);
    else if (page.name === 'profile') renderPreservingFocus(avatars);
  };
  return {
    open() { if (disposed || saving || exporting) return; imageAdjustmentViews.clear(); thHideThemeSurface(root); theme.prepare(); saveError = ''; saved = false; loadDraft(getSettings()); history = []; page = { name: 'home' }; root.hidden = false; viewport.refresh(); render(); theme.reveal(); },
    destroy() { disposed = true; stopImageAdjustment?.(); stopSelectionState?.(); thAvatarChangeListeners.delete(avatarChanged); if (applyTimer !== null) doc.defaultView.clearTimeout(applyTimer); pendingImages.clear(); liveControls.clear(); theme.destroy(); viewport.destroy(); doc.removeEventListener('keydown', escape, true); root.remove(); },
  };
}

function thCreateFloatingUI(getSettings, saveSettings, onApply, openSettings) {
  const doc = thUiDocument(), win = doc.defaultView;
  thUiStyles(doc);
  const root = doc.createElement('div'); root.className = 'th-repo th-repo-dock'; root.setAttribute('data-th-redaction-ui', 'dock');
  thHideThemeSurface(root);
  root.setAttribute('role', 'toolbar'); root.setAttribute('aria-label', '名称替换悬浮控件');
  const grip = doc.createElement('button'); grip.type = 'button'; grip.className = 'th-dock-grip no-theme-sync';
  const rail = doc.createElement('span'); rail.className = 'th-dock-rail'; rail.setAttribute('aria-hidden', 'true');
  const dot = doc.createElement('span'); dot.className = 'th-dock-dot'; dot.setAttribute('aria-hidden', 'true');
  grip.append(rail, dot, thFa(doc, 'ellipsis-vertical'));
  root.append(grip);
  const actions = doc.createElement('div'); actions.className = 'th-dock-actions'; root.append(actions); doc.documentElement.append(root);
  const buttons = {};
  const add = (key, icon, label, action, iconOnly = true) => {
    const element = doc.createElement('button'); element.type = 'button'; element.className = 'th-dock-action';
    thButtonContent(element, icon, label, iconOnly); thActivate(element, action);
    actions.append(element); buttons[key] = element;
  };
  const update = patch => saveSettings(M.parse({ ...getSettings(), ...patch }));
  add('power', 'power-off', '开启名称替换', () => { saveSettings(P(getSettings())); onApply(); refresh(); });
  add('redact', 'highlighter', '划词打码', () => { thSelectionRedactor?.toggleMode(); refresh(); });
  add('toolbar', 'highlighter', '打开打码工具条', () => { thSelectionRedactor?.showToolbar?.(); refresh(); });
  add('sync', 'arrows-rotate', '开启正文同步', () => { saveSettings(I(getSettings())); onApply(); refresh(); });
  add('settings', 'sliders', '替换设置', () => { update({ fab_expanded: false }); refresh(); openSettings(); });
  const theme = thRegisterThemeSurface(root, { skipBg: true, sampleControls: () => !!getSettings().fab_expanded });
  let drag = null, moved = false, frame = null;
  const stops = [];
  const listen = (target, name, handler, options) => { target.addEventListener(name, handler, options); stops.push(() => target.removeEventListener(name, handler, options)); };
  function visibleChat() {
    const viewport = thViewportRect(win), chat = doc.getElementById('chat'), box = chat?.getBoundingClientRect();
    if (box && box.width > 80 && box.height > 80) {
      const left = Math.max(viewport.left, box.left), right = Math.min(viewport.right, box.right);
      const top = Math.max(viewport.top, box.top), bottom = Math.min(viewport.bottom, box.bottom);
      if (right - left > 34 && bottom - top > 54) return { left, right, top, bottom, height: bottom - top };
    }
    return viewport;
  }
  const clamp = (value, min, max) => Math.max(min, Math.min(Math.max(min, max), value));
  function place() {
    if (drag) return;
    const settings = getSettings(), bounds = visibleChat();
    const rect = root.getBoundingClientRect();
    const x = settings.fab_pos_x < .5 ? bounds.left : bounds.right - rect.width;
    const y = bounds.top + Math.max(.02, Math.min(.98, settings.fab_pos_y)) * bounds.height - rect.height / 2;
    root.style.left = clamp(x, bounds.left, bounds.right - rect.width) + 'px';
    root.style.top = clamp(y, bounds.top + 4, bounds.bottom - rect.height - 4) + 'px';
  }
  const schedulePlace = () => { if (frame === null) frame = win.requestAnimationFrame(() => { frame = null; place(); }); };
  function refresh() {
    const value = getSettings();
    const expanding = value.fab_expanded && actions.hidden;
    if (expanding) theme.prepare();
    actions.hidden = !value.fab_expanded;
    root.dataset.side = value.fab_pos_x < .5 ? 'left' : 'right'; root.dataset.layout = 'horizontal';
    root.dataset.enabled = String(value.enabled); root.dataset.sync = String(O(value));
    grip.setAttribute('aria-expanded', String(value.fab_expanded));
    const gripLabel = value.fab_expanded ? '收起悬浮控件，按住拖动' : '展开悬浮控件，按住拖动';
    grip.setAttribute('aria-label', gripLabel); grip.title = gripLabel;
    thButtonContent(buttons.power, 'power-off', value.enabled ? '关闭名称替换' : '开启名称替换', true); buttons.power.setAttribute('aria-pressed', String(value.enabled));
    const mode = thSelectionRedactor?.isModeActive() ?? false;
    root.dataset.mode = String(mode);
    thButtonContent(buttons.redact, mode ? 'check' : 'highlighter', mode ? '结束并清除' : '划词打码', true); buttons.redact.setAttribute('aria-pressed', String(mode));
    const toolbarHidden = mode && !(thSelectionRedactor?.isToolbarVisible?.() ?? true);
    buttons.toolbar.hidden = !toolbarHidden; buttons.toolbar.style.display = toolbarHidden ? '' : 'none';
    buttons.sync.hidden = !value.fab_show_content_sync_button; buttons.sync.style.display = value.fab_show_content_sync_button ? '' : 'none';
    thButtonContent(buttons.sync, 'arrows-rotate', O(value) ? '关闭正文同步' : '开启正文同步', true); buttons.sync.setAttribute('aria-pressed', String(O(value)));
    if (expanding) theme.sync();
    place();
  }
  listen(grip, 'pointerdown', event => {
    if (event.button !== 0) return; event.preventDefault(); event.stopPropagation();
    const rect = root.getBoundingClientRect(); drag = { id: event.pointerId, x: event.clientX, y: event.clientY, top: rect.top }; moved = false;
    grip.setPointerCapture?.(event.pointerId);
  });
  listen(grip, 'pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) moved = true;
    if (!moved) return;
    event.preventDefault(); const height = root.getBoundingClientRect().height, bounds = visibleChat();
    root.style.top = clamp(drag.top + event.clientY - drag.y, bounds.top + 4, bounds.bottom - height - 4) + 'px';
  });
  listen(grip, 'pointerup', event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (moved) {
      const bounds = visibleChat(), rect = root.getBoundingClientRect();
      const ratio = (rect.top + rect.height / 2 - bounds.top) / bounds.height;
      update({ fab_pos_y: Math.max(.02, Math.min(.98, ratio)) });
    }
    drag = null; refresh();
  });
  listen(grip, 'pointercancel', () => { drag = null; refresh(); });
  thActivate(grip, () => { if (moved) { moved = false; return; } update({ fab_expanded: !getSettings().fab_expanded }); refresh(); });
  listen(doc, 'pointerdown', event => { if (getSettings().fab_expanded && !event.composedPath().includes(root)) { update({ fab_expanded: false }); refresh(); } }, true);
  listen(win, 'resize', schedulePlace, { passive: true });
  listen(win, 'orientationchange', schedulePlace, { passive: true });
  if (win.visualViewport) { listen(win.visualViewport, 'resize', schedulePlace, { passive: true }); listen(win.visualViewport, 'scroll', schedulePlace, { passive: true }); }
  const observer = win.ResizeObserver ? new win.ResizeObserver(schedulePlace) : null;
  const hostObserver = win.MutationObserver ? new win.MutationObserver(schedulePlace) : null;
  hostObserver?.observe(doc.body, { attributes: true, attributeFilter: ['class', 'style'] });
  hostObserver?.observe(doc.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
  const watchChat = () => { observer?.disconnect(); const chat = doc.getElementById('chat'); if (chat) observer?.observe(chat); schedulePlace(); };
  watchChat();
  if (typeof eventOn === 'function' && typeof tavern_events !== 'undefined') {
    const binding = eventOn(tavern_events.CHAT_CHANGED, watchChat); stops.push(() => binding?.stop?.());
  }
  const unsubscribe = thSelectionRedactor?.onStateChange(refresh);
  refresh(); theme.reveal();
  return { refresh, destroy() { if (frame !== null) win.cancelAnimationFrame(frame); observer?.disconnect(); hostObserver?.disconnect(); theme.destroy(); unsubscribe?.(); for (const stop of stops) stop(); root.remove(); } };
}

function thSyncChatPreview(preview) {
  const doc = preview.ownerDocument, win = doc.defaultView, viewport = thViewportRect(win);
  const chatRect = doc.getElementById('chat')?.getBoundingClientRect(), clip = chatRect ? {
    left: Math.max(viewport.left, chatRect.left), right: Math.min(viewport.right, chatRect.right),
    top: Math.max(viewport.top, chatRect.top), bottom: Math.min(viewport.bottom, chatRect.bottom),
  } : viewport;
  let source = null, visibleArea = 0;
  for (const text of doc.querySelectorAll('#chat .mes .mes_text')) {
    const rect = text.getBoundingClientRect();
    const area = Math.max(0, Math.min(rect.right, clip.right) - Math.max(rect.left, clip.left)) * Math.max(0, Math.min(rect.bottom, clip.bottom) - Math.max(rect.top, clip.top));
    if (area <= visibleArea) continue;
    const style = win.getComputedStyle(text);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    visibleArea = area; source = text;
  }
  source ??= doc.body;
  const textStyle = win.getComputedStyle(source), layers = [];
  for (let element = source; element; element = element.parentElement) {
    const style = win.getComputedStyle(element), before = win.getComputedStyle(element, '::before');
    if (before.content !== 'none' && before.content !== 'normal' && parseFloat(before.width) >= element.clientWidth * .8 && parseFloat(before.height) >= element.clientHeight * .8) layers.push(before);
    layers.push(style);
  }
  const pageBackgrounds = ['bg1', 'bg2', 'bg_custom'].map(id => doc.getElementById(id)).filter(Boolean).map(element => ({ element, style: win.getComputedStyle(element) }))
    .filter(({ element, style }) => style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && element.getBoundingClientRect().width > 0)
    .sort((a, b) => (parseFloat(a.style.zIndex) || 0) - (parseFloat(b.style.zIndex) || 0));
  layers.push(...pageBackgrounds.reverse().map(({ style }) => style));
  const tint = thParseThemeColor(win.getComputedStyle(doc.body).getPropertyValue('--SmartThemeBlurTintColor') || win.getComputedStyle(doc.documentElement).getPropertyValue('--SmartThemeBlurTintColor'), doc);
  let background = tint ? tint.slice(0, 3) : [255, 255, 255];
  for (const layer of [...layers].reverse()) {
    const color = thParseThemeColor(layer.backgroundColor, doc);
    if (color && color[3] > 0) background = background.map((channel, index) => color[index] * color[3] + channel * (1 - color[3]));
  }
  const imageLayer = layers.find(layer => layer.backgroundImage && layer.backgroundImage !== 'none' && !/^url\(\s*(?:""|'')?\s*\)$/i.test(layer.backgroundImage));
  const overlayLayers = imageLayer ? layers.slice(0, layers.indexOf(imageLayer)) : [];
  let overlay = [0, 0, 0, 0];
  for (const layer of [...overlayLayers].reverse()) {
    const color = thParseThemeColor(layer.backgroundColor, doc); if (!color || !color[3]) continue;
    const alpha = color[3] + overlay[3] * (1 - color[3]);
    overlay = [...overlay.slice(0, 3).map((channel, index) => (color[index] * color[3] + channel * overlay[3] * (1 - color[3])) / alpha), alpha];
  }
  const overlayColor = thThemeRgba(overlay), overlayImage = overlay[3] > 0 ? 'linear-gradient(' + overlayColor + ',' + overlayColor + '),' : '';
  const layeredImage = !!imageLayer && overlay[3] > 0 && overlay[3] < 1;
  const filterOf = layer => layer.backdropFilter && layer.backdropFilter !== 'none' ? layer.backdropFilter : layer.webkitBackdropFilter || 'none';
  const backgroundFilter = layers.map(filterOf).find(value => value !== 'none') ?? 'none';
  const blurRadius = backgroundFilter.match(/blur\(([\d.]+)px\)/)?.[1] ?? '0';
  const styles = {
    'font-family': textStyle.fontFamily, 'font-size': textStyle.fontSize, 'font-weight': textStyle.fontWeight,
    'font-style': textStyle.fontStyle, 'line-height': textStyle.lineHeight, 'letter-spacing': textStyle.letterSpacing,
    'text-align': 'center', 'text-align-last': 'center', 'text-justify': 'none', direction: textStyle.direction,
    'writing-mode': textStyle.writingMode, 'text-orientation': textStyle.textOrientation, 'white-space': textStyle.whiteSpace,
    'overflow-wrap': textStyle.overflowWrap, hyphens: textStyle.hyphens,
    color: textStyle.color, 'text-shadow': textStyle.textShadow,
    'background-color': 'rgb(' + background.map(Math.round).join(', ') + ')',
    'background-image': imageLayer && overlay[3] < 1 ? overlayImage + imageLayer.backgroundImage : 'none',
    'background-size': (layeredImage ? 'auto,' : '') + (imageLayer?.backgroundSize ?? 'auto'), 'background-position': (layeredImage ? '0% 0%,' : '') + (imageLayer?.backgroundPosition ?? '0% 0%'),
    'background-repeat': (layeredImage ? 'repeat,' : '') + (imageLayer?.backgroundRepeat ?? 'repeat'), 'background-attachment': (layeredImage ? 'scroll,' : '') + (imageLayer?.backgroundAttachment ?? 'scroll'),
    '--th-chat-preview-background-filter': backgroundFilter, '--th-chat-preview-blur-radius': blurRadius + 'px',
  };
  const signature = JSON.stringify(styles);
  if (preview.__thChatPreviewPaint !== signature) { thSetStyles(preview, styles); preview.__thChatPreviewPaint = signature; }
}

function thSyncChatPreviews(surface) {
  for (const preview of surface.querySelectorAll('.th-chat-preview')) thSyncChatPreview(preview);
}

const thInlineMutationNodes = new WeakSet();
function thInlineMutation(nodes, apply) {
  const owned = Array.from(nodes); for (const node of owned) thInlineMutationNodes.add(node);
  try { return apply(); } finally {
    queueMicrotask(() => { for (const node of owned) thInlineMutationNodes.delete(node); });
  }
}

const TH_MASK_LINE_SIZE = '96px 14px';
const TH_MASK_LINE_TEXTURE = (() => {
  let seed = 173;
  const random = () => { seed = seed * 16807 % 2147483647; return seed / 2147483647; };
  const point = (x, y) => x.toFixed(2) + ' ' + y.toFixed(2);
  let paths = '';
  for (let row = 0; row < 4; row++) {
    const centre = 1.7 + row * 3.5, upper = [], lower = [];
    for (let x = 0; x <= 96; x += 3) {
      const shift = x === 0 || x === 96 ? 0 : (random() - .5) * .2;
      const edge = x === 0 || x === 96 ? 0 : (random() - .5) * .28;
      upper.push(point(x, centre - 1.12 + shift + edge));
      lower.push(point(x, centre + 1.12 + shift - edge));
    }
    paths += '<path d="M' + upper.join('L') + 'L' + lower.reverse().join('L') + 'Z" opacity="' + [.97, .94, .99, .96][row] + '"/>';
    for (let fibre = 0; fibre < 6; fibre++) {
      const x = 7 + fibre * 15 + random() * 5, side = fibre % 2 ? 1 : -1;
      const y = centre + side * 1.06, tip = y + side * (.25 + random() * .16);
      paths += '<path d="M' + point(x, y) + 'L' + point(x + .65, tip) + 'L' + point(x + 1.55, y) + 'Z" opacity=".38"/>';
    }
  }
  return paths;
})();

function thMaskLineImage(ink) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="14" viewBox="0 0 96 14"><g fill="' + ink + '">' + TH_MASK_LINE_TEXTURE + '</g></svg>';
  return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
}

function thInlineInk(element) {
  const win = element.ownerDocument.defaultView;
  for (let parent = element; parent; parent = parent.parentElement ?? parent.getRootNode()?.host) {
    if (parent.getAttribute?.('data-th-redaction-ui') === 'mask' && parent.__redactionInk) return parent.__redactionInk;
    const color = win.getComputedStyle(parent).color;
    if (color && color !== 'transparent' && !/rgba\([^)]*,\s*0\s*\)$/.test(color)) return color;
  }
  return 'rgb(60, 60, 60)';
}

function thStyleInlineMask(mask, effect, strength, ink) {
  const content = mask.firstElementChild;
  const signature = effect + ':' + strength + ':' + ink;
  if (mask.__redactionPaint === signature) return;
  mask.__redactionPaint = signature; mask.__redactionInk = ink;
  mask.setAttribute('data-redaction-effect', effect);
  thSetStyles(mask, {
    display: 'inline', position: 'relative', margin: '0', padding: '0', border: '0',
    'border-radius': '0', 'box-shadow': 'none', 'vertical-align': 'baseline',
    font: 'inherit', 'line-height': 'inherit', 'letter-spacing': 'inherit', 'white-space': 'inherit',
    color: ink, 'text-shadow': 'inherit', 'box-decoration-break': 'clone', '-webkit-box-decoration-break': 'clone',
    'user-select': 'none', '-webkit-user-select': 'none', '-webkit-touch-callout': 'none',
    cursor: 'pointer', 'pointer-events': 'auto', 'touch-action': 'inherit',
    background: effect === 'block' ? ink : effect === 'frosted' ? 'color-mix(in srgb, ' + ink + ' 18%, transparent)' : 'transparent',
    'background-image': effect === 'lines' ? thMaskLineImage(ink) : 'none',
    'background-size': effect === 'lines' ? TH_MASK_LINE_SIZE : 'auto', 'background-repeat': 'repeat',
    'backdrop-filter': effect === 'frosted' ? 'blur(' + strength + 'px)' : 'none',
    '-webkit-backdrop-filter': effect === 'frosted' ? 'blur(' + strength + 'px)' : 'none',
  });
  thSetStyles(content, {
    display: 'inline', font: 'inherit', color: 'inherit', 'white-space': 'inherit',
    visibility: effect === 'block' || effect === 'lines' ? 'hidden' : 'inherit',
    filter: effect === 'blur' || effect === 'frosted' ? 'blur(' + strength + 'px)' : 'none',
    '-webkit-filter': effect === 'blur' || effect === 'frosted' ? 'blur(' + strength + 'px)' : 'none',
    'clip-path': effect === 'frosted' ? 'inset(0)' : 'none',
    opacity: effect === 'frosted' ? '.72' : '1',
  });
}

function thUnwrapInlineMask(mask) {
  const flow = mask.closest?.('[data-th-redaction-flow]');
  const content = mask.firstElementChild;
  const children = Array.from(content?.childNodes ?? mask.childNodes);
  if (mask.parentNode) thInlineMutation([mask, ...children], () => mask.replaceWith(...children));
  if (flow?.parentNode && !flow.querySelector('[data-th-redaction-ui="mask"]')) {
    const nodes = Array.from(flow.childNodes);
    thInlineMutation([flow, ...nodes], () => flow.replaceWith(...nodes));
  }
}

function thPreserveAnonymousFlow(node) {
  const parent = node.parentElement;
  if (!parent || parent.hasAttribute('data-th-redaction-flow')) return;
  if (!/^(inline-)?(flex|grid)$/.test(parent.ownerDocument.defaultView.getComputedStyle(parent).display)) return;
  let first = node, last = node;
  while (first.previousSibling?.nodeType === 3) first = first.previousSibling;
  while (last.nextSibling?.nodeType === 3) last = last.nextSibling;
  const flow = parent.ownerDocument.createElement('span');
  flow.setAttribute('data-th-redaction-flow', getScriptId());
  thSetStyles(flow, { font: 'inherit', color: 'inherit', 'white-space': 'inherit', margin: '0', padding: '0', border: '0' });
  const textNodes = [];
  for (let current = first; current; current = current === last ? null : current.nextSibling) textNodes.push(current);
  thInlineMutation([flow, ...textNodes], () => { parent.insertBefore(flow, first); flow.append(...textNodes); });
}

function thInlineLinePieces(node, from, to) {
  const doc = node.ownerDocument, range = doc.createRange(), pieces = [];
  const Segmenter = doc.defaultView.Intl?.Segmenter;
  const boundaries = [from];
  if (Segmenter) {
    for (const item of new Segmenter(undefined, { granularity: 'grapheme' }).segment(node.data.slice(from, to))) {
      if (item.index) boundaries.push(from + item.index);
    }
  } else {
    let offset = from;
    for (const char of Array.from(node.data.slice(from, to))) { offset += char.length; if (offset < to) boundaries.push(offset); }
  }
  boundaries.push(to);
  let cursor = 0;
  while (cursor < boundaries.length - 1) {
    range.setStart(node, boundaries[cursor]);
    const onOneLine = end => {
      range.setEnd(node, boundaries[end]);
      const rects = Array.from(range.getClientRects()).filter(rect => rect.height > .5 && rect.width > .1);
      return !rects.length || rects.every(rect => Math.abs(rect.top - rects[0].top) < 4);
    };
    let low = cursor + 1, high = boundaries.length - 1, end = low;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (onOneLine(middle)) { end = middle; low = middle + 1; } else high = middle - 1;
    }
    pieces.push({ start: boundaries[cursor], end: boundaries[end] }); cursor = end;
  }
  return pieces;
}

function thWrapInlineRedaction(index, offsets, record, decorate) {
  const masks = [];
  for (const item of index.nodes) {
    if (item.end <= offsets.start || item.start >= offsets.end || !item.node.parentNode) continue;
    const node = item.node, doc = node.ownerDocument;
    const from = Math.max(0, offsets.start - item.start), to = Math.min(node.length, offsets.end - item.start);
    const pieces = thInlineLinePieces(node, from, to), ink = thInlineInk(node.parentElement);
    thPreserveAnonymousFlow(node);
    const fragment = doc.createDocumentFragment();
    if (from) fragment.append(doc.createTextNode(node.data.slice(0, from)));
    for (const piece of pieces) {
      const mask = doc.createElement('span'), content = doc.createElement('span');
      mask.setAttribute('data-th-redaction-ui', 'mask');
      mask.setAttribute('data-redaction-owner', getScriptId());
      mask.setAttribute('data-redaction-id', String(record.id)); mask.className = 'TH-selection-redaction';
      content.className = 'TH-selection-redaction-content'; content.textContent = node.data.slice(piece.start, piece.end);
      mask.append(content); thStyleInlineMask(mask, record.effect, record.strength, ink);
      decorate(mask); fragment.append(mask); masks.push(mask);
    }
    if (to < node.length) fragment.append(doc.createTextNode(node.data.slice(to)));
    thInlineMutation([node, ...Array.from(fragment.childNodes)], () => node.replaceWith(fragment));
  }
  return masks;
}

// Temporary geometric masks. Coordinates belong to the starting element, never chat data.
function thCreateDrawingRedactor({ document: topDoc, onChange, onCommit, onRemove, locateAnchor, resolveAnchor, contentSelector = '#chat,.mes_text,.mes_reasoning,.t-shadow-content' }) {
  const entries = new Map(), records = [];
  const excluded = 'script,style,input,textarea,select,label:has(input,select,textarea),[contenteditable=true],[contenteditable=""],[role=textbox],.code-copy,.th-repo,[data-th-redaction-ui],[data-th-redaction-exclude]';
  const controls = 'button,summary,a[href],[role=button],[role=tab]';
  const topWin = topDoc.defaultView;
  const dragThreshold = 5;
  let mode = 'text', enabled = false, browsing = false, moving = false, selected = null, outline = null, width = 24, effect = 'block', strength = 8, press = null, gesture = null, draft = null, lineImage = null, paintLayer = null, nextId = 0, destroyed = false;
  const active = () => enabled && !browsing && mode !== 'text' && !destroyed;
  const parent = node => node.parentElement ?? node.getRootNode()?.host ?? null;
  const set = (node, values) => { for (const [key, value] of Object.entries(values)) if (node.getAttribute(key) !== String(value)) node.setAttribute(key, String(value)); };
  const styleValues = new WeakMap();
  const styles = (node, values) => {
    let saved = styleValues.get(node);
    if (!saved) { saved = new Map(); styleValues.set(node, saved); }
    for (const [key, value] of Object.entries(values)) {
      const text = String(value), previous = saved.get(key);
      if (previous?.text === text && node.style.getPropertyValue(key) === previous.actual && node.style.getPropertyPriority(key) === previous.priority) continue;
      node.style.setProperty(key, text, 'important');
      // Browsers normalize colors and fractional dimensions when serializing CSS.
      saved.set(key, { text, actual: node.style.getPropertyValue(key), priority: node.style.getPropertyPriority(key) });
    }
  };
  const consume = event => { if (event.cancelable) event.preventDefault(); event.stopImmediatePropagation(); };
  const notify = () => { if (!destroyed) onChange?.(); };
  const signature = anchor => anchor.tagName + ':' + (anchor.getAttribute('src') ?? '') + ':' + anchor.textContent;
  function liveDocument(doc) {
    if (doc === topDoc) return true;
    try { const frame = doc.defaultView?.frameElement; return !!frame?.isConnected && frame.contentDocument === doc && liveDocument(frame.ownerDocument); }
    catch { return false; }
  }
  function recover(record) {
    if (record.anchor.isConnected && entries.has(record.doc) && liveDocument(record.doc)) return true;
    const anchor = record.locator && resolveAnchor?.(record.locator);
    if (!anchor || !entries.has(anchor.ownerDocument) || signature(anchor) !== record.signature) return false;
    entries.get(record.doc)?.records.delete(record);
    record.group?.remove(); record.group = null;
    record.anchor = anchor; record.doc = anchor.ownerDocument;
    entries.get(record.doc).records.add(record);
    return true;
  }
  function isExcluded(node) {
    let control = false, content = node.ownerDocument !== topDoc;
    for (let element = node; element?.nodeType === 1; element = element.getRootNode()?.host) {
      if (element.closest(excluded)) return true;
      control ||= !!element.closest(controls);
      content ||= !!element.closest(contentSelector);
    }
    // Rendered cards often use buttons/links for their pictures and text.
    // They keep normal taps; a real drag may still start a geometric mask.
    return control && !content;
  }
  function anchorAt(path) {
    let element = path.find(node => node?.nodeType === 1);
    if (!element || isExcluded(element) || element.tagName === 'IFRAME') return null;
    const win = element.ownerDocument.defaultView;
    while (element && ['inline', 'contents'].includes(win.getComputedStyle(element).display) && !element.matches('img,video,canvas,svg')) element = parent(element);
    return element && !isExcluded(element) ? element : null;
  }
  function geometry(anchor, frame) {
    if (frame?.geometry.has(anchor)) return frame.geometry.get(anchor);
    const rect = anchor.getBoundingClientRect();
    const sx = anchor.offsetWidth > 0 ? rect.width / anchor.offsetWidth : 1;
    const sy = anchor.offsetHeight > 0 ? rect.height / anchor.offsetHeight : 1;
    const value = { rect, sx: sx || 1, sy: sy || 1 };
    frame?.geometry.set(anchor, value);
    return value;
  }
  function local(anchor, x, y, frame) {
    const { rect, sx, sy } = geometry(anchor, frame);
    // The body/root scroll offset is already reflected in its bounding box.
    const root = anchor === anchor.ownerDocument.body || anchor === anchor.ownerDocument.documentElement;
    return { x: (x - rect.left) / sx + (root ? 0 : anchor.scrollLeft || 0), y: (y - rect.top) / sy + (root ? 0 : anchor.scrollTop || 0) };
  }
  function screen(record, frame) {
    const { rect, sx, sy } = geometry(record.anchor, frame);
    const root = record.anchor === record.doc.body || record.anchor === record.doc.documentElement;
    const left = rect.left - (root ? 0 : record.anchor.scrollLeft || 0) * sx;
    const top = rect.top - (root ? 0 : record.anchor.scrollTop || 0) * sy;
    return { x1: left + record.start.x * sx, y1: top + record.start.y * sy, x2: left + record.end.x * sx, y2: top + record.end.y * sy, width: record.width * Math.min(sx, sy) };
  }
  function intersect(a, b) {
    if (!a || !b) return null;
    const left = Math.max(a.left, b.left), top = Math.max(a.top, b.top), right = Math.min(a.right, b.right), bottom = Math.min(a.bottom, b.bottom);
    return right > left && bottom > top ? { left, top, right, bottom } : null;
  }
  function layout(doc) {
    return { doc, root: { clip: thViewportRect(doc.defaultView), edge: null, depth: 0 }, geometry: new Map(), clips: new Map(), visible: new Map() };
  }
  function clipping(node, frame) {
    if (!node || node === frame.doc.documentElement) return frame.root;
    if (frame.clips.has(node)) return frame.clips.get(node);
    const style = frame.doc.defaultView.getComputedStyle(node);
    const container = parent(node);
    const closedDetails = container?.tagName === 'DETAILS' && !container.open && node !== Array.from(container.children).find(child => child.tagName === 'SUMMARY');
    let region = null;
    if (!closedDetails && style.visibility !== 'hidden' && style.display !== 'none' && style.contentVisibility !== 'hidden' && Number(style.opacity) !== 0) {
      const inherited = clipping(container, frame);
      if (inherited) {
        region = { clip: inherited.clip, edge: inherited.edge, depth: inherited.depth + 1 };
        const x = node !== frame.doc.body && /auto|scroll|hidden|clip/.test(style.overflowX);
        const y = node !== frame.doc.body && /auto|scroll|hidden|clip/.test(style.overflowY);
        if (x || y) {
          const { rect, sx, sy } = geometry(node, frame);
          const left = rect.left + node.clientLeft * sx, top = rect.top + node.clientTop * sy;
          const bounds = { left: x ? left : -Infinity, right: x ? left + node.clientWidth * sx : Infinity,
            top: y ? top : -Infinity, bottom: y ? top + node.clientHeight * sy : Infinity };
          region.edge = { bounds, depth: region.depth, outer: inherited.edge, outside: inherited.clip };
          region.clip = intersect(inherited.clip, bounds);
        }
      }
    }
    frame.clips.set(node, region);
    return region;
  }
  function clipEscape(region, x, y) {
    // An endpoint outside a container explicitly spans that container. Keep
    // outer clipping (the chat scroller, for example), not the start card's.
    let escape = -1;
    for (let edge = region?.edge; edge; edge = edge.outer) {
      const { left, top, right, bottom } = edge.bounds;
      if (x < left || x > right || y < top || y > bottom) escape = region.depth - edge.depth;
    }
    return escape;
  }
  function shapeClip(record, frame, point) {
    const region = clipping(record.anchor, frame);
    if (!region?.clip) return null;
    const escape = typeof point === 'number' ? point : point ? clipEscape(region, point.x, point.y) : record.clipEscape;
    if (escape < 0) return region.clip;
    if (!intersect(region.clip, geometry(record.anchor, frame).rect)) return null;
    let clip = region.clip;
    for (let edge = region.edge; edge && region.depth - edge.depth <= escape; edge = edge.outer) clip = edge.outside;
    return clip;
  }
  function project(entry, frame) {
    // A mask in the host document paints over the entire iframe, even when
    // the rendered page opens its own dialog or popover above its contents.
    let left = 0, top = 0, sx = 1, sy = 1, clip = frame.root.clip;
    for (let doc = entry.doc; doc !== topDoc;) {
      const iframe = doc.defaultView?.frameElement;
      if (!iframe?.isConnected || iframe.contentDocument !== doc || !iframe.getClientRects().length) return null;
      doc = iframe.ownerDocument;
      trackRoots(entry, iframe);
      const outer = layout(doc), visible = clipping(iframe, outer)?.clip;
      if (!visible) return null;
      const { rect, sx: scaleX, sy: scaleY } = geometry(iframe, outer);
      if (rect.width <= 0 || rect.height <= 0) return null;
      const style = doc.defaultView.getComputedStyle(iframe);
      const x = rect.left + (iframe.clientLeft + (parseFloat(style.paddingLeft) || 0)) * scaleX;
      const y = rect.top + (iframe.clientTop + (parseFloat(style.paddingTop) || 0)) * scaleY;
      clip = intersect(visible, { left: x + clip.left * scaleX, top: y + clip.top * scaleY,
        right: x + clip.right * scaleX, bottom: y + clip.bottom * scaleY });
      if (!clip) return null;
      left = x + left * scaleX; top = y + top * scaleY; sx *= scaleX; sy *= scaleY;
    }
    return { left, top, sx, sy, clip: { left: (clip.left - left) / sx, top: (clip.top - top) / sy,
      right: (clip.right - left) / sx, bottom: (clip.bottom - top) / sy } };
  }
  function remove(record) {
    if (selected === record) select(null);
    const index = records.indexOf(record); if (index !== -1) records.splice(index, 1);
    entries.get(record.doc)?.records.delete(record);
    record.group?.remove();
    onRemove?.(record.id);
  }
  // Clip the shape itself so backdrop blur samples the page, without an
  // intervening clipped/transparent parent becoming a separate backdrop root.
  function polygon(box, mode, clip) {
    let points;
    if (mode === 'line') {
      const angle = Math.atan2(box.y2 - box.y1, box.x2 - box.x1), radius = box.width / 2;
      const dx = Math.cos(angle) * radius, dy = Math.sin(angle) * radius;
      points = [
        { x: box.x1 - dx - dy, y: box.y1 - dy + dx },
        { x: box.x2 + dx - dy, y: box.y2 + dy + dx },
        { x: box.x2 + dx + dy, y: box.y2 + dy - dx },
        { x: box.x1 - dx + dy, y: box.y1 - dy - dx },
      ];
    } else {
      points = [{ x: box.x1, y: box.y1 }, { x: box.x2, y: box.y1 }, { x: box.x2, y: box.y2 }, { x: box.x1, y: box.y2 }];
    }
    for (const [axis, edge, direction] of [['x', clip.left, 1], ['x', clip.right, -1], ['y', clip.top, 1], ['y', clip.bottom, -1]]) {
      const result = [];
      for (let i = 0; i < points.length; i++) {
        const a = points[i], b = points[(i + 1) % points.length];
        const insideA = (a[axis] - edge) * direction >= 0, insideB = (b[axis] - edge) * direction >= 0;
        if (insideA) result.push(a);
        if (insideA !== insideB) {
          const ratio = (edge - a[axis]) / (b[axis] - a[axis]);
          result.push({ x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio });
        }
      }
      points = result;
    }
    return points;
  }
  function paint(record, entry, preview = false) {
    const measured = entry.measurements.get(record);
    if (!measured) { if (record.group) styles(record.group, { display: 'none' }); if (selected === record && outline) styles(outline, { display: 'none' }); return; }
    const { clip, box, origin, placement } = measured;
    if (!record.group) {
      record.group = topDoc.createElement('th-redaction-shape');
      styles(record.group, { all: 'initial', position: 'absolute', margin: '0', padding: '0', border: '0', 'pointer-events': 'none', 'box-sizing': 'border-box', 'border-radius': '0', 'box-shadow': 'none', transform: 'none', filter: 'none', transition: 'none', animation: 'none', isolation: 'auto', contain: 'none', 'mix-blend-mode': 'normal', visibility: 'visible' });
      paintLayer.append(record.group);
    }
    const dx = Math.abs(box.x2 - box.x1), dy = Math.abs(box.y2 - box.y1);
    const radius = record.mode === 'line' ? box.width / 2 * ((dx + dy) / (Math.hypot(dx, dy) || 1) || 1) : 0;
    const left = Math.min(box.x1, box.x2) - radius, top = Math.min(box.y1, box.y2) - radius;
    const w = Math.max(.01, dx + radius * 2), h = Math.max(.01, dy + radius * 2);
    const localClip = { left: Math.max(0, clip.left - left), right: Math.min(w, clip.right - left), top: Math.max(0, clip.top - top), bottom: Math.min(h, clip.bottom - top) };
    const localBox = { x1: box.x1 - left, y1: box.y1 - top, x2: box.x2 - left, y2: box.y2 - top, width: box.width };
    // Scrolling usually changes only placement. Reuse the local shape until
    // its geometry or visible intersection changes (ignore subpixel noise).
    const pathKey = [...Object.values(localBox), ...Object.values(localClip)].map(value => Math.round(value * 1000)).join(':');
    if (record.pathKey !== pathKey) {
      const points = polygon(localBox, record.mode, localClip);
      record.path = points.length ? 'polygon(' + points.map(p => (p.x / w * 100) + '% ' + (p.y / h * 100) + '%').join(',') + ')' : 'inset(100%)';
      record.pathVisible = points.length > 0; record.pathKey = pathKey;
    }
    const blur = record.effect === 'blur' || record.effect === 'frosted' ? 'blur(' + record.strength + 'px)' : 'none';
    set(record.group, { 'data-th-drawing-id': preview ? 'preview' : record.id, 'data-drawing-mode': record.mode, 'data-redaction-effect': record.effect });
    styles(record.group, {
      display: record.pathVisible ? 'block' : 'none',
      left: (placement.left + left * placement.sx - origin.left) / origin.width * 100 + '%',
      top: (placement.top + top * placement.sy - origin.top) / origin.height * 100 + '%',
      width: w * placement.sx / origin.width * 100 + '%', height: h * placement.sy / origin.height * 100 + '%',
      'clip-path': record.path, '-webkit-clip-path': record.path,
      'background-color': record.effect === 'block' ? '#111111' : record.effect === 'frosted' ? 'rgba(17,17,17,.18)' : 'transparent',
      'background-image': record.effect === 'lines' ? (lineImage ??= thMaskLineImage('#111111')) : 'none',
      'background-size': record.effect === 'lines' ? TH_MASK_LINE_SIZE : 'auto', 'background-repeat': 'repeat',
      'backdrop-filter': blur, '-webkit-backdrop-filter': blur,
      // Opacity below 1 creates a backdrop root in some engines; keep blur previews opaque.
      opacity: preview && blur === 'none' ? '.65' : '1',
    });
    if (moving && selected === record) {
      if (!outline) {
        outline = topDoc.createElement('th-redaction-outline');
        outline.setAttribute('data-th-drawing-selection', '');
        styles(outline, { all: 'initial', position: 'absolute', 'z-index': '1', 'pointer-events': 'none', 'box-sizing': 'border-box', border: '1px dashed #5d9ae6', background: 'transparent', margin: '0', padding: '0' });
        paintLayer.append(outline);
        for (const edge of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
          const handle = topDoc.createElement('span');
          handle.setAttribute('data-th-drawing-resize', edge);
          styles(handle, { all: 'initial', position: 'absolute', 'pointer-events': 'none', 'box-sizing': 'border-box', width: '8px', height: '8px', border: '1px solid #5d9ae6', background: '#fff', 'border-radius': '2px',
            left: edge.includes('w') ? '0' : edge.includes('e') ? 'calc(100% - 8px)' : 'calc(50% - 4px)',
            top: edge.includes('n') ? '0' : edge.includes('s') ? 'calc(100% - 8px)' : 'calc(50% - 4px)' });
          outline.append(handle);
        }
      }
      for (const handle of outline.children) styles(handle, { display: record.mode === 'rect' ? 'block' : 'none' });
      styles(outline, { display: record.pathVisible ? 'block' : 'none', left: record.group.style.left, top: record.group.style.top, width: record.group.style.width, height: record.group.style.height,
        'clip-path': 'inset(' + Math.max(0, localClip.top) / h * 100 + '% ' + Math.max(0, w - localClip.right) / w * 100 + '% ' + Math.max(0, h - localClip.bottom) / h * 100 + '% ' + Math.max(0, localClip.left) / w * 100 + '%)' });
    }
  }
  function select(record) {
    if (selected === record) return;
    if (outline) styles(outline, { display: 'none' });
    selected = record;
    if (record) schedule(entries.get(record.doc), false, record);
  }
  function translate(current, frame) {
    const point = local(current.anchor, current.x, current.y, frame);
    const dx = point.x - current.origin.x, dy = point.y - current.origin.y;
    if (current.edges) {
      const { originalStart: start, originalEnd: end, edges } = current;
      let left = Math.min(start.x, end.x), right = Math.max(start.x, end.x);
      let top = Math.min(start.y, end.y), bottom = Math.max(start.y, end.y);
      const { sx, sy } = geometry(current.anchor, frame);
      const minWidth = Math.min(right - left, 8 / sx), minHeight = Math.min(bottom - top, 8 / sy);
      if (edges.includes('w')) left = Math.min(right - minWidth, left + dx);
      if (edges.includes('e')) right = Math.max(left + minWidth, right + dx);
      if (edges.includes('n')) top = Math.min(bottom - minHeight, top + dy);
      if (edges.includes('s')) bottom = Math.max(top + minHeight, bottom + dy);
      current.record.start = { x: left, y: top };
      current.record.end = { x: right, y: bottom };
      return;
    }
    current.record.start = { x: current.originalStart.x + dx, y: current.originalStart.y + dy };
    current.record.end = { x: current.originalEnd.x + dx, y: current.originalEnd.y + dy };
  }
  function resizeEdges(box, x, y, tolerance) {
    const left = Math.min(box.x1, box.x2), right = Math.max(box.x1, box.x2);
    const top = Math.min(box.y1, box.y2), bottom = Math.max(box.y1, box.y2);
    if (x < left - tolerance || x > right + tolerance || y < top - tolerance || y > bottom + tolerance) return '';
    // Limit the inner edge band so small masks retain a movable center.
    const tx = Math.min(tolerance, (right - left) / 3), ty = Math.min(tolerance, (bottom - top) / 3);
    const horizontal = x <= left + tx ? 'w' : x >= right - tx ? 'e' : '';
    const vertical = y <= top + ty ? 'n' : y >= bottom - ty ? 's' : '';
    return vertical + horizontal;
  }
  function boxEscape(record, box, frame) {
    const region = clipping(record.anchor, frame);
    return Math.max(clipEscape(region, box.x1, box.y1), clipEscape(region, box.x2, box.y2));
  }
  function hit(entry, x, y, tolerance = 7) {
    const frame = layout(entry.doc), placement = project(entry, frame);
    if (!placement) return null;
    const candidates = draft?.doc === entry.doc ? [...entry.records, draft] : [...entry.records];
    for (let i = candidates.length - 1; i >= 0; i--) {
      const record = candidates[i];
      if (!record.anchor.isConnected) continue;
      const box = screen(record, frame);
      let inside, edges = '';
      if (record.mode === 'rect') {
        edges = resizeEdges(box, x, y, tolerance);
        inside = x >= Math.min(box.x1, box.x2) && x <= Math.max(box.x1, box.x2) && y >= Math.min(box.y1, box.y2) && y <= Math.max(box.y1, box.y2);
      } else {
        const dx = box.x2 - box.x1, dy = box.y2 - box.y1, length = Math.hypot(dx, dy) || 1;
        const along = ((x - box.x1) * dx + (y - box.y1) * dy) / length;
        const across = Math.abs((x - box.x1) * dy - (y - box.y1) * dx) / length;
        inside = along >= -box.width / 2 && along <= length + box.width / 2 && across <= box.width / 2;
      }
      if (!inside && !edges) continue;
      if (!frame.visible.has(record.anchor)) frame.visible.set(record.anchor, !!record.anchor.getClientRects().length);
      if (!frame.visible.get(record.anchor)) continue;
      const clip = intersect(placement.clip, shapeClip(record, frame));
      if (clip && x >= clip.left && x <= clip.right && y >= clip.top && y <= clip.bottom) return { record, edges };
    }
    return null;
  }
  function render(entry) {
    entry.frame = null;
    if (destroyed) return;
    const dragging = gesture?.doc === entry.doc ? gesture : null;
    const preview = dragging?.record ?? (draft?.doc === entry.doc ? draft : null);
    if (!entry.doc.defaultView) {
      if (selected?.doc === entry.doc && outline) styles(outline, { display: 'none' });
      for (const record of entry.records) if (record.group) styles(record.group, { display: 'none' });
      if (preview?.group) styles(preview.group, { display: 'none' });
      if (preview?.visible) { preview.visible = false; notify(); }
      return;
    }
    styles(paintLayer, { width: topWin.innerWidth + 'px', height: topWin.innerHeight + 'px' });
    const bounds = paintLayer.getBoundingClientRect(), frame = layout(entry.doc), placement = project(entry, frame);
    // Local selection and movement invalidate only their own mask. Page changes
    // still request a full refresh, including other masks during an active drag.
    const completed = [...(entry.needsFull ? entry.records : entry.dirtyRecords)].filter(record => record !== preview && entry.records.has(record));
    entry.needsFull = false;
    entry.dirtyRecords.clear();
    if (dragging) {
      if (dragging.action === 'move') translate(dragging, frame);
      else preview.end = local(preview.anchor, dragging.x, dragging.y, frame);
    }
    entry.measurements = new Map();
    let changed = false;
    // Read all layout before updating masks, sharing measurements across masks.
    for (const record of preview ? [...completed, preview] : completed) {
      if (!record.anchor.isConnected && !recover(record)) {
        if (record.group) styles(record.group, { display: 'none' });
        if (selected === record && outline) styles(outline, { display: 'none' });
        if (record === preview && record.visible) { record.visible = false; changed = true; }
      }
      else {
        if (!frame.visible.has(record.anchor)) {
          trackRoots(entry, record.anchor);
          frame.visible.set(record.anchor, !!record.anchor.getClientRects().length);
        }
        const box = placement && frame.visible.get(record.anchor) ? screen(record, frame) : null;
        const endpoint = box && record === preview && dragging ? dragging.action === 'move' ? boxEscape(record, box, frame) : dragging : null;
        const clip = box ? intersect(placement.clip, shapeClip(record, frame, endpoint)) : null;
        if (clip && bounds.width && bounds.height) entry.measurements.set(record, { clip, box, origin: bounds, placement });
        if (record === preview && record.visible !== !!clip) { record.visible = !!clip; changed = true; }
      }
    }
    for (const record of completed) if (record.anchor.isConnected && record.doc === entry.doc) paint(record, entry);
    if (preview) paint(preview, entry, !preview.id);
    entry.measurements = null;
    for (const [root, stop] of entry.roots) if (!root.host.isConnected) { stop(); entry.roots.delete(root); }
    if (changed) notify();
  }
  function schedule(entry, full = true, record = null) {
    if (full) entry.needsFull = true;
    if (record) entry.dirtyRecords.add(record);
    if (destroyed || entry.frame !== null || (!entry.records.size && gesture?.doc !== entry.doc && draft?.doc !== entry.doc)) return;
    entry.frame = topWin.requestAnimationFrame(() => render(entry));
  }
  function trackRoots(entry, anchor) {
    for (let root = anchor.getRootNode(); root?.host; root = root.host.getRootNode()) {
      if (entry.roots.has(root)) continue;
      const redraw = () => schedule(entry);
      root.addEventListener('scroll', redraw, { capture: true, passive: true });
      entry.roots.set(root, () => root.removeEventListener('scroll', redraw, true));
    }
  }
  function cancelPending() {
    press = null;
    if (!gesture && !draft) return false;
    const current = gesture; gesture = null;
    if (current) {
      releaseInput(current);
      if (current.action === 'move') {
        current.record.start = current.originalStart; current.record.end = current.originalEnd;
        schedule(current.entry, false, current.record);
      } else current.record.group?.remove();
    }
    if (selected === draft) select(null);
    draft?.group?.remove(); draft = null;
    return true;
  }
  function releaseInput(current) {
    current.entry.suppressedClick = { until: Date.now() + 700, x: current.x, y: current.y, pointerId: current.kind === 'pointer' ? current.id : null };
    try { current.captor?.releasePointerCapture(current.id); } catch {}
    styles(current.entry.shield, { display: 'none' });
  }
  function begin(entry, event, point, kind, id) {
    if (!active()) return;
    let path = event.composedPath?.() ?? [event.target];
    if (gesture) {
      // A new press from the same input means the previous release was lost.
      // Other pointers must not take over an ongoing gesture.
      if (gesture.kind !== kind || (kind === 'pointer' && gesture.id !== id)) return;
      const previous = gesture;
      cancelInput(previous);
      previous.entry.suppressedClick = null;
      // After a missed release the old shield may receive this new press.
      // It is now hidden, so resolve the actual page element underneath it.
      if (path.includes(previous.entry.shield)) {
        const target = entry.doc.elementFromPoint(point.clientX, point.clientY);
        path = target ? [target] : [];
      }
    }
    press = null;
    if (moving) {
      if (path.some(node => node?.hasAttribute?.('data-th-redaction-ui'))) return;
      const found = hit(entry, point.clientX, point.clientY, kind === 'touch' ? 14 : 7);
      const record = found?.record;
      select(record); notify();
      if (!record) return;
      consume(event);
      press = { doc: entry.doc, entry, anchor: record.anchor, target: path[0], kind, id, action: 'move', edges: found.edges, record,
        startX: point.clientX, startY: point.clientY, originalStart: { ...record.start }, originalEnd: { ...record.end }, origin: local(record.anchor, point.clientX, point.clientY) };
      return;
    }
    const anchor = anchorAt(path); if (!anchor) return;
    // Until the pointer moves, the page owns the press and any resulting click.
    press = { doc: entry.doc, entry, anchor, target: path[0], kind, id, startX: point.clientX, startY: point.clientY };
  }
  function startDrag(current) {
    const { entry, anchor, target, kind, id, startX, startY } = current;
    if (current.action !== 'move') cancelPending();
    else press = null;
    trackRoots(entry, anchor);
    if (current.action !== 'move') {
      const scale = geometry(anchor);
      const start = local(anchor, startX, startY, { geometry: new Map([[anchor, scale]]) });
      current.record = { doc: entry.doc, anchor, start, end: start, mode, effect, strength, clipEscape: -1, width: width / Math.min(scale.sx, scale.sy) };
    }
    gesture = current;
    const cursor = current.edges ? ({ n: 'ns', s: 'ns', e: 'ew', w: 'ew', ne: 'nesw', sw: 'nesw', nw: 'nwse', se: 'nwse' }[current.edges] + '-resize') : current.action === 'move' ? 'move' : 'crosshair';
    styles(entry.shield, { display: 'block', cursor });
    if (kind === 'pointer' && entry.doc.defaultView.PointerEvent) {
      // Capture on the down target, including inside a modal. The shield may
      // be inert or below a page dialog but controls must not steal the drag.
      const captor = target?.isConnected && target.setPointerCapture ? target : anchor;
      try { captor.setPointerCapture(id); gesture.captor = captor; } catch {}
    }
    entry.doc.getSelection()?.removeAllRanges();
  }
  function move(event, point, current) {
    const starting = current === press;
    if (starting) {
      if (Math.hypot(point.clientX - current.startX, point.clientY - current.startY) < dragThreshold) return;
      if (!current.anchor.isConnected) { press = null; return; }
      startDrag(current);
    }
    consume(event);
    current.x = point.clientX; current.y = point.clientY;
    schedule(current.entry, false);
    if (starting) notify();
  }
  function finish(event, point, current) {
    if (current === press) {
      // The release may carry a new endpoint even without a move event.
      move(event, point, current);
      if (gesture !== current) {
        if (press === current) {
          press = null;
          if (current.action === 'move') {
            consume(event); current.x = point.clientX; current.y = point.clientY; releaseInput(current);
          }
        }
        return;
      }
    } else move(event, point, current);
    gesture = null;
    releaseInput(current);
    const record = current.record;
    if (current.action === 'move') {
      translate(current);
      const box = screen(record);
      record.clipEscape = boxEscape(record, box, layout(record.doc));
      schedule(current.entry, false, record); notify(); return;
    }
    record.end = local(record.anchor, current.x, current.y);
    const dx = Math.abs(current.x - current.startX), dy = Math.abs(current.y - current.startY);
    // Apply the same distance threshold as activation. Narrow rectangles
    // must not disappear on release just because one side is below 5px.
    const valid = Math.hypot(dx, dy) >= dragThreshold && (record.mode === 'line' || (dx >= 1 && dy >= 1));
    if (valid && record.anchor.isConnected) {
      record.clipEscape = clipEscape(clipping(record.anchor, layout(record.doc)), current.x, current.y);
      draft = record; draft.visible = true; schedule(current.entry, false);
    } else { record.group?.remove(); }
    notify();
  }
  function inputIn(entry, kind, id) {
    const current = gesture ?? press;
    return current?.entry === entry && (!kind || current.kind === kind) && (id === undefined || current.id === id) ? current : null;
  }
  function cancelInput(current) {
    if (!current) return;
    if (current === press) { press = null; return; }
    if (current.action === 'move') {
      gesture = null; releaseInput(current);
      current.record.start = current.originalStart; current.record.end = current.originalEnd;
      schedule(current.entry, false, current.record); notify(); return;
    }
    cancelPending(); notify();
  }
  function commitPending() {
    if (!draft || gesture || !draft.visible || !draft.anchor.isConnected) return false;
    const record = draft; draft = null;
    record.locator = locateAnchor?.(record.anchor); record.signature = signature(record.anchor);
    record.id = 'drawing-' + (++nextId); records.push(record); entries.get(record.doc).records.add(record);
    setMoving(false);
    onCommit?.(record.id); schedule(entries.get(record.doc)); notify();
    return true;
  }
  function sync(entry) {
    const drawing = active();
    if (drawing === entry.active) return;
    entry.active = drawing;
    for (const stop of entry.gestureStops) stop(); entry.gestureStops = [];
    if (inputIn(entry) || (!drawing && draft?.doc === entry.doc)) cancelPending();
    if (!drawing) return;
    const listen = (type, handler, options = { capture: true, passive: false }) => {
      const win = entry.doc.defaultView; win.addEventListener(type, handler, options);
      entry.gestureStops.push(() => win.removeEventListener(type, handler, options));
    };
    const win = entry.doc.defaultView, pointer = !!win.PointerEvent;
    listen(pointer ? 'pointerdown' : 'mousedown', event => { if (event.pointerType !== 'touch' && event.button === 0) begin(entry, event, event, 'pointer', event.pointerId ?? 0); });
    listen(pointer ? 'pointermove' : 'mousemove', event => {
      const current = inputIn(entry, 'pointer', event.pointerId ?? 0);
      if (!current) return;
      if (!(event.buttons & 1)) { cancelInput(current); return; }
      move(event, event, current);
    });
    listen(pointer ? 'pointerup' : 'mouseup', event => {
      const current = inputIn(entry, 'pointer', event.pointerId ?? 0);
      if (current) finish(event, event, current);
    });
    if (pointer) {
      const cancel = event => cancelInput(inputIn(entry, 'pointer', event.pointerId));
      listen('pointercancel', cancel);
      listen('lostpointercapture', cancel);
    }
    listen('touchstart', event => {
      if (event.touches.length !== 1) {
        const current = inputIn(entry, 'touch');
        if (current && current === gesture) consume(event);
        cancelInput(current); return;
      }
      const point = event.changedTouches[0]; if (point) begin(entry, event, point, 'touch', point.identifier);
    });
    listen('touchmove', event => {
      const current = inputIn(entry, 'touch'); if (!current) return;
      const point = Array.from(event.touches).find(point => point.identifier === current.id); if (point) move(event, point, current);
    });
    listen('touchend', event => {
      const current = inputIn(entry, 'touch'); if (!current) return;
      const point = Array.from(event.changedTouches).find(point => point.identifier === current.id); if (point) finish(event, point, current);
    });
    listen('touchcancel', () => cancelInput(inputIn(entry, 'touch')));
    listen('blur', () => cancelInput(inputIn(entry)), false);
    listen('dragstart', event => { if (inputIn(entry)) consume(event); });
    listen('contextmenu', event => { if (gesture?.entry === entry) consume(event); else cancelInput(inputIn(entry)); });
  }
  function redrawTree(entry) {
    schedule(entry);
    for (const child of entry.children) redrawTree(child);
  }
  function attach(doc) {
    if (destroyed || entries.has(doc) || !doc.documentElement) return;
    if (!paintLayer) {
      paintLayer = topDoc.createElement('th-redaction-drawing'); paintLayer.setAttribute('data-th-redaction-ui', 'drawing-layer'); paintLayer.setAttribute('aria-hidden', 'true');
      thSetStyles(paintLayer, { all: 'initial', position: 'fixed', inset: 'auto', left: '0', top: '0', display: 'block', width: topWin.innerWidth + 'px', height: topWin.innerHeight + 'px', 'pointer-events': 'none', 'z-index': '2147483579', margin: '0', padding: '0', border: '0', overflow: 'visible', transform: 'none', filter: 'none', opacity: '1', background: 'transparent', transition: 'none', animation: 'none', 'box-sizing': 'border-box', visibility: 'visible' });
      topDoc.documentElement.append(paintLayer);
    }
    const shield = doc.createElement('th-redaction-input'); shield.setAttribute('data-th-redaction-ui', 'drawing-input');
    thSetStyles(shield, { all: 'initial', position: doc === topDoc ? 'absolute' : 'fixed', inset: '0', display: 'none', 'pointer-events': 'auto', 'touch-action': 'none', 'user-select': 'none', '-webkit-user-select': 'none', background: 'transparent', cursor: 'crosshair', 'z-index': '2147483647' });
    (doc === topDoc ? paintLayer : doc.documentElement).append(shield);
    const parentEntry = doc === topDoc ? null : entries.get(doc.defaultView.frameElement?.ownerDocument);
    const entry = { doc, shield, parentEntry, children: new Set(), frame: null, records: new Set(records.filter(record => record.doc === doc)), needsFull: false, dirtyRecords: new Set(), measurements: null, stops: [], gestureStops: [], roots: new Map(), active: false, suppressedClick: null };
    entries.set(doc, entry);
    parentEntry?.children.add(entry);
    for (const record of records) if (!entries.has(record.doc) || !record.anchor.isConnected || !liveDocument(record.doc)) recover(record);
    const listen = (target, name, handler, options = { capture: true, passive: true }) => {
      target.addEventListener(name, handler, options); entry.stops.push(() => target.removeEventListener(name, handler, options));
    };
    const redraw = () => redrawTree(entry);
    listen(doc, 'scroll', redraw); listen(doc.defaultView, 'resize', redraw);
    // Radio tabs, details and CSS fades may change visibility without a DOM
    // mutation. A finite event-driven refresh restores their saved masks.
    for (const name of ['input', 'change', 'toggle', 'animationend', 'animationcancel', 'transitionend', 'transitioncancel']) listen(doc, name, redraw);
    if (doc.defaultView.visualViewport) { listen(doc.defaultView.visualViewport, 'resize', redraw); listen(doc.defaultView.visualViewport, 'scroll', redraw); }
    const clearSuppression = () => { entry.suppressedClick = null; };
    listen(doc.defaultView, doc.defaultView.PointerEvent ? 'pointerdown' : 'mousedown', clearSuppression);
    listen(doc.defaultView, 'touchstart', clearSuppression);
    listen(doc.defaultView, 'click', event => {
      const last = entry.suppressedClick;
      const isDrawing = event.composedPath?.().includes(shield);
      const ownUI = event.composedPath?.().some(node => node?.hasAttribute?.('data-th-redaction-ui'));
      if (isDrawing || (last && event.detail > 0 && Date.now() <= last.until && !ownUI &&
        ((last.pointerId !== null && event.pointerId === last.pointerId) || Math.hypot(event.clientX - last.x, event.clientY - last.y) < 6))) {
        entry.suppressedClick = null; consume(event);
      }
    }, { capture: true, passive: false });
    sync(entry); schedule(entry);
  }
  function detach(doc, preserve = false) {
    const entry = entries.get(doc); if (!entry) return;
    if (selected?.doc === doc) select(null);
    if (inputIn(entry) || draft?.doc === doc) cancelPending();
    for (const stop of [...entry.stops, ...entry.gestureStops]) stop();
    for (const stop of entry.roots.values()) stop();
    if (entry.frame !== null) topWin.cancelAnimationFrame(entry.frame);
    for (const record of [...entry.records]) {
      if (preserve) { record.group?.remove(); record.group = null; }
      else remove(record);
    }
    entry.shield.remove(); entry.parentEntry?.children.delete(entry); entries.delete(doc);
  }
  function syncAll() { for (const entry of entries.values()) sync(entry); }
  function setMoving(value) {
    value = !!value && active();
    if (value === moving) return;
    if (gesture) cancelInput(gesture);
    press = null; moving = value; select(value ? draft : null);
  }
  function clear() { setMoving(false); cancelPending(); for (const record of [...records]) remove(record); notify(); }
  return {
    attach, detach,
    setMode(value) { if (value === mode) return; setMoving(false); cancelPending(); mode = value; syncAll(); },
    setEnabled(value) { if (value === enabled) return; if (!value) setMoving(false); enabled = value; syncAll(); },
    setBrowsing(value) { if (value === browsing) return; if (value) setMoving(false); browsing = value; syncAll(); },
    setMoving, isMoving: () => moving, selectedId: () => selected?.id ?? null,
    setWidth(value) { width = Math.max(4, Math.min(100, Number(value) || 24)); },
    setEffect(value, amount = 8) {
      if (!['frosted', 'block', 'blur', 'lines'].includes(value)) return;
      effect = value; strength = Math.max(1, Math.min(30, Number(amount) || 8));
      const pending = gesture?.action === 'move' ? draft : gesture?.record ?? draft;
      if (pending && (pending.effect !== effect || pending.strength !== strength)) {
        pending.effect = effect; pending.strength = strength; schedule(entries.get(pending.doc), false);
      }
    },
    updateEffect(id, value, amount = 8) {
      const record = records.find(record => record.id === id);
      if (!record || !['frosted', 'block', 'blur', 'lines'].includes(value)) return;
      record.effect = value; record.strength = Math.max(1, Math.min(30, Number(amount) || 8));
      const entry = entries.get(record.doc); if (entry) schedule(entry);
    },
    count: () => records.length, hasPending: () => !!(gesture || draft), canCommit: () => !!draft && draft.visible && draft.anchor.isConnected, cancelPending, commitPending,
    undo(id) { const record = id === undefined ? records[records.length - 1] : records.find(record => record.id === id); if (!record) return false; remove(record); notify(); return true; },
    clear,
    refresh() { for (const record of records) if (!entries.has(record.doc) || !record.anchor.isConnected || !liveDocument(record.doc)) recover(record); for (const entry of entries.values()) schedule(entry); },
    destroy() { if (destroyed) return; destroyed = true; cancelPending(); for (const doc of [...entries.keys()]) detach(doc); for (const record of [...records]) remove(record); paintLayer?.remove(); },
  };
}

const TH_REDACTION_EFFECTS = [
  { value: 'frosted', label: '矩形磨砂' },
  { value: 'block', label: '方块遮盖' },
  { value: 'blur', label: '文字模糊' },
  { value: 'lines', label: '墨线遮盖' },
];
const TH_REDACTION_SCOPES = [
  '.mes_text', '.mes_reasoning', '.t-shadow-content', '#t-char-name',
  '#t-output-content', '#t-read-content', '#theater-output-text-fallback',
  '#theater-reader-text-fallback', '#theater-dream-review-fallback',
  '#theater-dream-progress-candidate-fallback', '#theater-dream-generation-text',
];
const TH_REDACTION_EXCLUDED = 'script,style,textarea,input,select,button,.code-copy,[contenteditable="true"],[contenteditable=""],[role="textbox"],.th-repo,[data-th-redaction-exclude]';
let thSelectionRedactor = null;

function thSetStyles(element, styles) {
  for (const [key, value] of Object.entries(styles)) element.style.setProperty(key, String(value), 'important');
}

function thRuleRedactionStyle(rule) {
  return rule.redaction_style ?? (rule.blurred ? 'blur' : 'none');
}

function thRedactionOnlyMutation(mutation) {
  const isUI = node => (node?.nodeType === 1 ? node : node?.parentElement)?.closest('[data-th-redaction-ui]');
  const targetUI = isUI(mutation.target);
  if (targetUI) return targetUI.getAttribute('data-th-redaction-ui') !== 'mask' || mutation.type !== 'characterData';
  const changed = [...mutation.addedNodes, ...mutation.removedNodes];
  return mutation.type === 'childList' && changed.length > 0 && changed.every(node => isUI(node) || thInlineMutationNodes.has(node));
}

function thApplyRuleRedaction(element, rule, settings) {
  const effect = thRuleRedactionStyle(rule);
  if (effect === 'none') return;
  const strength = Math.max(1, Math.min(20, rule.redaction_strength ?? settings.rule_redaction_strength ?? 4));
  element.setAttribute('data-th-rule-redaction', effect);
  thSetStyles(element, { 'user-select': 'none', '-webkit-user-select': 'none' });
  if (effect === 'blur') {
    thSetStyles(element, { filter: `blur(${strength}px)`, '-webkit-filter': `blur(${strength}px)` });
    return;
  }
  const content = element.ownerDocument.createElement('span');
  content.className = 'TH-redaction-rule-content';
  content.append(...Array.from(element.childNodes));
  element.append(content);
  thSetStyles(element, {
    display: 'inline-block', position: 'relative', overflow: 'hidden',
    'border-radius': '0', 'vertical-align': 'text-bottom', 'max-width': '100%',
    background: effect === 'block' ? 'currentColor' : effect === 'lines' ? 'transparent' : 'color-mix(in srgb, currentColor 14%, transparent)',
    'background-image': effect === 'lines' ? thMaskLineImage(thInlineInk(element)) : 'none',
    'background-size': effect === 'lines' ? TH_MASK_LINE_SIZE : 'auto',
    'box-shadow': 'none',
  });
  thSetStyles(content, effect === 'block' || effect === 'lines'
    ? { visibility: 'hidden' }
    : { display: 'inline-block', filter: `blur(${strength}px)`, '-webkit-filter': `blur(${strength}px)`, opacity: '.72' });
}

function thMountRedactionSettings({ document: doc, parent, registerInput, registerButton, readController, startMode }) {
  const create = (tag, text, target = parent) => {
    const element = doc.createElement(tag);
    if (text) element.textContent = text;
    target.append(element);
    return element;
  };
  const checkLabel = create('label');
  thSetStyles(checkLabel, { display: 'flex', gap: '8px', 'align-items': 'center' });
  const enabled = create('input', '', checkLabel);
  enabled.type = 'checkbox';
  enabled.setAttribute('data-redaction-setting', 'enabled');
  create('span', '显示划词打码入口', checkLabel);
  const hint = create('div', '点击页面上的“划词打码”进入模式，按住文字拖选，再点“打码”。模式内使用独立选区，屏蔽文字的系统长按菜单；点“浏览”可滚动，点“退出”恢复正常操作。');
  hint.className = 'TH-user-name-meta';
  thSetStyles(hint, { 'font-size': '12px', 'line-height': '1.6' });
  const effectLabel = create('label');
  thSetStyles(effectLabel, { display: 'grid', gap: '6px' });
  create('span', '划词默认效果', effectLabel);
  const effect = create('select', '', effectLabel);
  effect.setAttribute('data-redaction-setting', 'effect');
  thSetStyles(effect, { width: '100%', padding: '8px', 'min-height': '40px', 'border-radius': '9px' });
  for (const item of TH_REDACTION_EFFECTS) {
    const option = create('option', item.label, effect);
    option.value = item.value;
  }
  registerInput(effect);
  const slider = (text, key) => {
    const label = create('label');
    thSetStyles(label, { display: 'grid', gap: '6px' });
    const heading = create('span', text, label);
    const output = create('span', '', heading);
    const input = create('input', '', label);
    input.type = 'range'; input.min = '1'; input.max = '20'; input.step = '1';
    input.setAttribute('data-redaction-setting', key);
    thSetStyles(input, { width: '100%', 'min-height': '32px', margin: '0' });
    const update = () => { output.textContent = ` · ${input.value}px`; };
    input.addEventListener('input', update);
    return { input, update };
  };
  const selectionStrength = slider('划词模糊强度', 'selection-strength');
  const ruleStrength = slider('规则模糊强度', 'rule-strength');
  const preview = create('div');
  thSetStyles(preview, { display: 'flex', gap: '8px', 'align-items': 'center', padding: '10px 0' });
  create('span', '效果预览', preview);
  const sampleContainer = create('span', '', preview);
  const updatePreview = () => {
    sampleContainer.replaceChildren();
    const sample = create('span', '这几句话暂时隐藏', sampleContainer);
    thApplyRuleRedaction(sample, { redaction_style: effect.value }, { rule_redaction_strength: Number(selectionStrength.input.value) });
  };
  effect.addEventListener('change', updatePreview);
  selectionStrength.input.addEventListener('input', updatePreview);
  const actions = create('div');
  thSetStyles(actions, { display: 'flex', gap: '8px', 'flex-wrap': 'wrap' });
  const enterButton = create('button', '进入划词打码', actions);
  enterButton.type = 'button';
  thSetStyles(enterButton, { padding: '8px 12px', 'min-height': '44px', 'border-radius': '9px', cursor: 'pointer' });
  registerButton(enterButton);
  enterButton.addEventListener('click', () => { enabled.checked = true; if (startMode) startMode(); else readController()?.enterMode(); });
  return {
    open(settings) {
      enabled.checked = settings.selection_redaction_enabled ?? true;
      effect.value = settings.selection_redaction_style ?? 'frosted';
      selectionStrength.input.value = String(settings.selection_redaction_strength ?? 8);
      ruleStrength.input.value = String(settings.rule_redaction_strength ?? 4);
      selectionStrength.update(); ruleStrength.update(); updatePreview();
    },
    read() {
      return {
        selection_redaction_enabled: enabled.checked,
        selection_redaction_style: effect.value,
        selection_redaction_strength: Number(selectionStrength.input.value),
        rule_redaction_strength: Number(ruleStrength.input.value),
      };
    },
  };
}

function createSelectionRedactor({ document: topDoc, getSettings, saveSettings, getMessageStamp }) {
  const topWin = topDoc.defaultView;
  thUiStyles(topDoc);
  const documents = new Map();
  const records = [];
  const history = [];
  const cleanup = [];
  let nextId = 0, pending = null, activeId = null, lastAppliedId = null, destroyed = false;
  let modeActive = false, browsing = false, toolbarHidden = false;
  let tool = getSettings().selection_redaction_tool ?? 'text', lineWidth = 24;
  const tools = [
    { value: 'text', label: '划词打码', icon: 'highlighter' },
    { value: 'line', label: '直线打码', icon: 'slash' },
    { value: 'rect', label: '矩形打码', icon: 'vector-square' },
  ];
  const touchMedia = topWin.matchMedia?.('(pointer: coarse)');
  let touchSeen = !!touchMedia?.matches;
  let updateFrame = null, previewFrame = null, scrollIdleTimer = null;
  let scrolling = false, updateAfterScroll = false;
  let documentDiscoveryDirty = true;
  function invalidateDocumentDiscovery() {
    documentDiscoveryDirty = true;
    for (const [doc, entry] of documents) entry.discoveryPending.add(doc);
  }
  let refreshLocatorCache = null;
  const stateListeners = new Set();
  let stateSignature = '';
  const listen = (target, name, handler, options, list = cleanup) => {
    target.addEventListener(name, handler, options);
    list.push(() => target.removeEventListener(name, handler, options));
  };
  const own = node => {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    return !!element?.closest('[data-th-redaction-ui]');
  };
  const excluded = element => {
    while (element) {
      if (element.closest(TH_REDACTION_EXCLUDED)) return true;
      element = element.getRootNode()?.host;
    }
    return false;
  };
  const createUI = (doc, tag, kind) => {
    const element = doc.createElement(tag);
    element.setAttribute('data-th-redaction-ui', kind);
    return element;
  };
  const hasTouchInput = () => touchSeen;
  const markTouch = () => {
    if (touchSeen) return;
    touchSeen = true;
    for (const [doc, entry] of documents) updateModeStyles(doc, entry);
    syncToolbar();
  };
  listen(topWin, 'touchstart', markTouch, { capture: true, passive: true });
  if (touchMedia?.addEventListener) listen(touchMedia, 'change', () => { if (touchMedia.matches) markTouch(); });
  const toolbar = createUI(topDoc, 'div', 'toolbar');
  toolbar.className = 'th-repo';
  thSetStyles(toolbar, { 'backdrop-filter': 'none', '-webkit-backdrop-filter': 'none' });
  thHideThemeSurface(toolbar);
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', '划词打码');
  const header = topDoc.createElement('div');
  header.className = 'th-redaction-header';
  const grip = topDoc.createElement('span'); grip.className = 'th-toolbar-grip'; grip.title = '拖动工具条'; grip.append(thFa(topDoc, 'grip-vertical')); header.append(grip);
  const actionsRow = topDoc.createElement('div');
  actionsRow.className = 'th-redaction-actions';
  const hint = topDoc.createElement('div');
  hint.className = 'th-muted th-redaction-hint';
  const modeLabel = topDoc.createElement('strong');
  modeLabel.className = 'th-redaction-label';
  const meter = topDoc.createElement('span'); meter.className = 'th-redaction-meter';
  const status = topDoc.createElement('div'); status.className = 'th-redaction-status';
  const symbol = topDoc.createElement('span'); symbol.className = 'th-redaction-symbol';
  const symbolIcon = thFa(topDoc, 'highlighter'); symbol.append(symbolIcon);
  const copy = topDoc.createElement('div'); copy.className = 'th-redaction-copy';
  const title = topDoc.createElement('div'); title.className = 'th-redaction-title'; title.append(modeLabel, meter);
  copy.append(title, hint); status.append(symbol, copy); header.append(status);
  toolbar.append(header, actionsRow);
  const effectSelect = topDoc.createElement('select');
  effectSelect.setAttribute('aria-label', '打码效果');
  for (const item of TH_REDACTION_EFFECTS) {
    const option = topDoc.createElement('option');
    option.value = item.value; option.textContent = item.label; effectSelect.append(option);
  }
  const effectField = topDoc.createElement('label'); effectField.className = 'th-effect-select';
  const effectIcon = thFa(topDoc, 'cloud'); effectIcon.classList.add('th-effect-icon');
  effectField.append(effectSelect, effectIcon); actionsRow.append(effectField);
  const makeButton = (label, action, parent = actionsRow, icon = 'circle', iconOnly = false) => {
    const button = topDoc.createElement('button');
    button.type = 'button';
    if (icon === null) { button.textContent = label; button.setAttribute('aria-label', label); button.title = label; }
    else thButtonContent(button, icon, label, iconOnly);
    listen(button, 'pointerdown', event => { event.preventDefault(); event.stopPropagation(); });
    thActivate(button, action);
    parent.append(button);
    return button;
  };
  const undoButton = makeButton('撤销', () => { if (pending || activeId !== null || drawing.hasPending()) clearPending(); else undo(); }, actionsRow, 'rotate-left', true);
  const moveButton = makeButton('移动遮盖', () => { drawing.setMoving(!drawing.isMoving()); syncToolbar(); }, actionsRow, 'arrows-up-down-left-right', true);
  moveButton.setAttribute('data-redaction-move', '');
  const clearButton = makeButton('清除全部', clear, actionsRow, 'trash', true);
  const applyButton = makeButton('打码', applyPending, actionsRow, 'eye-slash'); applyButton.classList.add('th-primary');
  const toolButton = makeButton('切换打码工具', () => setTool(tools[(tools.findIndex(item => item.value === tool) + 1) % tools.length].value), actionsRow, 'highlighter', true);
  toolButton.setAttribute('data-redaction-tool', '');
  actionsRow.prepend(toolButton);
  const touchModes = topDoc.createElement('div'); touchModes.className = 'th-touch-modes';
  touchModes.setAttribute('role', 'group'); touchModes.setAttribute('aria-label', '触摸操作'); header.append(touchModes);
  const selectButton = makeButton('选字', () => setBrowsing(false), touchModes, null);
  const scrollButton = makeButton('滚动', () => setBrowsing(true), touchModes, null);
  const collapseButton = makeButton('折叠工具条', () => { saveSettings?.({ ...getSettings(), selection_toolbar_collapsed: !getSettings().selection_toolbar_collapsed }); syncToolbar(); }, header, 'angle-down', true);
  makeButton('中止打码并清除', exitMode, header, 'power-off', true);
  makeButton('关闭工具条', closeToolbar, header, 'xmark', true).classList.add('th-close-button');
  topDoc.documentElement.append(toolbar);
  const toolbarTheme = thRegisterThemeSurface(toolbar, { sampleControls: () => modeActive && !toolbarHidden });
  const owned = thCreateOwnedSelection({
    enabled: kind => tool === 'text' && modeActive && !toolbarHidden && getSettings().selection_redaction_enabled && (kind === 'pointer' || !browsing),
    resolveRoot: scopeAtEvent, extendRoot: extendPageScope, getIndex: textIndex, rectangles: textRects, getPending: () => pending,
    onPreview: selection => {
      if (browsing) { browsing = false; for (const [doc, entry] of documents) updateModeStyles(doc, entry); owned.syncMode(); }
      pending = selection; activeId = null; lastAppliedId = null; schedulePreview();
    },
    onDone: flushPreview,
    onCancel: () => { pending = null; flushPreview(); },
  });
  const drawing = thCreateDrawingRedactor({
    document: topDoc, onChange: () => syncToolbar(),
    contentSelector: ['#chat', ...TH_REDACTION_SCOPES].join(','),
    locateAnchor: scopeLocator, resolveAnchor: resolveScope,
    onCommit: id => { history.push(id); lastAppliedId = id; },
    onRemove: id => { const index = history.indexOf(id); if (index !== -1) history.splice(index, 1); if (lastAppliedId === id) lastAppliedId = null; },
  });
  const toolbarFloat = thCreateToolbarFloat(toolbar, header, getSettings, saveSettings);
  const notePointer = event => {
    if (modeActive && tool !== 'text') {
      const node = (event.composedPath?.() ?? [event.target]).find(item => item?.nodeType === 1);
      const root = node?.getRootNode();
      if (root?.host && !documents.get(node.ownerDocument)?.roots.has(root)) { invalidateDocumentDiscovery(); scheduleUpdate(); }
    }
    if (event.pointerType === 'touch') markTouch();
    else if (event.pointerType && touchSeen) {
      touchSeen = false; browsing = toolbarHidden;
      for (const [doc, entry] of documents) updateModeStyles(doc, entry);
      owned.syncMode(); syncToolbar();
    }
  };
  listen(topWin, 'pointerdown', notePointer, { capture: true, passive: true });

  function scopeAtEvent(event) {
    for (const node of event.composedPath?.() ?? [event.target]) {
      if (node?.nodeType !== 1) continue;
      const mask = node.closest('[data-th-redaction-ui="mask"]');
      if (modeActive && mask) return mask.__redactionRoot;
      if (own(node) || excluded(node)) return null;
      const context = node.getRootNode();
      if (context.host && !documents.get(node.ownerDocument)?.roots.has(context)) {
        invalidateDocumentDiscovery();
        scheduleUpdate();
      }
      const root = node.closest(TH_REDACTION_SCOPES.join(','));
      if (root) return root;
      // Keep arbitrary page selections local: indexing the entire body makes
      // unrelated widgets affect offsets and makes each drag unnecessarily costly.
      for (let block = node; block; block = block.parentElement) {
        const display = block.ownerDocument.defaultView.getComputedStyle(block).display;
        if (!['inline', 'contents', 'none'].includes(display)) return block;
      }
      return node;
    }
    const doc = event.target?.ownerDocument;
    return doc && doc !== topDoc && documents.has(doc) ? doc.body : null;
  }

  function extendPageScope(root, x, y) {
    // Chat and theater scopes already define their intended selection boundary.
    // Ordinary pages begin locally and expand only as the user drags into text.
    const specialized = TH_REDACTION_SCOPES.join(',');
    if (root.matches(specialized)) return root;
    const context = root.getRootNode();
    let target = root.ownerDocument.elementFromPoint(x, y);
    for (let shadow = target?.shadowRoot; shadow; shadow = target?.shadowRoot) {
      const inner = shadow.elementFromPoint?.(x, y);
      if (!inner || inner === target) break;
      target = inner;
    }
    if (!target || target === root.ownerDocument.body || target === root.ownerDocument.documentElement ||
      target.tagName === 'IFRAME' || root.contains(target) || excluded(target)) return root;
    const next = scopeAtEvent({ target, composedPath: () => [target] });
    if (!next || next.matches(specialized) || next.getRootNode() !== context || !textIndex(next).text.trim()) return root;
    let ancestor = root;
    while (ancestor && !ancestor.contains(next)) ancestor = ancestor.parentElement;
    return ancestor && !excluded(ancestor) ? ancestor : root;
  }

  function isActiveDocument(doc) {
    try {
      while (doc !== topDoc) {
        const frame = doc.defaultView?.frameElement;
        if (!frame?.isConnected) return false;
        doc = frame.ownerDocument;
      }
      return true;
    } catch { return false; }
  }

  function elementLocator(element) {
    const context = element.getRootNode();
    const host = context.host ? elementLocator(context.host) : null;
    const message = element.closest('#chat > .mes');
    const anchor = message ?? (context.host ? context : element.ownerDocument.body);
    if (element === anchor) return { host, messageId: message?.getAttribute('mesid') ?? null, self: true };
    if (element.id && elementsWithId(anchor, element.id).length === 1)
      return { host, messageId: message?.getAttribute('mesid') ?? null, id: element.id };
    if (!message && !element.matches(TH_REDACTION_SCOPES.join(','))) {
      const path = [];
      for (let node = element; node && node !== anchor; node = node.parentElement) {
        const parent = node.parentElement ?? node.getRootNode();
        path.unshift({ tag: node.tagName, index: Array.from(parent.children).indexOf(node), id: node.id || null, className: node.classList[0] || null });
        if (parent === anchor) break;
      }
      return { host, messageId: null, path };
    }
    const selector = element.tagName === 'IFRAME' ? 'iframe'
      : TH_REDACTION_SCOPES.find(scope => element.matches(scope)) ?? element.tagName.toLowerCase();
    return {
      host, messageId: message?.getAttribute('mesid') ?? null,
      selector, index: Array.from(anchor.querySelectorAll(selector)).indexOf(element),
    };
  }

  function elementsWithId(anchor, id) {
    const escape = anchor.ownerDocument?.defaultView?.CSS?.escape ?? topWin.CSS?.escape;
    return escape ? Array.from(anchor.querySelectorAll('#' + escape(id)))
      : Array.from(anchor.querySelectorAll('[id]')).filter(node => node.id === id);
  }

  function resolveElement(locator, doc) {
    let anchor = locator.host ? resolveElement(locator.host, doc)?.shadowRoot : doc.body;
    if (locator.messageId !== null) {
      anchor = Array.from(doc.querySelectorAll('#chat > .mes')).find(message => message.getAttribute('mesid') === locator.messageId);
    }
    if (!anchor) return null;
    if (locator.id) return elementsWithId(anchor, locator.id)[0] ?? null;
    if (locator.path) {
      for (const step of locator.path) {
        anchor = anchor.children[step.index];
        if (anchor?.tagName !== step.tag || (step.id && anchor.id !== step.id) || (step.className && !anchor.classList.contains(step.className))) return null;
      }
      return anchor;
    }
    return locator.self ? anchor : anchor.querySelectorAll(locator.selector)[locator.index] ?? null;
  }

  function scopeLocator(root) {
    const cached = refreshLocatorCache?.get(root);
    if (cached) return cached;
    const frames = [];
    let doc = root.ownerDocument;
    while (doc !== topDoc) {
      const frame = doc.defaultView?.frameElement;
      if (!frame) return null;
      frames.unshift(elementLocator(frame));
      doc = frame.ownerDocument;
    }
    const locator = { frames, element: elementLocator(root) };
    refreshLocatorCache?.set(root, locator);
    return locator;
  }

  function resolveScope(locator) {
    try {
      let doc = topDoc;
      for (const frame of locator.frames) {
        doc = resolveElement(frame, doc)?.contentDocument;
        if (!doc?.body) return null;
      }
      return resolveElement(locator.element, doc);
    } catch { return null; }
  }

  function recordScope(record) {
    if (record.root?.isConnected && isActiveDocument(record.root.ownerDocument)) {
      record.locator = scopeLocator(record.root);
      return record.root;
    }
    const root = resolveScope(record.locator);
    if (root) record.root = root;
    return root;
  }

  function messageIdFor(root) {
    let node = root;
    while (node) {
      const message = node.closest?.('#chat > .mes');
      if (message) return Number(message.getAttribute('mesid'));
      const context = node.getRootNode?.();
      node = context?.host ?? node.ownerDocument?.defaultView?.frameElement;
    }
    return null;
  }

  function textIndex(root) {
    const nodes = [], walker = root.ownerDocument.createTreeWalker(root, 4);
    let text = '';
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const ui = node.parentElement?.closest('[data-th-redaction-ui]');
      if (!node.nodeValue || excluded(node.parentElement) || (ui && ui.getAttribute('data-th-redaction-ui') !== 'mask')) continue;
      const start = text.length;
      text += node.nodeValue;
      nodes.push({ node, start, end: text.length });
    }
    return { nodes, text };
  }

  function selectedOffsets(range, index) {
    let start = null, end = null;
    for (const item of index.nodes) {
      try {
        if (range.comparePoint(item.node, item.node.length) < 0 || range.comparePoint(item.node, 0) > 0) continue;
        const from = range.startContainer === item.node ? range.startOffset : 0;
        const to = range.endContainer === item.node ? range.endOffset : item.node.length;
        if (to <= from) continue;
        if (start === null) start = item.start + from;
        end = item.start + to;
      } catch {  }
    }
    return start !== null && end > start ? { start, end } : null;
  }

  function textRects(index, start, end) {
    const boxes = [];
    for (const item of index.nodes) {
      if (item.end <= start || item.start >= end) continue;
      const range = item.node.ownerDocument.createRange();
      range.setStart(item.node, Math.max(0, start - item.start));
      range.setEnd(item.node, Math.min(item.node.length, end - item.start));
      for (const rect of range.getClientRects()) {
        if (rect.width > .5 && rect.height > .5) boxes.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
      }
    }
    boxes.sort((a, b) => a.top - b.top || a.left - b.left);
    const merged = [];
    for (const box of boxes) {
      const previous = merged[merged.length - 1];
      if (previous && Math.abs(previous.top - box.top) <= 4 && Math.abs(previous.bottom - box.bottom) <= 6 && box.left <= previous.right + 4) {
        previous.left = Math.min(previous.left, box.left); previous.right = Math.max(previous.right, box.right);
        previous.top = Math.min(previous.top, box.top); previous.bottom = Math.max(previous.bottom, box.bottom);
      } else merged.push({ ...box });
    }
    return merged;
  }

  function viewportClip(root) {
    const win = root.ownerDocument.defaultView;
    let clip = { ...thViewportRect(win), foreground: '', background: '' };
    let node = root;
    while (node) {
      if (node.nodeType === 1) {
        const style = win.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        if (!clip.foreground) clip.foreground = style.color;
        if (!clip.background && style.backgroundColor !== 'transparent' && !/^rgba\([^)]*,\s*0\s*\)$/.test(style.backgroundColor)) clip.background = style.backgroundColor;
        const scaleX = node.offsetWidth ? rect.width / node.offsetWidth : 1;
        const scaleY = node.offsetHeight ? rect.height / node.offsetHeight : 1;
        if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
          clip.left = Math.max(clip.left, rect.left + node.clientLeft * scaleX);
          clip.right = Math.min(clip.right, rect.left + (node.clientLeft + node.clientWidth) * scaleX);
        }
        if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
          clip.top = Math.max(clip.top, rect.top + node.clientTop * scaleY);
          clip.bottom = Math.min(clip.bottom, rect.top + (node.clientTop + node.clientHeight) * scaleY);
        }
      }
      node = node.parentElement ?? node.getRootNode()?.host;
    }
    return clip;
  }

  function rootVisible(root) {
    if (!root.isConnected || !isActiveDocument(root.ownerDocument)) return false;
    let node = root;
    while (node?.nodeType === 1) {
      const style = root.ownerDocument.defaultView.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      node = node.parentElement ?? node.getRootNode()?.host;
    }
    return true;
  }

  function offsetsFor(record, index) {
    if (index.text === record.snapshot || index.text.slice(record.start, record.end) === record.text) return { start: record.start, end: record.end };
    const candidates = [];
    let position = index.text.indexOf(record.text);
    while (position >= 0) {
      const before = index.text.slice(Math.max(0, position - record.before.length), position);
      const after = index.text.slice(position + record.text.length, position + record.text.length + record.after.length);
      let score = 0;
      for (let i = 1; i <= Math.min(before.length, record.before.length); i++) {
        if (before.at(-i) !== record.before.at(-i)) break; score++;
      }
      for (let i = 0; i < Math.min(after.length, record.after.length); i++) {
        if (after[i] !== record.after[i]) break; score++;
      }
      candidates.push({ start: position, end: position + record.text.length, score });
      position = index.text.indexOf(record.text, position + 1);
    }
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (!best || best.score < Math.min(8, record.before.length + record.after.length) || (candidates[1] && best.score === candidates[1].score)) return null;
    return best;
  }

  function liveMasks(root, record) {
    return Array.from(root?.querySelectorAll('[data-th-redaction-ui="mask"]') ?? []).filter(mask => mask.getAttribute('data-redaction-id') === String(record.id) && mask.getAttribute('data-redaction-owner') === getScriptId());
  }

  function bindInlineMask(box, root, record) {
    box.__redactionRoot = root;
    if (box.__redactionBound === record) return;
    box.__redactionBound = record;
    const doc = box.ownerDocument;
    box.setAttribute('role', 'button'); box.setAttribute('tabindex', '0'); box.setAttribute('aria-label', '恢复这处打码');
    thActivate(box, () => {
      if (modeActive) {
        thActivationGuard(doc).hold();
        removeRecord(records.indexOf(record)); clearPending(); refresh();
      } else {
        enterMode(); activeId = record.id; effectSelect.value = record.effect; paintPending(); showToolbar();
      }
    }, { maxDuration: 450 });
    box.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); box.click(); } });
  }

  function paintRecord(record, indexCache) {
    const root = recordScope(record);
    if (!root) return;
    const doc = root.ownerDocument;
    const entry = documents.get(doc);
    if (!entry) return;
    if (!entry.resizedRoots.has(root)) {
      entry.resizeObserver?.observe(root);
      entry.resizedRoots.add(root);
    }
    let index = indexCache.get(root);
    if (!index) { index = textIndex(root); indexCache.set(root, index); }
    const offsets = offsetsFor(record, index);
    if (!offsets) { removeRecord(records.indexOf(record)); indexCache.delete(root); return; }
    const width = index.layoutWidth ??= root.getBoundingClientRect().width;
    if (!record.boxes.length || record.boxes.some(box => !box.isConnected || !root.contains(box))) {
      const parsed = liveMasks(root, record);
      if (parsed.length && parsed.map(box => box.textContent).join('') === record.text) {
        record.boxes = parsed;
        for (const box of parsed) bindInlineMask(box, root, record);
      }
    }
    const connected = record.boxes.length && record.boxes.every(box => box.isConnected && root.contains(box));
    const intact = connected && record.boxes.map(box => box.textContent).join('') === record.text;
    if (connected && !intact) { removeRecord(records.indexOf(record)); indexCache.delete(root); return; }
    const multiline = intact && record.boxes.some(box => {
      const rects = Array.from(box.firstElementChild.getClientRects()).filter(rect => rect.width > .1);
      return rects.some(rect => Math.abs(rect.top - rects[0]?.top) > 4);
    });
    if (intact && (!(index.visible ??= rootVisible(root)) || (record.layoutWidth === width && !multiline))) {
      for (const box of record.boxes) thStyleInlineMask(box, record.effect, record.strength, thInlineInk(box.parentElement));
      return;
    }
    for (const box of record.boxes) thUnwrapInlineMask(box);
    index = textIndex(root);
    const fresh = offsetsFor(record, index);
    if (!fresh) { record.boxes = []; removeRecord(records.indexOf(record)); indexCache.delete(root); return; }
    record.boxes = thWrapInlineRedaction(index, fresh, record, box => bindInlineMask(box, root, record));
    record.layoutWidth = root.getBoundingClientRect().width;
    indexCache.delete(root);
  }

  function scheduleUpdate() {
    if (destroyed || updateFrame !== null || (!modeActive && !records.length)) return;
    if (browsing && scrolling) { updateAfterScroll = true; return; }
    updateFrame = topWin.requestAnimationFrame(() => { updateFrame = null; refresh(); });
  }

  function noteScroll() {
    if (!modeActive || !browsing) { schedulePreview(); return; }
    scrolling = true;
    if (updateFrame !== null) {
      topWin.cancelAnimationFrame(updateFrame); updateFrame = null; updateAfterScroll = true;
    }
    topWin.clearTimeout(scrollIdleTimer);
    scrollIdleTimer = topWin.setTimeout(() => {
      scrollIdleTimer = null; scrolling = false;
      if (updateAfterScroll) { updateAfterScroll = false; scheduleUpdate(); }
    }, 120);
  }

  function flushPreview() {
    if (previewFrame !== null) topWin.cancelAnimationFrame(previewFrame);
    previewFrame = null;
    paintPending(); syncToolbar();
  }

  function schedulePreview() {
    if (destroyed || !modeActive || browsing || !pending || previewFrame !== null) return;
    previewFrame = topWin.requestAnimationFrame(() => { previewFrame = null; paintPending(); syncToolbar(); });
  }

  function updateModeStyles(doc, entry) {
    const contexts = [doc, ...Array.from(entry.roots.keys()).filter(root => root.host)];
    for (const context of contexts) {
      if (!modeActive || !getSettings().selection_redaction_enabled) {
        entry.modeStyles.get(context)?.remove(); entry.modeStyles.delete(context); continue;
      }
      let style = entry.modeStyles.get(context);
      if (!style) {
        style = createUI(doc, 'style', 'mode-style');
        (context.host ? context : doc.head).append(style); entry.modeStyles.set(context, style);
      }
      const scopes = context === doc ? ['body'] : [':host'];
      const editable = scopes.flatMap(scope => TH_REDACTION_EXCLUDED.split(',').flatMap(tag => [scope + ' ' + tag, scope + ' ' + tag + ' *'])).join(',');
      const readonly = scopes.flatMap(scope => [scope, scope + ' *']).join(',');
      // Do not disable gestures on body: descendants cannot undo an ancestor's
      // touch-action restriction. Arbitrary text drags are consumed by owned.bind.
      const touchScopes = context === doc ? TH_REDACTION_SCOPES : ['.t-shadow-content'];
      const css = readonly + '{user-select:none!important;-webkit-user-select:none!important;-webkit-touch-callout:none!important;}'
        + touchScopes.join(',') + '{touch-action:' + (hasTouchInput() && !browsing && !toolbarHidden ? 'none' : 'auto') + '!important;}'
        + editable + '{user-select:text!important;-webkit-user-select:text!important;-webkit-touch-callout:default!important;touch-action:auto!important;}';
      if (style.textContent !== css) style.textContent = css;
    }
    for (const [context, style] of entry.modeStyles) {
      if (!contexts.includes(context)) { style.remove(); entry.modeStyles.delete(context); }
    }
  }

  function registerDocument(doc) {
    if (documents.has(doc) || !doc.body) return;
    const win = doc.defaultView, stops = [];
    const layer = createUI(doc, 'div', 'layer');
    thSetStyles(layer, {
      position: 'fixed', display: 'none', left: '0', top: '0', width: win.innerWidth + 'px', height: win.innerHeight + 'px',
      'pointer-events': 'none', 'z-index': '2147483580', margin: '0', padding: '0', border: '0',
      background: 'transparent', color: 'var(--SmartThemeQuoteColor, #5d9ae6)', 'box-sizing': 'border-box', overflow: 'hidden',
      transform: 'none', filter: 'none', 'backdrop-filter': 'none', '-webkit-backdrop-filter': 'none',
    });
    doc.documentElement.append(layer);
    const entry = {
      layer, stops, roots: new Map(), resizedRoots: new Set(), modeStyles: new Map(), previews: [], handles: [],
      observedFrames: new Set(), frameVisibility: new WeakMap(), discoveryPending: new Set([doc]),
      resizeObserver: win.ResizeObserver ? new win.ResizeObserver(changes => {
        let update = false;
        for (const change of changes) {
          const target = change.target;
          if (!entry.observedFrames.has(target)) { update = true; continue; }
          const visible = !!target.getClientRects().length;
          if (entry.frameVisibility.get(target) !== visible) {
            entry.frameVisibility.set(target, visible);
            invalidateDocumentDiscovery(); update = true;
          }
        }
        if (update) scheduleUpdate();
      }) : null,
      supportsBlur: win.CSS?.supports('backdrop-filter', 'blur(4px)') || win.CSS?.supports('-webkit-backdrop-filter', 'blur(4px)'),
    };
    documents.set(doc, entry);
    drawing.attach(doc);
    if (doc !== topDoc) stops.push(() => thDestroyUi(doc));
    listen(win, 'touchstart', markTouch, { capture: true, passive: true }, stops);
    listen(win, 'pointerdown', notePointer, { capture: true, passive: true }, stops);
    owned.bind(doc);
    const suppressMenu = event => {
      if (!modeActive || tool !== 'text' || !scopeAtEvent(event)) return;
      if (event.cancelable) event.preventDefault(); event.stopImmediatePropagation();
    };
    listen(win, 'contextmenu', suppressMenu, { capture: true, passive: false }, stops);
    listen(win, 'dragstart', suppressMenu, { capture: true, passive: false }, stops);
    listen(doc, 'selectionchange', () => {
      if (!modeActive || tool !== 'text' || doc.activeElement?.matches(TH_REDACTION_EXCLUDED)) return;
      const selection = doc.getSelection(), node = selection?.anchorNode;
      const element = node?.nodeType === 1 ? node : node?.parentElement;
      if (selection?.rangeCount && element && !own(element) && !excluded(element)) selection.removeAllRanges();
    }, false, stops);
    listen(doc, 'load', () => { invalidateDocumentDiscovery(); scheduleUpdate(); }, true, stops);
    listen(doc, 'scroll', noteScroll, { capture: true, passive: true }, stops);
    listen(win, 'resize', scheduleUpdate, false, stops);
    if (win.visualViewport) {
      listen(win.visualViewport, 'resize', scheduleUpdate, false, stops);
      listen(win.visualViewport, 'scroll', schedulePreview, { passive: true }, stops);
    }
    if (doc.fonts) listen(doc.fonts, 'loadingdone', scheduleUpdate, false, stops);
    const changed = mutations => {
      const affectsContent = mutation => {
        if (thRedactionOnlyMutation(mutation)) return false;
        const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement ?? mutation.target.host;
        if (!target) return false;
        if (own(target)) return mutation.type === 'characterData' && !!target.closest('[data-th-redaction-ui="mask"]');
        return mutation.type === 'attributes' || !excluded(target);
      };
      const relevant = mutations.filter(affectsContent);
      if (relevant.length) {
        const hasElements = mutation => mutation.type === 'childList' && [...mutation.addedNodes, ...mutation.removedNodes].some(node => node.nodeType === 1);
        const targetOf = mutation => mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement ?? mutation.target.host;
        const needsDiscovery = relevant.some(mutation => {
          if (hasElements(mutation)) return true;
          if (mutation.type !== 'attributes') return false;
          const target = targetOf(mutation);
          if (target.matches('iframe') || target.shadowRoot || target.querySelector('iframe')) return true;
          for (const root of entry.roots.keys()) if (root.host && target.contains(root.host)) return true;
          return false;
        });
        if (needsDiscovery) {
          documentDiscoveryDirty = true;
          if (!modeActive && !records.length) {
            // Browsing can continue indefinitely before the next mode entry.
            // Keep one deferred scan instead of retaining detached subtrees.
            entry.discoveryPending.clear(); entry.discoveryPending.add(doc);
          } else if (!entry.discoveryPending.has(doc)) {
            for (const mutation of relevant) {
              if (mutation.type === 'attributes') entry.discoveryPending.add(targetOf(mutation));
              else for (const node of mutation.addedNodes) if (node.nodeType === 1) entry.discoveryPending.add(node);
            }
          }
        }
        const touchesSelection = target => {
          const touches = root => root && (!root.isConnected || root === target || root.contains(target) || target.contains(root));
          return touches(pending?.root) || records.some(record => touches(record.root));
        };
        if (needsDiscovery || relevant.some(mutation => mutation.type === 'attributes' || hasElements(mutation) || touchesSelection(targetOf(mutation)))) scheduleUpdate();
      }
    };
    const observe = root => {
      if (entry.roots.has(root)) return;
      const observer = new win.MutationObserver(changed);
      observer.observe(root, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open', 'data-th-redaction-exclude', 'sandbox', 'src', 'srcdoc'] });
      entry.roots.set(root, observer);
    };
    entry.observe = observe;
    observe(doc.body);
  }

  function scanDocuments() {
    if (!documentDiscoveryDirty) {
      for (const [doc, entry] of documents) updateModeStyles(doc, entry);
      owned.syncMode();
      return;
    }
    documentDiscoveryDirty = false;
    const seen = new Set();
    const visit = doc => {
      if (!doc?.body || seen.has(doc)) return;
      seen.add(doc); registerDocument(doc);
      const entry = documents.get(doc);
      for (const [root, observer] of entry.roots) {
        if (root.host && (!root.host.isConnected || excluded(root.host))) { observer.disconnect(); entry.roots.delete(root); }
      }
      const visitShadow = context => {
        if (context.shadowRoot) { entry.observe(context.shadowRoot); visitShadow(context.shadowRoot); }
        for (const host of context.querySelectorAll('*')) {
          if (own(host) || excluded(host)) continue;
          if (host.shadowRoot) { entry.observe(host.shadowRoot); visitShadow(host.shadowRoot); }
        }
      };
      // Initial discovery and explicit invalidations still scan the document.
      // Ordinary insertions only need discovery inside their added subtrees.
      const discoveryPending = new Set(entry.discoveryPending); entry.discoveryPending.clear();
      for (const context of discoveryPending) {
        if (!context.isConnected || (context.nodeType === 1 && (own(context) || excluded(context)))) continue;
        let ancestor = context.parentNode;
        while (ancestor && !discoveryPending.has(ancestor)) ancestor = ancestor.parentNode;
        if (!ancestor) visitShadow(context);
      }
      updateModeStyles(doc, entry);
      const frames = [doc, ...Array.from(entry.roots.keys()).filter(root => root.host)].flatMap(context => Array.from(context.querySelectorAll('iframe')));
      const trackedFrames = new Set();
      for (const frame of frames) {
        if (own(frame) || excluded(frame)) continue;
        if (frame.hasAttribute('sandbox') && !frame.sandbox.contains('allow-same-origin')) continue;
        if (!frame.hasAttribute('srcdoc')) {
          try {
            const url = new URL(frame.getAttribute('src') || 'about:blank', doc.baseURI);
            if (url.href !== 'about:blank' && url.origin !== doc.defaultView.location.origin) continue;
          } catch { continue; }
        }
        trackedFrames.add(frame);
        const visible = !!frame.getClientRects().length;
        entry.frameVisibility.set(frame, visible);
        if (!entry.observedFrames.has(frame)) {
          entry.observedFrames.add(frame); entry.resizeObserver?.observe(frame);
        }
        if (!visible) continue;
        try { visit(frame.contentDocument); } catch {  }
      }
      for (const frame of entry.observedFrames) {
        if (!trackedFrames.has(frame)) { entry.resizeObserver?.unobserve(frame); entry.observedFrames.delete(frame); }
      }
    };
    visit(topDoc);
    for (const [doc, entry] of documents) {
      if (seen.has(doc)) continue;
      owned.unbind(doc);
      drawing.detach(doc, true);
      for (const stop of entry.stops) stop();
      for (const observer of entry.roots.values()) observer.disconnect();
      for (const style of entry.modeStyles.values()) style.remove();
      entry.resizeObserver?.disconnect();
      entry.layer.remove(); documents.delete(doc);
    }
    owned.syncMode();
  }

  function clearPreview(entry) {
    for (const node of [...entry.previews, ...entry.handles]) node.remove();
    entry.previews = []; entry.handles = [];
    entry.layer.style.setProperty('display', 'none', 'important');
  }

  function drawHandle(entry, doc, side, rect) {
    const offset = side === 'start' ? 0 : 1;
    let button = entry.handles[offset];
    if (!button) {
      button = createUI(doc, 'button', 'handle');
      button.type = 'button';
      button.setAttribute('data-th-redaction-handle', side);
      button.setAttribute('aria-label', side === 'start' ? '调整打码选区起点' : '调整打码选区终点');
      const stem = doc.createElement('span'), dot = doc.createElement('span');
      thSetStyles(stem, { position: 'absolute', left: '21px', top: '0', width: '2px', height: '15px', background: 'var(--th-selection-ink, #5d9ae6)', 'pointer-events': 'none' });
      thSetStyles(dot, { position: 'absolute', left: '13px', top: '10px', width: '18px', height: '18px', background: 'var(--th-selection-ink, #5d9ae6)', border: '2px solid var(--SmartThemeBlurTintColor, #20242b)', 'border-radius': '50%', 'box-sizing': 'border-box', 'box-shadow': '0 1px 4px var(--SmartThemeShadowColor, #0008)', 'pointer-events': 'none' });
      button.append(stem, dot);
      button.addEventListener('click', event => { event.preventDefault(); event.stopImmediatePropagation(); });
      entry.layer.append(button); entry.handles[offset] = button;
    }
    const x = side === 'start' ? rect.left : rect.right;
    button.__redactionAnchor = { x, y: (rect.top + rect.bottom) / 2 };
    thSetStyles(button, {
      position: 'absolute', display: 'block', left: ((Math.max(entry.clip.left, Math.min(entry.clip.right - 44 * entry.scaleX, x - 22 * entry.scaleX)) - entry.origin.left) / entry.scaleX) + 'px',
      top: ((rect.bottom - 1 - entry.origin.top) / entry.scaleY) + 'px', width: '44px', height: '40px', 'min-width': '0', 'min-height': '0',
      background: 'transparent', border: '0', margin: '0', padding: '0', 'border-radius': '0', 'box-shadow': 'none',
      // Handles sit over the next line. Let hit testing reach its text while
      // dragging, then restore handle interaction when the gesture finishes.
      'pointer-events': owned.isDragging() ? 'none' : 'auto', 'touch-action': 'none', 'user-select': 'none', '-webkit-user-select': 'none',
      '-webkit-touch-callout': 'none', 'z-index': '2', cursor: 'grab',
    });
  }

  function paintPending() {
    const root = pending?.root;
    for (const [doc, entry] of documents) if (!modeActive || browsing || !root || root.ownerDocument !== doc) clearPreview(entry);
    if (!modeActive || browsing || !pending || !rootVisible(root)) return;
    const entry = documents.get(root.ownerDocument);
    if (!entry) return;
    const rects = textRects(pending.index, pending.start, pending.end);
    const clip = viewportClip(root);
    const win = root.ownerDocument.defaultView;
    thSetStyles(entry.layer, { display: 'block', width: win.innerWidth + 'px', height: win.innerHeight + 'px', color: win.getComputedStyle(root).getPropertyValue('--SmartThemeQuoteColor').trim() || '#5d9ae6' });
    entry.origin = entry.layer.getBoundingClientRect();
    entry.scaleX = entry.origin.width / entry.layer.offsetWidth || 1;
    entry.scaleY = entry.origin.height / entry.layer.offsetHeight || 1;
    entry.clip = clip;
    const ink = win.getComputedStyle(entry.layer).color;
    const rgb = value => /^rgba?\(([^)]+)\)$/.exec(value)?.[1].match(/[\d.]+/g)?.slice(0, 3);
    const accent = rgb(ink), background = rgb(clip.background), foreground = rgb(clip.foreground);
    const contrast = accent?.length === 3 && background?.length === 3 && Math.max(...accent.map((value, i) => Math.abs(Number(value) - Number(background[i])))) >= 48;
    const channels = contrast ? accent : foreground;
    const fill = channels?.length === 3 ? 'rgba(' + channels.join(',') + ',.36)' : 'rgba(93,154,230,.36)';
    const stroke = channels?.length === 3 ? 'rgba(' + channels.join(',') + ',.95)' : '#5d9ae6';
    if (entry.selectionInk !== stroke) { entry.selectionInk = stroke; entry.layer.style.setProperty('--th-selection-ink', stroke); }
    const next = [];
    for (const rect of rects) {
      const left = Math.max(clip.left, rect.left), right = Math.min(clip.right, rect.right);
      const top = Math.max(clip.top, rect.top), bottom = Math.min(clip.bottom, rect.bottom);
      if (right <= left || bottom <= top) continue;
      let box = entry.previews[next.length];
      if (!box) { box = createUI(root.ownerDocument, 'div', 'selection'); entry.layer.append(box); }
      thSetStyles(box, {
        position: 'absolute', display: 'block', left: ((left - entry.origin.left) / entry.scaleX) + 'px', top: ((top - entry.origin.top) / entry.scaleY) + 'px', width: ((right - left) / entry.scaleX) + 'px', height: ((bottom - top) / entry.scaleY) + 'px',
        background: fill, border: '1px solid ' + stroke, 'border-radius': '2px',
        margin: '0', padding: '0', 'pointer-events': 'none', 'box-sizing': 'border-box', 'z-index': '1',
      });
      next.push(box);
    }
    for (const box of entry.previews.slice(next.length)) box.remove();
    entry.previews = next;
    const start = rects[0], end = rects[rects.length - 1];
    for (const [side, rect, i] of [['start', start, 0], ['end', end, 1]]) {
      if (rect && rect.bottom >= clip.top && rect.bottom <= clip.bottom && rect.right >= clip.left && rect.left <= clip.right) drawHandle(entry, root.ownerDocument, side, rect);
      else if (entry.handles[i]) entry.handles[i].style.setProperty('display', 'none', 'important');
    }
  }

  function syncToolbar() {
    const available = getSettings().selection_redaction_enabled;
    const visible = available && modeActive && !toolbarHidden, showing = visible && toolbar.style.display !== 'flex';
    drawing.setEnabled(!!visible);
    drawing.setBrowsing(browsing);
    drawing.setMode(tool);
    drawing.setWidth(lineWidth);
    drawing.setEffect(effectSelect.value, getSettings().selection_redaction_strength ?? 8);
    const moving = drawing.isMoving();
    moveButton.disabled = tool === 'text' || browsing || (!moving && !drawing.count() && !drawing.hasPending());
    moveButton.setAttribute('aria-pressed', String(moving));
    moveButton.title = moving ? '固定位置和大小并退出移动' : '移动遮盖或调整矩形大小';
    if (showing) { thHideThemeSurface(toolbar); toolbarTheme.prepare(); }
    toolbar.style.setProperty('display', visible ? 'flex' : 'none', 'important');
    const touch = hasTouchInput();
    toolbar.dataset.touchMode = browsing ? 'scroll' : tool === 'text' ? 'select' : 'draw';
    toolbar.dataset.tool = tool;
    touchModes.hidden = !touch;
    const toolIndex = tools.findIndex(item => item.value === tool), currentTool = tools[toolIndex];
    const nextTool = tools[(toolIndex + 1) % tools.length];
    toolButton.dataset.tool = tool;
    thButtonContent(toolButton, currentTool.icon, '当前：' + currentTool.label + '，点击切换' + nextTool.label, true);
    modeLabel.textContent = tool === 'text' ? touch ? browsing ? '滚动中' : '选字中' : activeId !== null ? '已选遮盖' : '划词打码' : currentTool.label;
    thSetFaIcon(symbolIcon, browsing ? 'hand' : currentTool.icon);
    const selected = pending ? Array.from(pending.index.text.slice(pending.start, pending.end)).length : 0;
    const total = records.length + drawing.count();
    meter.textContent = selected ? selected + ' 字' : total + ' 处';
    meter.hidden = !selected && !total; meter.dataset.selected = String(!!selected || activeId !== null);
    thSetFaIcon(effectIcon, { frosted: 'cloud', block: 'square', blur: 'water', lines: 'strikethrough' }[effectSelect.value] || 'cloud');
    selectButton.textContent = tool === 'text' ? '选字' : '绘制';
    selectButton.setAttribute('aria-label', selectButton.textContent);
    selectButton.setAttribute('aria-pressed', String(!browsing));
    scrollButton.setAttribute('aria-pressed', String(browsing));
    selectButton.title = (browsing ? '切换到' : '当前模式：') + selectButton.textContent;
    scrollButton.title = browsing ? '当前模式：滚动' : '切换到滚动';
    const collapsed = !!getSettings().selection_toolbar_collapsed;
    thButtonContent(collapseButton, collapsed ? 'angle-up' : 'angle-down', collapsed ? '展开工具条' : '折叠工具条', true);
    collapseButton.setAttribute('aria-expanded', String(!collapsed));
    thButtonContent(applyButton, activeId === null ? 'eye-slash' : 'arrow-rotate-left', activeId === null ? '打码' : '恢复');
    applyButton.disabled = browsing || (tool !== 'text' ? !drawing.canCommit() : activeId === null ? !pending || !pending.index.text.slice(pending.start, pending.end).trim() : !records.some(record => record.id === activeId));
    applyButton.title = tool === 'text' ? activeId === null ? '确认打码' : '恢复这处打码' : '固定此处打码';
    const hasSelection = !!pending || activeId !== null || drawing.hasPending();
    thButtonContent(undoButton, hasSelection ? 'eraser' : 'rotate-left', hasSelection ? '取消选区' : '撤销', true);
    undoButton.disabled = !hasSelection && !total; clearButton.disabled = !total;
    if (tool !== 'text') hint.textContent = browsing ? '滑动页面，切回绘制可继续' : moving ? '拖内部移动，拖矩形边角缩放' : drawing.hasPending() ? '预览中，点打码固定' : '拖动预览，点打码固定';
    else if (activeId !== null) hint.textContent = '可恢复这一处遮盖';
    else if (browsing) hint.textContent = pending ? '滑动页面，切回选字可继续' : '原生滑动，点按恢复';
    else if (pending) hint.textContent = '拖动两端圆点微调';
    else if (lastAppliedId !== null) hint.textContent = '切换效果可改此处';
    else hint.textContent = '拖选文字，点按恢复';
    if (showing) toolbarTheme.reveal(); else if (!visible) toolbarTheme.hide();
    toolbarFloat.refresh();
    const signature = modeActive + ':' + browsing + ':' + total + ':' + toolbarHidden + ':' + tool + ':' + getSettings().selection_redaction_style;
    if (signature !== stateSignature) { stateSignature = signature; for (const listener of stateListeners) listener(); }
  }

  function clearPending(updatePreview = true) {
    drawing.cancelPending();
    owned.cancel(); pending = null; activeId = null; lastAppliedId = null;
    if (updatePreview) flushPreview();
  }

  function switchTool(value) {
    if (tool === value || !tools.some(item => item.value === value)) return false;
    clearPending(false); tool = value;
    return true;
  }

  function setTool(value) {
    if (destroyed || !switchTool(value)) return;
    saveSettings?.({ ...getSettings(), selection_redaction_tool: value });
    refresh();
  }

  function setBrowsing(value) {
    if (browsing === value) return;
    topWin.clearTimeout(scrollIdleTimer); scrollIdleTimer = null; scrolling = false; updateAfterScroll = false;
    owned.cancel(); drawing.cancelPending(); browsing = value; refresh();
  }

  function enterMode() {
    if (destroyed) return;
    if (!getSettings().selection_redaction_enabled) saveSettings?.({ ...getSettings(), selection_redaction_enabled: true });
    modeActive = true; browsing = false; toolbarHidden = false; pending = null; activeId = null; lastAppliedId = null;
    invalidateDocumentDiscovery();
    effectSelect.value = getSettings().selection_redaction_style ?? 'frosted';
    scanDocuments();
    for (const doc of documents.keys()) doc.getSelection()?.removeAllRanges();
    refresh();
  }

  function exitMode() {
    const wasActive = modeActive;
    modeActive = false; browsing = false; toolbarHidden = false; owned.cancel(); pending = null; activeId = null; lastAppliedId = null;
    topWin.clearTimeout(scrollIdleTimer); scrollIdleTimer = null; scrolling = false; updateAfterScroll = false;
    owned.syncMode();
    if (updateFrame !== null) topWin.cancelAnimationFrame(updateFrame);
    updateFrame = null;
    if (previewFrame !== null) topWin.cancelAnimationFrame(previewFrame);
    previewFrame = null;
    for (const [doc, entry] of documents) { clearPreview(entry); updateModeStyles(doc, entry); }
    if (wasActive) clear();
    else syncToolbar();
  }

  function showToolbar() {
    if (destroyed) return;
    if (!modeActive) { enterMode(); return; }
    if (toolbarHidden) {
      switchTool(getSettings().selection_redaction_tool);
      effectSelect.value = getSettings().selection_redaction_style ?? 'frosted';
    }
    toolbarHidden = false; browsing = false;
    for (const [doc, entry] of documents) updateModeStyles(doc, entry);
    owned.syncMode(); flushPreview();
  }

  function closeToolbar() {
    if (!modeActive) return;
    owned.cancel(); drawing.cancelPending(); pending = null; activeId = null; lastAppliedId = null;
    toolbarHidden = true; browsing = true;
    for (const [doc, entry] of documents) updateModeStyles(doc, entry);
    owned.syncMode(); flushPreview();
  }

  function hideToolbar() {
    clearPending();
  }

  function removeRecord(index) {
    if (index < 0 || index >= records.length) return;
    const [record] = records.splice(index, 1);
    const historyIndex = history.indexOf(record.id);
    if (historyIndex !== -1) history.splice(historyIndex, 1);
    if (record?.id === lastAppliedId) lastAppliedId = null;
    if (record) for (const box of new Set([...record.boxes, ...liveMasks(recordScope(record), record)])) thUnwrapInlineMask(box);
  }

  function applyPending() {
    if (tool !== 'text') { if (getSettings().selection_redaction_enabled) drawing.commitPending(); return; }
    if (activeId !== null) {
      removeRecord(records.findIndex(record => record.id === activeId));
      hideToolbar(); scheduleUpdate(); return;
    }
    if (!pending || !getSettings().selection_redaction_enabled) return;
    const { root } = pending;
    if (!rootVisible(root)) { clearPending(); return; }
    const index = textIndex(root), offsets = { start: pending.start, end: pending.end }, locator = scopeLocator(root);
    if (!locator || index.text !== pending.snapshot || pending.index.nodes.some(item => !item.node.isConnected)) { clearPending(); return; }
    const messageId = messageIdFor(root), stamp = messageId === null ? null : getMessageStamp?.(messageId);
    const effect = effectSelect.value;
    const duplicate = records.find(record => JSON.stringify(record.locator) === JSON.stringify(locator) && record.start === offsets.start && record.end === offsets.end && record.snapshot === index.text);
    const record = duplicate ?? {
      id: ++nextId, locator, root, messageId, stamp, effect,
      strength: getSettings().selection_redaction_strength ?? 8,
      snapshot: index.text, text: index.text.slice(offsets.start, offsets.end),
      before: index.text.slice(Math.max(0, offsets.start - 32), offsets.start),
      after: index.text.slice(offsets.end, offsets.end + 32),
      ...offsets, boxes: [],
    };
    record.effect = effect; record.strength = getSettings().selection_redaction_strength ?? 8;
    if (!duplicate) { records.push(record); history.push(record.id); }
    clearPending(); lastAppliedId = record.id; refresh();
  }

  function undo() {
    while (history.length) {
      const id = history.pop();
      if (typeof id === 'string') { if (drawing.undo(id)) break; }
      else {
        const index = records.findIndex(record => record.id === id);
        if (index !== -1) { removeRecord(index); break; }
      }
    }
    clearPending(); scheduleUpdate();
  }

  function clear() {
    drawing.clear(); history.length = 0;
    while (records.length) removeRecord(records.length - 1);
    for (const [doc, entry] of documents) {
      for (const context of [doc, ...Array.from(entry.roots.keys()).filter(root => root.host)]) {
        for (const mask of Array.from(context.querySelectorAll('[data-th-redaction-ui="mask"]')).reverse()) {
          if (mask.getAttribute('data-redaction-owner') === getScriptId()) thUnwrapInlineMask(mask);
        }
      }
    }
    clearPending();
  }

  function refresh() {
    if (destroyed) return;
    switchTool(getSettings().selection_redaction_tool);
    drawing.refresh();
    if (!modeActive && !records.length) { flushPreview(); return; }
    scanDocuments();
    if (!getSettings().selection_redaction_enabled) { exitMode(); clear(); return; }
    if (pending && (!rootVisible(pending.root) || pending.index.nodes.some(item => !item.node.isConnected))) clearPending();
    const previousLocatorCache = refreshLocatorCache;
    refreshLocatorCache = new WeakMap();
    try {
      const indexCache = new Map(), stamps = new Map();
      for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i];
        if (record.messageId !== null) {
          if (!stamps.has(record.messageId)) stamps.set(record.messageId, getMessageStamp?.(record.messageId));
          if (stamps.get(record.messageId) !== record.stamp) { removeRecord(i); continue; }
        }
        paintRecord(record, indexCache);
      }
      const activeRoots = new Set(records.map(recordScope).filter(Boolean));
      for (const entry of documents.values()) {
        for (const root of entry.resizedRoots) {
          if (!activeRoots.has(root)) { entry.resizeObserver?.unobserve(root); entry.resizedRoots.delete(root); }
        }
      }
    } finally {
      refreshLocatorCache = previousLocatorCache;
    }
    flushPreview();
  }

  function setEffect(effect) {
    if (destroyed || !TH_REDACTION_EFFECTS.some(item => item.value === effect)) return;
    effectSelect.value = effect;
    const target = drawing.selectedId() ?? activeId ?? lastAppliedId;
    const record = tool === 'text' && modeActive && !pending && target !== null ? records.find(record => record.id === target) : null;
    if (record) { record.effect = effect; record.strength = getSettings().selection_redaction_strength ?? 8; scheduleUpdate(); }
    if (modeActive && !drawing.hasPending() && typeof target === 'string') drawing.updateEffect(target, effect, getSettings().selection_redaction_strength ?? 8);
    syncToolbar();
  }
  listen(effectSelect, 'change', () => {
    const effect = effectSelect.value;
    setEffect(effect);
    saveSettings?.({ ...getSettings(), selection_redaction_style: effect });
    syncToolbar();
  });
  listen(topDoc, 'keydown', event => {
    if (event.key !== 'Escape' || !modeActive || thHasOpenSelect(topDoc)) return;
    closeToolbar();
  });
  refresh();
  return {
    refresh, undo, clear, enterMode, exitMode, isModeActive: () => modeActive,
    showToolbar, closeToolbar, setEffect, isToolbarVisible: () => modeActive && !toolbarHidden && getSettings().selection_redaction_enabled,
    setTool, getTool: () => tool,
    getRedactionCount: () => records.length + drawing.count(),
    onStateChange(listener) { stateListeners.add(listener); return () => stateListeners.delete(listener); },
    toggleMode() { if (modeActive) exitMode(); else enterMode(); },
    forgetMessage(messageId) {
      for (let i = records.length - 1; i >= 0; i--) if (records[i].messageId === messageId) removeRecord(i);
      hideToolbar();
    },
    destroy() {
      if (destroyed) return;
      exitMode(); clear(); destroyed = true;
      owned.destroy();
      drawing.destroy();
      toolbarTheme.destroy();
      toolbarFloat.destroy();
      topWin.cancelAnimationFrame(updateFrame);
      for (const stop of cleanup) stop();
      for (const entry of documents.values()) {
        for (const stop of entry.stops) stop();
        for (const observer of entry.roots.values()) observer.disconnect();
        for (const style of entry.modeStyles.values()) style.remove();
        entry.resizeObserver?.disconnect();
        entry.layer.remove();
      }
      documents.clear(); toolbar.remove(); stateListeners.clear();
    },
  };
}

// Incremental display-only rules for ordinary pages. Legacy chat/theater scopes
// keep their own controllers and opt-outs. No chat data is written here.
function thCreatePageReplacement({ document: doc, getSettings }) {
  const win = doc.defaultView;
  const excludedSelector = [
    TH_REDACTION_EXCLUDED, 'code,pre,option,noscript,template,svg,math',
    '[contenteditable]:not([contenteditable="false"]),[role="button"],[role="combobox"]',
    '.TH-user-name-replace,[data-th-redaction-ui]',
  ].join(',');
  const legacySelector = ['#chat > .mes', n, r, a, '.t-shadow-content'].join(',');
  const contexts = new Map(), frames = new Map(), wrappers = new Map(), flows = new Set();
  let settings = null, matcher = null, timer = null, destroyed = false;
  const options = { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['contenteditable', 'data-th-redaction-exclude', 'sandbox'] };

  function excluded(node) {
    let element = node?.nodeType === 1 ? node : node?.parentElement;
    while (element) {
      if (element.closest(excludedSelector) || element.closest(legacySelector)) return true;
      element = element.getRootNode()?.host;
    }
    return false;
  }
  function alive(context, documentAlive) {
    return documentAlive(context.document) && (!context.root.host ||
      (context.root.host.isConnected && !excluded(context.root.host)));
  }
  function restoreWrapper(wrapper, rendered) {
    if (!wrapper.parentNode) return null;
    // Another script may have changed the text inside our wrapper. Keep its update.
    const text = !rendered || wrapper.innerHTML === rendered.html || wrapper.textContent === rendered.text
      ? wrapper.getAttribute(b) ?? '' : wrapper.textContent ?? '';
    const node = wrapper.ownerDocument.createTextNode(text);
    wrapper.replaceWith(node);
    return node;
  }
  function restore() {
    // Rerendering via innerHTML can clone our markup before its observer runs.
    for (const context of contexts.values()) {
      for (const wrapper of context.root.querySelectorAll('[data-th-page-rule-owner]')) {
        if (wrapper.getAttribute('data-th-page-rule-owner') === getScriptId() && !wrappers.has(wrapper)) wrappers.set(wrapper, null);
      }
      for (const flow of context.root.querySelectorAll('[data-th-page-rule-flow]')) {
        if (flow.getAttribute('data-th-page-rule-flow') === getScriptId()) flows.add(flow);
      }
    }
    for (const [wrapper, rendered] of wrappers) restoreWrapper(wrapper, rendered);
    wrappers.clear();
    for (const flow of flows) if (flow.parentNode) flow.replaceWith(...flow.childNodes);
    flows.clear();
  }
  function disconnect() { for (const context of contexts.values()) context.observer.disconnect(); }
  function observe() { for (const context of contexts.values()) context.observer.observe(context.root, options); }
  function schedule() {
    if (!destroyed && timer === null) timer = win.setTimeout(flush, 40);
  }
  function collect(context, mutations) {
    for (const mutation of mutations) {
      if (thRedactionOnlyMutation(mutation)) continue;
      const element = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
      const wrapper = element?.closest('[data-th-page-rule-owner]');
      if (wrapper && wrappers.has(wrapper)) { context.pending.add(wrapper); continue; }
      if (mutation.type === 'attributes') { context.pending.add(mutation.target); context.prune = true; }
      else if (!excluded(mutation.target)) {
        if (mutation.type === 'characterData') context.pending.add(mutation.target);
        else for (const node of mutation.addedNodes) context.pending.add(node);
      }
      if (mutation.removedNodes.length) context.prune = true;
    }
    if (context.pending.size || context.prune) schedule();
  }
  function addContext(root, frame = null) {
    if (contexts.has(root)) return contexts.get(root);
    const context = { root, document: root.ownerDocument, frame, pending: new Set([root]), prune: true };
    context.observer = new win.MutationObserver(mutations => collect(context, mutations));
    contexts.set(root, context);
    context.document.addEventListener('pointerdown', discoverOnInteraction, true);
    context.document.addEventListener('focusin', discoverOnInteraction, true);
    return context;
  }
  function frameDocument(frame) {
    try {
      if (frame.hasAttribute('sandbox') && !frame.sandbox.contains('allow-same-origin')) return null;
      return frame.contentDocument?.body ? frame.contentDocument : null;
    } catch { return null; }
  }
  function discoverFrame(frame) {
    if (!frames.has(frame)) {
      const load = () => {
        if (destroyed || !matcher || excluded(frame)) return;
        const document = frameDocument(frame);
        if (document) addContext(document.body, frame).pending.add(document.body);
        schedule();
      };
      frames.set(frame, load); frame.addEventListener('load', load);
    }
    const document = frameDocument(frame);
    if (document) addContext(document.body, frame);
  }
  function discoverOnInteraction(event) {
    if (!matcher) return;
    for (const node of event.composedPath()) {
      if (node?.shadowRoot && !excluded(node)) addContext(node.shadowRoot);
    }
    if (Array.from(contexts.values()).some(context => context.pending.size)) schedule();
  }
  function replaceText(node, parents) {
    const text = node.nodeValue;
    if (!text || !node.parentNode) return;
    matcher.regex.lastIndex = 0;
    if (!matcher.regex.test(text)) return;
    const document = node.ownerDocument, fragment = document.createDocumentFragment();
    let offset = 0, match;
    while ((match = te(text, matcher, offset))) {
      if (match.start > offset) fragment.append(document.createTextNode(text.slice(offset, match.start)));
      const wrapper = $e(match.token, match.rule, settings, document);
      wrapper.setAttribute('data-th-page-rule-owner', getScriptId());
      wrappers.set(wrapper, { html: wrapper.innerHTML, text: wrapper.textContent }); fragment.append(wrapper);
      offset = match.end;
    }
    if (!offset) return;
    if (offset < text.length) fragment.append(document.createTextNode(text.slice(offset)));
    if (node.parentElement) parents.add(node.parentElement);
    node.replaceWith(fragment);
  }
  function scan(node, parents) {
    if (!node.isConnected) return;
    if (node.nodeType === 1 && node.getAttribute('data-th-page-rule-owner') === getScriptId()) {
      if (!excluded(node.parentNode) && node.innerHTML === wrappers.get(node)?.html) return;
      const restored = restoreWrapper(node, wrappers.get(node)); wrappers.delete(node);
      if (restored) scan(restored, parents);
      return;
    }
    if (excluded(node)) {
      // Changing an area into an editor/excluded region restores only our text.
      if (node.nodeType === 1) for (const wrapper of node.querySelectorAll('[data-th-page-rule-owner]')) {
        if (wrapper.getAttribute('data-th-page-rule-owner') === getScriptId()) { restoreWrapper(wrapper, wrappers.get(wrapper)); wrappers.delete(wrapper); }
      }
      if (node.nodeType === 1) for (const flow of node.querySelectorAll('[data-th-page-rule-flow]')) {
        if (flow.getAttribute('data-th-page-rule-flow') === getScriptId()) { flow.replaceWith(...flow.childNodes); flows.delete(flow); }
      }
      return;
    }
    if (node.nodeType === 3) { replaceText(node, parents); return; }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1 && node.getAttribute('data-th-page-rule-flow') === getScriptId()) flows.add(node);
    if (node.shadowRoot) addContext(node.shadowRoot);
    if (node.tagName === 'IFRAME') discoverFrame(node);
    for (const child of Array.from(node.childNodes)) scan(child, parents);
  }
  function prune() {
    const documentFrames = new Map(), activeDocuments = new Map([[doc, true]]);
    for (const context of contexts.values()) if (context.frame) documentFrames.set(context.document, context.frame);
    const documentAlive = document => {
      if (activeDocuments.has(document)) return activeDocuments.get(document);
      activeDocuments.set(document, false);
      const frame = documentFrames.get(document);
      const active = Boolean(frame?.isConnected && frame.contentDocument === document &&
        !excluded(frame) && documentAlive(frame.ownerDocument));
      activeDocuments.set(document, active); return active;
    };
    for (const [root, context] of contexts) if (!alive(context, documentAlive)) {
      context.observer.disconnect(); contexts.delete(root);
      for (const [wrapper, rendered] of wrappers) if (root.contains(wrapper)) {
        restoreWrapper(wrapper, rendered); wrappers.delete(wrapper);
      }
      for (const flow of flows) if (root.contains(flow)) { flow.replaceWith(...flow.childNodes); flows.delete(flow); }
      if (![...contexts.values()].some(other => other.document === context.document)) {
        context.document.removeEventListener('pointerdown', discoverOnInteraction, true);
        context.document.removeEventListener('focusin', discoverOnInteraction, true);
      }
    }
    for (const [frame, load] of frames) if (!frame.isConnected || excluded(frame) || !documentAlive(frame.ownerDocument)) {
      frame.removeEventListener('load', load); frames.delete(frame);
    }
    for (const [wrapper, rendered] of wrappers) if (!wrapper.isConnected) { restoreWrapper(wrapper, rendered); wrappers.delete(wrapper); }
    for (const flow of flows) if (!flow.isConnected) { if (flow.parentNode) flow.replaceWith(...flow.childNodes); flows.delete(flow); }
  }
  function flush() {
    if (timer !== null) win.clearTimeout(timer); timer = null;
    if (destroyed || !matcher) return;
    for (const context of contexts.values()) collect(context, context.observer.takeRecords());
    // Mutations caused by this synchronous batch must not start another pass.
    disconnect();
    try {
      if ([...contexts.values()].some(context => context.prune)) prune();
      const parents = new Set();
      for (const context of contexts.values()) {
        const pending = Array.from(context.pending); context.pending.clear(); context.prune = false;
        const queued = new Set(pending);
        for (const node of pending) {
          let ancestor = node.parentNode, covered = false;
          while (ancestor) { if (queued.has(ancestor)) { covered = true; break; } ancestor = ancestor.parentNode; }
          if (!covered) scan(node, parents);
        }
      }
      thRepairReplacementFlow(parents);
      for (const parent of parents) for (const child of parent.children) {
        if (child.classList.contains(h)) { child.setAttribute('data-th-page-rule-flow', getScriptId()); flows.add(child); }
      }
    } finally { observe(); }
    if (timer !== null) win.clearTimeout(timer); timer = null;
  }
  function stop() {
    if (timer !== null) win.clearTimeout(timer); timer = null;
    disconnect();
    for (const context of contexts.values()) {
      context.document.removeEventListener('pointerdown', discoverOnInteraction, true);
      context.document.removeEventListener('focusin', discoverOnInteraction, true);
    }
    for (const [frame, load] of frames) frame.removeEventListener('load', load);
    restore(); contexts.clear(); frames.clear();
  }
  return {
    reapply(nextSettings = getSettings(), nextMatcher) {
      if (destroyed) return;
      stop(); settings = nextSettings;
      matcher = settings.enabled ? (nextMatcher === undefined ? be(ge(settings)) : nextMatcher) : null;
      if (matcher && doc.body) { addContext(doc.body); flush(); }
    },
    destroy() { destroyed = true; matcher = null; stop(); },
  };
}

const e = z,
  t = '#t-char-name',
  n = `#t-output-content, #t-read-content, ${t}`;
function o(e, o, a) {
  const r = a.MutationObserver,
    i = new Map(),
    s = new Map(),
    p = new Map();
  let l = !1,
    c = null;
  const d = () => {
      (null !== c && a.clearTimeout(c), (c = null));
    },
    m = (mutations) => {
      if (Array.isArray(mutations) && mutations.length && mutations.every(thRedactionOnlyMutation)) return;
      l || null !== c || (c = a.setTimeout(g, 80));
    },
    u = () => {
      (b.disconnect(), i.forEach((e) => e.disconnect()), s.forEach((e) => e.disconnect()));
    },
    f = () => {
      (p.forEach((_, t) => e.restoreElement(t)), p.clear());
    },
    g = () => {
      if (l) return;
      (d(), u());
      const a = e.prepare();
      if (null === a) return (f(), i.clear(), void s.clear());
      const c = new Set(o.querySelectorAll(n)),
        g = new Set(),
        h = new Set();
      (c.forEach((e) => {
        if (e.matches(t)) h.add(e);
        else {
          const t = e.querySelectorAll('.t-shadow-host');
          (t.forEach((e) => {
            const t = e.shadowRoot;
            t && (g.add(t), t.querySelectorAll('.t-shadow-content').forEach((e) => h.add(e)));
          }),
            0 === t.length && h.add(e));
        }
      }),
        p.forEach((_, t) => {
          h.has(t) || (e.restoreElement(t), p.delete(t));
        }),
        h.forEach((t) =>
          ((t, n) => {
            const o = p.get(t);
            (o?.rendered === t.innerHTML && o.signature === n) ||
              (e.replaceElement(t), p.set(t, { rendered: t.innerHTML, signature: n }));
          })(t, a),
        ),
        i.forEach((_, e) => {
          c.has(e) || i.delete(e);
        }),
        c.forEach((e) => {
          const t = i.get(e) ?? new r(m);
          (i.set(e, t), t.observe(e, { childList: !0, characterData: !0, subtree: !0 }));
        }),
        s.forEach((_, e) => {
          g.has(e) || s.delete(e);
        }),
        g.forEach((e) => {
          const t = s.get(e) ?? new r(m);
          (s.set(e, t), t.observe(e, { childList: !0, characterData: !0, subtree: !0 }));
        }),
        o.body && b.observe(o.body, { childList: !0, subtree: !0 }));
    },
    h = (e) => 1 === e.nodeType && (e.matches(n) || !!e.querySelector(n)),
    b = new r((e) => {
      e.some((e) => Array.from(e.addedNodes).some(h) || Array.from(e.removedNodes).some(h)) && m();
    });
  return {
    reapply: g,
    destroy: (e) => {
      l || ((l = !0), d(), u(), e ? f() : p.clear(), i.clear(), s.clear());
    },
  };
}
const a = [
    '#theater-output-frame',
    '.theater-popup iframe[data-reader-frame]',
    '#theater-reader-frame',
    '#theater-dream-review-frame',
    '#theater-dream-progress-candidate-frame',
  ].join(', '),
  r = [
    '#theater-output-text-fallback',
    '#theater-reader-text-fallback',
    '#theater-dream-review-fallback',
    '#theater-dream-progress-candidate-fallback',
    '#theater-dream-generation-text',
  ].join(', '),
  i = `${a}, ${r}`;
const s = /[A-Za-z0-9_]/,
  p = [
    {
      key: 'day',
      label: '日间模式',
      colors: {
        bgPaper: '#f7f3e8',
        bgPaperDark: '#e8e0d0',
        textMain: '#5a4a42',
        textSub: '#8c7b70',
        accentColor: '#a33e3b',
        noteBg: '#fffbf0',
        btnBg: '#e6dcc3',
        btnHover: '#d9cba8',
      },
    },
    {
      key: 'night',
      label: '夜间模式',
      colors: {
        bgPaper: '#2b2e3b',
        bgPaperDark: '#20222a',
        textMain: '#dcdde1',
        textSub: '#7f8fa6',
        accentColor: '#f1c40f',
        noteBg: '#353b48',
        btnBg: '#404b69',
        btnHover: '#4e6a85',
      },
    },
  ],
  l = '[名称替换V3.12]',
  c = 'profile-1',
  d = 'theme-1',
  m = '{{user}}',
  u = '{{char}}',
  f = 'th_user_name_replace_backup',
  g = 'TH-user-name-replace',
  h = 'TH-user-name-replace-flow',
  b = 'data-th-user-name-original',
  x = [
    '.image-tag-button',
    '.st-chatu8-image-button',
    '.st-chatu8-image-span',
    '.st-chatu8-image-container',
    '.st-chatu8-collapse-wrapper',
  ].join(', '),
  y = '.mes_text, .mes_reasoning',
  w = '.mes_text iframe, .mes_reasoning iframe',
  T = e.z.object({
    bgPaper: e.z.string().default('#f7f3e8'),
    bgPaperDark: e.z.string().default('#e8e0d0'),
    textMain: e.z.string().default('#5a4a42'),
    textSub: e.z.string().default('#8c7b70'),
    accentColor: e.z.string().default('#a33e3b'),
    noteBg: e.z.string().default('#fffbf0'),
    btnBg: e.z.string().default('#e6dcc3'),
    btnHover: e.z.string().default('#d9cba8'),
  }),
  v = e.z.object({
    message: e.z.string(),
    swipes: e.z.array(e.z.string()).optional(),
    owner: e.z
      .object({ chat_id: e.z.string(), message_id: e.z.number().int().nonnegative() })
      .optional(),
    applied_message: e.z.string().optional(),
    applied_swipes: e.z.array(e.z.string()).optional(),
    page_original: e.z.string().optional(),
    page_applied: e.z.string().optional(),
  }),
  k = e.z.object({
    enabled: e.z.boolean().default(!0),
    source: e.z.string().default(''),
    replacement_text: e.z.string().default(''),
    image_url: e.z.string().default(''),
    image_source: e.z.enum(['custom', 'char_avatar', 'user_avatar']).default('custom'),
    image_width: e.z.number().nonnegative().nullable().default(null),
    image_height: e.z.number().nonnegative().nullable().default(null),
    image_shape: e.z.enum(['original', 'circle', 'square', 'rounded']).nullable().default(null),
    image_position_x: e.z.number().min(0).max(100).default(50),
    image_position_y: e.z.number().min(0).max(100).default(50),
    image_zoom: e.z.number().min(1).max(4).default(1),
    avatar_crops: e.z.record(e.z.string(), e.z.object({
      x: e.z.number().min(0).max(100), y: e.z.number().min(0).max(100), zoom: e.z.number().min(1).max(4),
    })).optional(),
    replacement_mode: e.z.enum(['text', 'image', 'redaction']).optional(),
    blurred: e.z.boolean().default(!1),
    redaction_style: e.z.enum(['none', 'blur', 'frosted', 'block', 'lines']).optional(),
    redaction_strength: e.z.number().min(1).max(20).nullable().default(null),
  }).transform(thMigrateAvatarCrops),
  H = e.z.object({
    id: e.z.string().default(''),
    name: e.z.string().default(''),
    rules: e.z.array(k).default([]),
    binding_type: e.z.enum(['char', 'user']).nullable().default(null),
    binding_name: e.z.string().default(''),
  }),
  C = e.z.object({
    id: e.z.string().default(''),
    name: e.z.string().default(''),
    colors: T.prefault({}),
  }),
  S = e.z.object({
    version: e.z.literal(1).default(1),
    custom_enabled: e.z.boolean().default(!0),
    active_custom_profile_id: e.z.string().default(c),
    custom_profiles: e.z.array(H).min(1),
  }),
  E = e.z.object({
    version: e.z.literal(1).default(1),
    active_custom_theme_profile_id: e.z.string().default(d),
    custom_theme_profiles: e.z.array(C).min(1),
  }),
  M = e.z
    .object({
      enabled: e.z.boolean().default(!1),
      image_replace_whole_word: e.z.boolean().default(!0),
      display_replace_mode: e.z.enum(['text_only', 'image_only', 'image_and_text']).optional(),
      ui_theme: e.z.enum(['day', 'night', 'tavern', 'custom']).default('tavern'),
      custom_theme_colors: T.prefault({}),
      active_custom_theme_profile_id: e.z.string().default(d),
      custom_theme_profiles: e.z.array(C).default([]),
      custom_theme_palette_collapsed: e.z.boolean().default(!0),
      replace_message_content: e.z.boolean().default(!1),
      replace_message_header_names: e.z.boolean().default(!1),
      replace_echo_theater: e.z.boolean().default(!1),
      replace_qianye_theater: e.z.boolean().default(!1),
      rule_redaction_strength: e.z.number().min(1).max(20).default(4),
      selection_redaction_enabled: e.z.boolean().default(!0),
      selection_redaction_tool: e.z.enum(['text', 'line', 'rect']).default('text'),
      selection_redaction_style: e.z.enum(['frosted', 'block', 'blur', 'lines']).default('frosted'),
      selection_redaction_strength: e.z.number().min(1).max(20).default(8),
      selection_toolbar_collapsed: e.z.boolean().default(!1),
      selection_toolbar_x: e.z.number().min(0).max(1).nullable().default(null),
      selection_toolbar_y: e.z.number().min(0).max(1).nullable().default(null),
      user_enabled: e.z.boolean().default(!0),
      user_replacement_text: e.z.string().default('玩家'),
      user_image_url: e.z.string().default(''),
      char_enabled: e.z.boolean().default(!1),
      char_replacement_text: e.z.string().default('角色'),
      char_image_url: e.z.string().default(''),
      custom_enabled: e.z.boolean().default(!1),
      custom_rules_raw: e.z.string().default(''),
      active_custom_profile_id: e.z.string().default(c),
      custom_profiles: e.z.array(H).default([]),
      fab_pos_x: e.z.number().min(0).max(1).default(0.94),
      fab_pos_y: e.z.number().min(0).max(1).default(0.42),
      fab_layout: e.z.enum(['vertical', 'horizontal']).default('vertical'),
      fab_show_collapse_button: e.z.boolean().default(!1),
      fab_show_content_sync_button: e.z.boolean().default(!1),
      fab_collapsed: e.z.boolean().default(!1),
      fab_enabled: e.z.boolean().default(!0),
      fab_auto_show: e.z.boolean().default(!0),
      fab_compact_dock: e.z.boolean().default(!0),
      fab_expanded: e.z.boolean().default(!1),
    })
    .prefault({}),
  D = e.z.object({ user_name_replace: M }).prefault({ user_name_replace: {} }),
  N = 'repo设置',
  TH_RULE_TOGGLE_BUTTON = '替换名称开关',
  TH_SELECTION_TOGGLE_BUTTON = '划词打码开关',
  B = '替换开关',
  j = '同步替换开关',
  A = '#f59e0b';
function O(e) {
  return e.enabled && e.replace_message_content;
}
function P(e) {
  return M.parse({ ...e, enabled: !e.enabled });
}
function I(e) {
  const t = O(e);
  return M.parse({ ...e, enabled: !t || e.enabled, replace_message_content: !t });
}
function L(e, t = document) {
  const n = e.trim();
  if (/^#[0-9a-f]{3,8}$/i.test(n))
    return (function (e) {
      const t = e.replace('#', ''),
        n =
          3 === t.length
            ? t
                .split('')
                .map((e) => `${e}${e}`)
                .join('')
            : t.padEnd(6, '0'),
        o = Number.parseInt(n.slice(0, 6), 16);
      return { r: (o >> 16) & 255, g: (o >> 8) & 255, b: 255 & o };
    })(n);
  const o = n.match(
    /^rgba?\(\s*([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/i,
  );
  if (o) return { r: Number(o[1]), g: Number(o[2]), b: Number(o[3]) };
  if (!t.body) return null;
  const a = t.createElement('span');
  ((a.style.cssText = 'position:fixed;left:-9999px;visibility:hidden;pointer-events:none;'),
    (a.style.color = n),
    t.body.appendChild(a));
  try {
    const e = t.defaultView?.getComputedStyle(a).color ?? '';
    return e && e !== n ? L(e, t) : null;
  } finally {
    a.remove();
  }
}
function R(e, t, n = document) {
  const { r: o, g: a, b: r } = L(e, n) ?? { r: 0, g: 0, b: 0 };
  return `rgba(${o}, ${a}, ${r}, ${t})`;
}
function q(e) {
  if (!e) return null;
  const t = e.ownerDocument.defaultView;
  if (!t) return null;
  const n = t.getComputedStyle(e).color;
  return (function (e) {
    const t = e.trim().toLowerCase();
    return (
      Boolean(t) &&
      'transparent' !== t &&
      !/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\)$/.test(t)
    );
  })(n)
    ? n
    : null;
}
function W(e, t = document) {
  const { r: n, g: o, b: a } = L(e, t) ?? { r: 0, g: 0, b: 0 };
  return (299 * n + 587 * o + 114 * a) / 1e3 >= 145 ? '#1d212d' : '#fffaf3';
}
function U(e) {
  return {
    ...e,
    lineColor: R(e.textMain, 0.2),
    shadowColor: R(e.bgPaperDark, 0.32),
    pinColor: e.accentColor,
    saveText: W(e.accentColor),
  };
}
function J(e, t, n = document) {
  return 'tavern' === e
    ? (function (e) {
        const t = p[0].colors,
          n = (e, t) => `var(${e}, ${t})`,
          o = n('--SmartThemeQuoteColor', t.accentColor);
        return {
          bgPaper: n('--SmartThemeBlurTintColor', t.bgPaper),
          bgPaperDark: n('--SmartThemeChatTintColor', t.bgPaperDark),
          textMain: n('--SmartThemeBodyColor', t.textMain),
          textSub: n('--SmartThemeEmColor', t.textSub),
          accentColor: o,
          lineColor: n('--SmartThemeBorderColor', R(t.textMain, 0.2)),
          shadowColor: n('--SmartThemeShadowColor', R(t.bgPaperDark, 0.32)),
          noteBg: n('--SmartThemeBotMesBlurTintColor', t.noteBg),
          btnBg: n('--SmartThemeUserMesBlurTintColor', t.btnBg),
          btnHover: n('--SmartThemeBlurTintColor', t.btnHover),
          pinColor: o,
          saveText: W(o, e),
        };
      })(n)
    : U('custom' === e ? T.parse(t ?? {}) : ((o = e), p.find((e) => e.key === o) ?? p[0]).colors);
  var o;
}
function F(e) {
  return e.display_replace_mode ?? (e.image_replace_whole_word ? 'image_only' : 'image_and_text');
}
function G(e) {
  return e.fab_enabled ?? e.fab_auto_show;
}
function V(e, t = document) {
  return J(
    e.ui_theme,
    (function (e) {
      return (function (e) {
        const t = re(e.custom_theme_profiles, e.custom_theme_colors);
        return t.find((t) => t.id === e.active_custom_theme_profile_id) ?? t[0];
      })(e).colors;
    })(e),
    t,
  );
}
function X() {
  return (SillyTavern.name1 ?? '').trim();
}
function Y() {
  return (SillyTavern.name2 ?? '').trim();
}
function Q(e) {
  return e.trim();
}
function Z(e, t, n) {
  return Math.max(t, Math.min(n, e));
}
function K(e) {
  return void 0 !== e && s.test(e);
}
function ee(e, t, n, o) {
  const a = n > 0 ? e[n - 1] : void 0,
    r = o < e.length ? e[o] : void 0;
  return ((i = t), !s.test(i) || (!K(a) && !K(r)));
  var i;
}
function te(e, t, n) {
  t.regex.lastIndex = n;
  let match;
  while ((match = t.regex.exec(e))) {
    const o = match.index;
    // Alternation already selects the longest matching token. Only boundary
    // rejection needs the shorter-token fallback used by the original matcher.
    const token = match[0], rule = t.map.get(token);
    if (rule && ee(e, token, o, o + token.length)) return { token, rule, start: o, end: o + token.length };
    for (const n of t.tokens) {
      if (n.length >= token.length) continue;
      if (!e.startsWith(n, o)) continue;
      const a = o + n.length;
      if (!ee(e, n, o, a)) continue;
      const r = t.map.get(n);
      if (r) return { token: n, rule: r, start: o, end: a };
    }
    t.regex.lastIndex = o + 1;
  }
  return null;
}
function ne() {
  return `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
function oe() {
  return `theme-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
const TH_IMAGE_DEFAULT_SIZE = 25;
function thImageDimension(value) {
  const size = Number(value);
  return Number.isFinite(size) && size > 0 ? size : null;
}
function thRuleImageShape(rule) {
  if (rule.image_shape == null && thRuleImageSource(rule) !== 'custom') return 'square';
  return rule.image_shape ?? (thImageDimension(rule.image_width) !== null || thImageDimension(rule.image_height) !== null ? 'original' : 'circle');
}
function thImageCropValue(value, fallback, min, max) {
  const number = value == null || value === '' ? fallback : Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}
function thStoredImageCrop(rule) {
  return {
    x: thImageCropValue(rule.image_position_x, 50, 0, 100),
    y: thImageCropValue(rule.image_position_y, 50, 0, 100),
    zoom: thImageCropValue(rule.image_zoom, 1, 1, 4),
  };
}
function thAvatarCropKey(rule, avatars = null, source = null) {
  const kind = thRuleImageSource(rule);
  if (kind === 'custom') return '';
  const url = source ?? thRuleImageUrl(rule, avatars);
  if (!url) return '';
  try { return kind + ':' + new URL(url).pathname; } catch { return ''; }
}
function thMigrateAvatarCrops(rule) {
  if (rule.avatar_crops !== undefined) return rule;
  const crop = thStoredImageCrop(rule), crops = {};
  if (thRuleImageSource(rule) !== 'custom' && (crop.x !== 50 || crop.y !== 50 || crop.zoom !== 1)) {
    const key = thAvatarCropKey(rule);
    if (key) crops[key] = crop;
  }
  return { ...rule, avatar_crops: crops };
}
function thRuleImageCrop(rule, avatars = null, source = null) {
  if (thRuleImageSource(rule) === 'custom') return thStoredImageCrop(rule);
  const crop = rule.avatar_crops?.[thAvatarCropKey(rule, avatars, source)];
  return crop ? { ...crop } : { x: 50, y: 50, zoom: 1 };
}
function thSetRuleImageCrop(rule, crop, avatars = null) {
  const value = { x: thImageCropValue(crop.x, 50, 0, 100), y: thImageCropValue(crop.y, 50, 0, 100), zoom: thImageCropValue(crop.zoom, 1, 1, 4) };
  const current = thRuleImageCrop(rule, avatars);
  if (current.x === value.x && current.y === value.y && current.zoom === value.zoom) return;
  if (thRuleImageSource(rule) === 'custom') {
    rule.image_position_x = value.x; rule.image_position_y = value.y; rule.image_zoom = value.zoom;
  } else {
    const key = thAvatarCropKey(rule, avatars);
    if (key) rule.avatar_crops = { ...rule.avatar_crops, [key]: value };
  }
}
function thRuleImageSource(rule) {
  return ['char_avatar', 'user_avatar'].includes(rule.image_source) ? rule.image_source : 'custom';
}
function thCurrentAvatarUrl(source) {
  try {
    // The helper exposes a fresh context; the storage context is a startup snapshot.
    const context = typeof SillyTavern.getContext === 'function' ? SillyTavern.getContext() : SillyTavern;
    const doc = thUiDocument(), base = new URL('/', doc.location.href);
    let file, folder;
    if (source === 'char_avatar') {
      const character = context.characterId != null && context.characters?.[context.characterId];
      if (!character) return '';
      file = character.avatar; folder = 'characters';
      if (!file || file === 'none') return new URL('img/ai4.png', base).href;
    } else {
      file = context.userAvatar ?? context.user_avatar;
      if (!file && typeof context.substituteParams === 'function') {
        const path = context.substituteParams('{{userAvatarPath}}');
        const match = typeof path === 'string' && path.match(/^(?:\.\/|\/)?User Avatars\/(.+)$/);
        if (match) file = match[1];
      }
      file ||= doc.querySelector('#user_avatar_block .avatar-container.selected')?.getAttribute('data-avatar-id');
      if (!file) return '';
      folder = 'User Avatars';
    }
    return new URL(`${folder}/${encodeURIComponent(file)}`, base).href;
  } catch { return ''; }
}
function thRuleImageUrl(rule, avatars = null) {
  const source = thRuleImageSource(rule);
  if (source === 'custom') return Q(rule.image_url ?? '');
  if (avatars?.has(source)) return avatars.get(source);
  const url = thCurrentAvatarUrl(source);
  avatars?.set(source, url);
  return url;
}
const thAvatarChangeListeners = new Set();
function thNotifyAvatarChange(avatars) { for (const listener of thAvatarChangeListeners) listener(avatars); }
function ae(e) {
  const crop = thStoredImageCrop(e);
  return {
    enabled: e.enabled ?? !0,
    source: String(e.source ?? ''),
    replacement_text: String(e.replacement_text ?? ''),
    image_url: Q(String(e.image_url ?? '')),
    image_source: thRuleImageSource(e),
    image_width: thImageDimension(e.image_width),
    image_height: thImageDimension(e.image_height),
    image_shape: e.image_shape ?? null,
    image_position_x: crop.x,
    image_position_y: crop.y,
    image_zoom: crop.zoom,
    avatar_crops: e.avatar_crops ?? {},
    replacement_mode: e.replacement_mode,
    blurred: Boolean(e.blurred),
    redaction_style: e.redaction_style,
    redaction_strength: e.redaction_strength ?? null,
  };
}
function re(e, t) {
  const n = new Set(),
    o = e.map((e, t) =>
      (function (e, t, n) {
        const o = C.parse(e);
        let a = o.id.trim() || (0 === t ? d : oe());
        return (
          n.has(a) && (a = oe()),
          n.add(a),
          { id: a, name: o.name.trim() || `配色${t + 1}`, colors: T.parse(o.colors) }
        );
      })(e, t, n),
    );
  return o.length > 0 ? o : [{ id: d, name: '配色1', colors: T.parse(t ?? {}) }];
}
function ie(e) {
  const t = String(e ?? '')
    .split(/[\n,，、;；/]+/g)
    .map((e) => e.trim())
    .filter(Boolean);
  return Array.from(new Set(t));
}
function se() {
  return [
    { enabled: !0, source: m, replacement_text: 'user', image_url: '', blurred: !1 },
    { enabled: !0, source: u, replacement_text: 'char', image_url: '', blurred: !1 },
  ];
}
function pe(e) {
  const t = e.map(ae);
  return [
    ...t.filter((e) => e.source.trim() === m),
    ...t.filter((e) => e.source.trim() === u),
    ...t.filter((e) => {
      const t = e.source.trim();
      return t !== m && t !== u;
    }),
  ];
}
function le(e, t) {
  const n = (function (e) {
    const t = [];
    return (
      e.user_enabled &&
        t.push({
          enabled: !0,
          source: m,
          replacement_text: e.user_replacement_text.trim(),
          image_url: Q(e.user_image_url),
          blurred: !1,
        }),
      e.char_enabled &&
        t.push({
          enabled: !0,
          source: u,
          replacement_text: e.char_replacement_text.trim(),
          image_url: Q(e.char_image_url),
          blurred: !1,
        }),
      t
    );
  })(e);
  return 0 === n.length
    ? t
    : t.map((e) => {
        const t = n.filter(
          (t) =>
            !(function (e, t) {
              return e.rules.some((e) => e.source.trim() === t);
            })(e, t.source),
        );
        return { ...e, rules: pe(t.length > 0 ? [...t, ...e.rules] : e.rules) };
      });
}
function ce(e, t) {
  const n = [],
    o = new Set();
  if (
    (e.forEach((e, t) => {
      const a = H.parse(e);
      let r = a.id.trim() || (0 === t ? c : ne());
      (o.has(r) && (r = ne()),
        o.add(r),
        n.push({
          id: r,
          name: a.name.trim() || `配置${t + 1}`,
          rules: pe(a.rules),
          binding_type: a.binding_type,
          binding_name: a.binding_name.trim(),
        }));
    }),
    n.length > 0)
  )
    return n;
  const a = (function (e) {
    const t = e.split(/\r?\n/),
      n = [];
    for (const e of t) {
      const t = e.trim();
      if (!t || t.startsWith('#')) continue;
      const o = t.indexOf('=>');
      if (o < 0) continue;
      const a = t.slice(0, o).trim(),
        r = t.slice(o + 2).trim();
      if (!a) continue;
      const [i, s] = r.includes('|')
        ? (() => {
            const [e, t] = r.split('|', 2);
            return [(e ?? '').trim(), Q(t ?? '')];
          })()
        : [r.trim(), ''];
      n.push({ enabled: !0, source: a, replacement_text: i, image_url: s, blurred: !1 });
    }
    return n;
  })(t);
  return [
    { id: c, name: '配置1', rules: a.length > 0 ? a : se(), binding_type: null, binding_name: '' },
  ];
}
function de(e) {
  return le(e, ce(e.custom_profiles, e.custom_rules_raw));
}
let thManualProfileId = null;
let thProfileContextVersion = 0;
function thGetManualProfile() { return thManualProfileId; }
function thGetProfileContextVersion() { return thProfileContextVersion; }
function thSetManualProfile(id) {
  const previous = thManualProfileId;
  thManualProfileId = id ?? null;
  return previous;
}
function me(e) {
  const t = de(e),
    n = Y(),
    o = X(),
    a =
      (n ? t.find((e) => 'char' === e.binding_type && e.binding_name === n) : void 0) ??
      (o ? t.find((e) => 'user' === e.binding_type && e.binding_name === o) : void 0);
  return t.find(profile => profile.id === thManualProfileId) || a || (t.find((t) => t.id === e.active_custom_profile_id) ?? t[0]);
}
function ue(e) {
  const t = de(e),
    n = t.find((t) => t.id === e.active_custom_profile_id) ?? t[0];
  return S.parse({
    version: 1,
    custom_enabled: e.custom_enabled,
    active_custom_profile_id: n.id,
    custom_profiles: t,
  });
}
function fe(e) {
  const t = e.trim();
  return t === m ? X() : t === u ? Y() : t;
}
function thRuleReplacementMode(rule) {
  if (['text', 'image', 'redaction'].includes(rule.replacement_mode)) return rule.replacement_mode;
  if (thRuleRedactionStyle(rule) !== 'none') return 'redaction';
  return thRuleImageSource(rule) !== 'custom' || Q(rule.image_url) ? 'image' : 'text';
}
function thEffectiveRule(rule, avatars = null) {
  if (rule.replacement_mode === 'text') return { ...rule, image_url: '', image_source: 'custom', blurred: false, redaction_style: 'none' };
  if (rule.replacement_mode === 'image') {
    const source = thRuleImageUrl(rule, avatars), crop = thRuleImageCrop(rule, avatars, source);
    return { ...rule, ...(thRuleImageSource(rule) !== 'custom' ? { image_shape: thRuleImageShape(rule) } : {}), image_url: source, image_source: 'custom', image_position_x: crop.x, image_position_y: crop.y, image_zoom: crop.zoom, replacement_text: '', blurred: false, redaction_style: 'none' };
  }
  if (rule.replacement_mode === 'redaction') {
    const effect = thRuleRedactionStyle(rule);
    return { ...rule, replacement_text: '', image_url: '', image_source: 'custom', blurred: true, redaction_style: effect === 'none' ? 'blur' : effect };
  }
  if (thRuleImageSource(rule) !== 'custom') {
    const source = thRuleImageUrl(rule, avatars), crop = thRuleImageCrop(rule, avatars, source);
    return { ...rule, image_shape: thRuleImageShape(rule), image_url: source, image_source: 'custom', image_position_x: crop.x, image_position_y: crop.y, image_zoom: crop.zoom };
  }
  return rule;
}
function ge(e) {
  const t = [], avatars = new Map();
  for (const n of (function (e) {
    return me(e).rules;
  })(e).filter((e) => e.enabled)) {
    const rule = thEffectiveRule(n, avatars);
    if (rule.replacement_mode === 'image' && !Q(rule.image_url)) continue;
    for (const e of ie(rule.source)) t.push({ ...rule, source: fe(e) });
  }
  return t.filter((e) => e.source.trim().length > 0);
}
function he(e) {
  return be(ge(e).filter((e) => e.replacement_text.trim().length > 0 || !Q(e.image_url)));
}
function be(e) {
  if (0 === e.length) return null;
  const t = new Map();
  for (const n of e) t.set(n.source, n);
  const n = Array.from(t.keys()).sort((e, t) => t.length - e.length);
  if (0 === n.length) return null;
  const o = n.map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return { regex: new RegExp(o, 'g'), map: t, tokens: n };
}
function xe(e) {
  const rule = thEffectiveRule(e);
  return thRuleRedactionStyle(rule) !== 'none' && !rule.replacement_text.trim() && !Q(rule.image_url);
}
function _e(e, t) {
  if (!t || !e) return e;
  let n = 0,
    o = !1,
    a = '';
  for (;;) {
    const r = te(e, t, n);
    if (!r) break;
    const i = xe(r.rule) ? e.slice(r.start, r.end) : r.rule.replacement_text.trim();
    ((a += e.slice(n, r.start)), (a += i), (n = r.end), (o = !0));
  }
  return o ? a + e.slice(n) : e;
}
function ye(e, t) {
  Object.entries(t).forEach(([t, n]) => {
    e.style.setProperty(t, n, 'important');
  });
}
function we(e, t, n, rule = {}) {
  const a = e.createElement('img');
  const width = thImageDimension(rule.image_width), height = thImageDimension(rule.image_height);
  const shape = thRuleImageShape(rule), original = shape === 'original';
  const side = Math.max(width ?? 0, height ?? 0) || TH_IMAGE_DEFAULT_SIZE;
  const crop = thRuleImageCrop(rule), position = `${crop.x}% ${crop.y}%`;
  return (
    (a.src = t),
    (a.alt = n),
    (a.title = n),
    ye(a, {
      display: 'inline-block',
      width: (original ? width ?? TH_IMAGE_DEFAULT_SIZE : side) + 'px',
      height: original ? (height ?? TH_IMAGE_DEFAULT_SIZE) + 'px' : 'auto',
      'aspect-ratio': original ? 'auto' : '1 / 1',
      'min-width': '0',
      'min-height': '0',
      'max-width': 'calc(100% - 4px)',
      'max-height': 'none',
      'object-fit': original ? 'contain' : 'cover',
      'object-position': position,
      'border-radius': shape === 'circle' ? '50%' : shape === 'rounded' ? '18%' : '0',
      'vertical-align': 'text-bottom',
      float: 'none',
      position: 'static',
      margin: '0',
      'margin-left': '2px',
      'margin-right': '2px',
      padding: '0',
      border: '0',
      transform: 'none',
      translate: 'none',
      rotate: 'none',
      scale: 'none',
      'box-sizing': 'border-box',
    }),
    crop.zoom === 1 ? a : (() => {
      const frame = e.createElement('span'); frame.className = 'th-image-frame';
      frame.style.cssText = a.style.cssText;
      ye(frame, { position: 'relative', overflow: 'hidden', 'line-height': '0' });
      ye(a, { display: 'block', position: 'absolute', inset: '0', width: '100%', height: '100%',
        margin: '0', 'max-width': 'none', 'border-radius': '0', transform: `scale(${crop.zoom})`, 'transform-origin': position });
      frame.append(a); return frame;
    })()
  );
}
function Te(e) {
  const t =
      /<code>([\s\S]*?)<\/code>|`([^`\r\n]+)`|\*\*\*([^*\r\n]+)\*\*\*|\*\*([^*\r\n]+)\*\*|\*([^*\r\n]+)\*/gi,
    n = [];
  let o = 0;
  for (const a of e.matchAll(t)) {
    const t = a.index;
    (t > o && n.push({ text: e.slice(o, t), style: 'plain' }),
      void 0 !== a[1]
        ? n.push({ text: a[1], style: 'code' })
        : void 0 !== a[2]
          ? n.push({ text: a[2], style: 'code' })
          : void 0 !== a[3]
            ? n.push({ text: a[3], style: 'bold_italic' })
            : void 0 !== a[4]
              ? n.push({ text: a[4], style: 'bold' })
              : void 0 !== a[5] && n.push({ text: a[5], style: 'italic' }),
      (o = t + a[0].length));
  }
  return (o < e.length && n.push({ text: e.slice(o), style: 'plain' }), n);
}
function ve(e, t, n) {
  for (const o of Te(t)) {
    if (!o.text) continue;
    if ('plain' === o.style) {
      e.appendChild(n.createTextNode(o.text));
      continue;
    }
    if ('code' === o.style) {
      const t = n.createElement('code');
      ((t.textContent = o.text),
        ye(t, {
          display: 'inline-block',
          padding: '0.08em 0.36em',
          border: '1px solid color-mix(in srgb, currentColor 24%, transparent)',
          'border-radius': '0.4em',
          background: 'color-mix(in srgb, currentColor 8%, transparent)',
          color: 'inherit',
          'font-family': 'inherit',
          'font-size': 'inherit',
          'font-style': 'inherit',
          'font-weight': 'inherit',
          'letter-spacing': 'inherit',
          'line-height': '1.25',
          'vertical-align': 'baseline',
          'white-space': 'nowrap',
        }),
        e.appendChild(t));
      continue;
    }
    const t = n.createElement('span');
    ((t.textContent = o.text),
      ('bold' !== o.style && 'bold_italic' !== o.style) ||
        t.style.setProperty('font-weight', '700', 'important'),
      ('italic' !== o.style && 'bold_italic' !== o.style) ||
        t.style.setProperty('font-style', 'italic', 'important'),
      e.appendChild(t));
  }
}
function $e(e, t, n, o = document) {
  if (!thReplacementTemplates || thRuleRedactionStyle(thEffectiveRule(t)) === 'lines') return thBuildReplacement(e, t, n, o);
  let settings = thReplacementTemplates.get(o);
  if (!settings) thReplacementTemplates.set(o, settings = new WeakMap());
  let rules = settings.get(n);
  if (!rules) settings.set(n, rules = new WeakMap());
  let texts = rules.get(t);
  if (!texts) rules.set(t, texts = new Map());
  const template = texts.get(e);
  if (template) return template.cloneNode(true);
  const rendered = thBuildReplacement(e, t, n, o);
  texts.set(e, rendered.cloneNode(true));
  return rendered;
}
function thBuildReplacement(e, t, n, o = document) {
  t = thEffectiveRule(t);
  const a = $(o.createElement('span')).addClass(g).attr(b, e);
  ye(a[0], {
    display: 'inline',
    width: 'auto',
    height: 'auto',
    'min-width': '0',
    'max-width': 'none',
    margin: '0',
    padding: '0',
    border: '0',
    float: 'none',
    position: 'static',
    'vertical-align': 'baseline',
    'white-space': 'nowrap',
    'word-break': 'keep-all',
    'overflow-wrap': 'normal',
    'text-indent': '0',
    'line-height': 'inherit',
    'font-family': 'inherit',
    'font-size': 'inherit',
    'font-style': 'inherit',
    'font-weight': 'inherit',
    'letter-spacing': 'inherit',
    color: 'inherit',
    'box-sizing': 'border-box',
  });
  const finish = () => { thApplyRuleRedaction(a[0], t, n); return a[0]; };
  if (t.replacement_mode === 'image' && !Q(t.image_url)) {
    a.append(o.createTextNode(e)); return finish();
  }
  const r = t.replacement_text.trim(),
    i = Te(r)
      .map((e) => e.text)
      .join('');
  const s = Q(t.image_url),
    p = F(n),
    l = Boolean(s),
    c = Boolean(r),
    d = l && (!c || 'text_only' !== p),
    m = c && (!l || 'image_only' !== p);
  if (d && (thImageDimension(t.image_width) !== null || thImageDimension(t.image_height) !== null || t.image_shape !== null && t.image_shape !== undefined)) {
    ye(a[0], { display: 'inline-block', 'max-width': '100%', 'white-space': 'normal', 'word-break': 'normal' });
  }
  if (d) {
    const image = we(o, s, i || e || 'replaced', t);
    if (!m) return (a.append(image), finish());
    a.append(image);
  }
  if (m) ve(a[0], r, o);
  else if (l || c) {
    if (!d)
      if (c) ve(a[0], r, o);
      else if (l) {
        a.append(we(o, s, i || e || 'replaced', t));
      }
  } else thRuleRedactionStyle(t) !== 'none' && a.append(o.createTextNode(e));
  return finish();
}
function ke(e, t) {
  return (!e && !t) || (!(!e || !t) && e.length === t.length && e.every((e, n) => e === t[n]));
}
function He(e) {
  if (!e) return [];
  const t = new Set();
  Object.prototype.hasOwnProperty.call(e, f) && t.add(f);
  for (const n of Object.keys(e)) n.startsWith('th_user_name_replace_backup_') && t.add(n);
  return Array.from(t);
}
function Ce(e) {
  return He(e).length > 0;
}
function Se(e) {
  for (const t of He(e)) {
    const n = v.safeParse(e?.[t]);
    if (n.success) return n.data;
  }
  return null;
}
function Ee(e, t) {
  const n = { ...(e ?? {}) };
  for (const e of He(n)) delete n[e];
  return (t && (n[f] = t), n);
}
function ze(e) {
  return Number.isInteger(e) && Number(e) >= 0;
}
function Me(e) {
  e.find(`.${g}`).each((e, t) => {
      const n = t.getAttribute(b) ?? t.textContent ?? '';
      t.replaceWith(t.ownerDocument.createTextNode(n));
    });
  e.find(`.${h}`)
    .get()
    .reverse()
    .forEach((e) => {
      e.replaceWith(...Array.from(e.childNodes));
    });
}
function De(e, t) {
  let n = null;
  const o = (t) => {
    const o = e();
    if (!o.enabled || o.replace_message_content) return;
    const a = t.target;
    if (a?.nodeType !== Node.ELEMENT_NODE) return;
    const r = a.closest('.code-copy'),
      i = r?.closest('pre > code');
    r &&
      i?.closest('#chat > .mes') &&
      i.closest(y) &&
      i.querySelector(`.${g}`) &&
      (t.preventDefault(),
      t.stopImmediatePropagation(),
      'click' === t.type &&
      n?.button === r &&
      t.timeStamp - n.timestamp >= 0 &&
      t.timeStamp - n.timestamp < 1e3
        ? (n = null)
        : ((n = 'pointerup' === t.type ? { button: r, timestamp: t.timeStamp } : null),
          (async () => {
            try {
              (await builtin.copyText(
                (function (e) {
                  const t = e.cloneNode(!0);
                  return (
                    Me($(t)),
                    t.querySelectorAll('.code-copy').forEach((e) => e.remove()),
                    t.textContent ?? ''
                  );
                })(i),
              ),
                toastr.info('已复制原文', '', { timeOut: 2e3 }));
            } catch (e) {
              console.error(`${l} 复制代码块原文失败`, e);
            }
          })()));
  };
  return (
    t.addEventListener('pointerup', o, !0),
    t.addEventListener('click', o, !0),
    () => {
      (t.removeEventListener('pointerup', o, !0),
        t.removeEventListener('click', o, !0),
        (n = null));
    }
  );
}
function Ne(e) {
  return (
    'IMG' === e.tagName &&
    !e.hasAttribute('src') &&
    !e.hasAttribute('srcset') &&
    !e.hasAttribute('data-link') &&
    0 === e.attributes.length
  );
}
function Be(e) {
  const t = e.closest('code');
  if (!t) return !1;
  if (t.classList.contains('custom-html')) return !0;
  const n = t.closest('pre');
  return (
    !!n &&
    (!(
      !n.parentElement?.classList.contains('TH-render') || !n.parentElement.querySelector('iframe')
    ) ||
      /html>|<head>|<body/i.test(n.textContent ?? ''))
  );
}
function je(e, t) {
  const n = e.parentElement;
  return (
    !n ||
    !!Be(n) ||
    !!n.closest(`textarea, script, style, .${g}, ${x}`) ||
    (function (e, t) {
      let n = e;
      for (; n && t.contains(n); ) {
        if (Array.from(n.children).some(Ne) && /image\s*###/i.test(n.textContent ?? '')) return !0;
        if (n === t) break;
        n = n.parentElement;
      }
      return !1;
    })(n, t)
  );
}
function Ae(e, t, n) {
  e.querySelectorAll('code').forEach((e) => {
    !(function (e, t, n) {
      if (Be(e)) return;
      t.regex.lastIndex = 0;
      if (!t.regex.test(e.textContent ?? '')) return;
      const o = e.ownerDocument.createTreeWalker(e, NodeFilter.SHOW_TEXT),
        a = [];
      let r = '';
      for (; o.nextNode(); ) {
        const t = o.currentNode;
        if (je(t, e)) continue;
        const n = t.nodeValue ?? '';
        if (!n) continue;
        const i = r.length;
        ((r += n), a.push({ node: t, start: i, end: r.length }));
      }
      if (!r || 0 === a.length) return;
      const i = [];
      let s = 0;
      for (;;) {
        const e = te(r, t, s);
        if (!e) break;
        (i.push(e), (s = e.end));
      }
      i.reverse().forEach((t) => {
        const o = a.find((e) => t.start >= e.start && t.start < e.end),
          r = a.find((e) => t.end > e.start && t.end <= e.end);
        if (!(o && r && o.node.isConnected && r.node.isConnected)) return;
        const i = e.ownerDocument.createRange();
        (i.setStart(o.node, t.start - o.start),
          i.setEnd(r.node, t.end - r.start),
          i.deleteContents(),
          i.insertNode($e(t.token, t.rule, n, e.ownerDocument)),
          i.detach());
      });
    })(e, t, n);
  });
  const o = e.ownerDocument.createTreeWalker(e, NodeFilter.SHOW_TEXT),
    a = [];
  for (; o.nextNode(); ) {
    const node = o.currentNode;
    t.regex.lastIndex = 0;
    if (t.regex.test(node.nodeValue ?? '') && !je(node, e)) a.push(node);
  }
  for (const o of a) {
    const a = o.nodeValue ?? '';
    if (!a) continue;
    let r = 0,
      i = !1;
    const s = e.ownerDocument,
      p = s.createDocumentFragment();
    for (;;) {
      const e = te(a, t, r);
      if (!e) break;
      (e.start > r && p.appendChild(s.createTextNode(a.slice(r, e.start))),
        p.appendChild($e(e.token, e.rule, n, s)),
        (r = e.end),
        (i = !0));
    }
    i &&
      (r < a.length && p.appendChild(s.createTextNode(a.slice(r))),
      o.parentNode?.replaceChild(p, o));
  }
}
let thReplacementFlowBatch = null, thReplacementTemplates = null;
function thRepairReplacementFlow(parents) {
  const candidates = [];
  for (const parent of parents) {
    if (!parent.isConnected || parent.classList.contains(h)) continue;
    const win = parent.ownerDocument.defaultView;
    if (!win) continue;
    const children = Array.from(parent.childNodes);
    if (!children.some(node => node.nodeType === Node.TEXT_NODE && Boolean(node.nodeValue?.trim())) ||
      !children.every(node => node.nodeType === Node.TEXT_NODE || (node instanceof win.HTMLElement && (node.classList.contains(g) || node.tagName === 'BR')))) continue;
    const style = win.getComputedStyle(parent);
    if (!['flex', 'inline-flex'].includes(style.display) || style.flexWrap !== 'nowrap') continue;
    candidates.push({ parent, children, whiteSpace: style.whiteSpace, wordBreak: style.wordBreak, overflowWrap: style.overflowWrap });
  }
  for (const { parent, children, whiteSpace, wordBreak, overflowWrap } of candidates) {
    const flow = parent.ownerDocument.createElement('span'); flow.className = h;
    ye(flow, {
      display: 'block', width: 'auto', 'min-width': '0', 'max-width': '100%', flex: '1 1 auto',
      margin: '0', padding: '0', border: '0', 'white-space': whiteSpace, 'word-break': wordBreak,
      'overflow-wrap': overflowWrap, 'line-height': 'inherit', 'font-family': 'inherit',
      'font-size': 'inherit', 'font-style': 'inherit', 'font-weight': 'inherit',
      'letter-spacing': 'inherit', color: 'inherit', 'text-align': 'inherit', 'box-sizing': 'border-box',
    });
    flow.append(...children); parent.append(flow);
  }
}
function thBatchDisplayReplacements(apply) {
  if (thReplacementFlowBatch) return apply();
  const parents = new Set(); thReplacementFlowBatch = parents; thReplacementTemplates = new WeakMap();
  try { return apply(); }
  finally { thReplacementFlowBatch = null; thReplacementTemplates = null; thRepairReplacementFlow(parents); }
}
function Oe(e, t, n) {
  Me(e);
  if (!n.enabled || !t || !e[0]) return;
  t.regex.lastIndex = 0;
  if (!t.regex.test(e[0].textContent ?? '')) return;
  Ae(e[0], t, n);
  const parents = thReplacementFlowBatch ?? new Set();
  for (const replacement of e[0].querySelectorAll(`.${g}`)) if (replacement.parentElement) parents.add(replacement.parentElement);
  if (!thReplacementFlowBatch) thRepairReplacementFlow(parents);
}
const Pe = new Map();
function Ie(e, t = !1) {
  const n = Pe.get(e);
  n &&
    (n.observer.disconnect(),
    null !== n.timer && window.clearTimeout(n.timer),
    t && n.ownerDocument.body && Me($(n.ownerDocument.body)),
    Pe.delete(e));
}
function Le(e, t, n) {
  try {
    if (!n.enabled || !t) return void Ie(e, !0);
    const o = e.contentDocument,
      a = o?.body;
    if (!o || !a) return;
    let r = Pe.get(e);
    if ((r && r.ownerDocument !== o && (Ie(e), (r = void 0)), !r)) {
      const a = e.contentWindow?.MutationObserver;
      if (!a) return;
      const i = { ownerDocument: o, observer: null, timer: null, matcher: t, settings: n };
      ((i.observer = new a((mutations) => {
        if (mutations.every(thRedactionOnlyMutation)) return;
        null === i.timer &&
          (i.timer = window.setTimeout(() => {
            ((i.timer = null), Le(e, i.matcher, i.settings));
          }, 0));
      })),
        (r = i),
        Pe.set(e, r));
    }
    ((r.matcher = t),
      (r.settings = n),
      r.observer.disconnect(),
      null !== r.timer && (window.clearTimeout(r.timer), (r.timer = null)),
      Oe($(a), t, n),
      r.observer.observe(a, { childList: !0, characterData: !0, subtree: !0 }));
  } catch {}
}
function Re() {
  for (const e of Pe.keys()) e.isConnected || Ie(e);
}
function qe(e, t, n) {
  Re();
  const o = `.TH_user_name_replace_nested_iframe_${getScriptId()}`;
  e.find(w).each((e, a) => {
    ($(a)
      .off(`load${o}`)
      .on(`load${o}`, () => {
        (Ie(a), Le(a, t, n));
      }),
      Le(a, t, n));
  });
}
function We(e, t, n) {
  (e.find('.name_text').each((e, o) => {
    n.replace_message_header_names ? Oe($(o), t, n) : Me($(o));
  }),
    e.find(y).each((e, o) => {
      Oe($(o), t, n);
    }),
    qe(e, t, n));
}
function Ue(e, t) {
  if (!ze(e)) return;
  const n = $(`#chat > .mes[mesid='${e}']`);
  if (0 === n.length) return;
  We(n, be(ge(t)), t);
}
function Je(e) {
  const t = getChatMessages(e)[0];
  if (!t) return null;
  const n = (() => {
    try {
      return getChatMessages(e, { include_swipes: !0 })[0] ?? null;
    } catch {
      return null;
    }
  })();
  return {
    message: t,
    swiped: n,
    backup: Se(t.data),
    hasStoredBackup: Ce(t.data) || !!n?.swipes_data.some(Ce),
  };
}
function Fe() {
  try {
    const e = getChatMessages('0-{{lastMessageId}}'),
      t = new Map(
        getChatMessages('0-{{lastMessageId}}', { include_swipes: !0 }).map((e) => [
          e.message_id,
          e,
        ]),
      );
    return e.map((e) => {
      const n = t.get(e.message_id) ?? null;
      return {
        message: e,
        swiped: n,
        backup: Se(e.data),
        hasStoredBackup: Ce(e.data) || !!n?.swipes_data.some(Ce),
      };
    });
  } catch {
    return [];
  }
}
function Ge(e) {
  return 'user' !== e.message.role;
}
function Ve(e) {
  return e.hasStoredBackup ? Ze(e, e.message.message, e.swiped?.swipes, null) : null;
}
function Xe() {
  return JSON.stringify([
    SillyTavern.characterId,
    SillyTavern.groupId,
    SillyTavern.getCurrentChatId(),
  ]);
}
function Ye(e, t, n, o) {
  return e === t || e === n || e === _e(t, o);
}
function Qe(e, t) {
  const n = (function (e, t) {
      const n = [e.backup, ...(e.swiped?.swipes_data.map(Se) ?? [])].filter((e) => null !== e),
        o = Xe(),
        a = (n) =>
          (e.swiped?.swipes ?? [e.message.message]).filter(
            (e) =>
              Ye(e, n.message, n.applied_message, t) ||
              n.swipes?.some((o, a) => Ye(e, o, n.applied_swipes?.[a], t)),
          ).length;
      let r = null,
        i = -1;
      for (const t of n) {
        if (t.owner?.chat_id !== o || t.owner.message_id !== e.message.message_id) continue;
        const n = a(t);
        if ((n > i && ((r = t), (i = n)), n === (e.swiped?.swipes.length ?? 1))) break;
      }
      return r || (n.find((e) => (!e.owner || e.owner.chat_id === o) && a(e) > 0) ?? null);
    })(e, t),
    o = e.swiped
      ? (function (e, t, n, o) {
          if (!t) return e?.slice();
          if (!e) return t.slice();
          const a = new Set();
          return t.map((t, r) => {
            const i = (r) => !a.has(r) && r < e.length && Ye(t, e[r], o?.[r], n),
              s = i(r) ? r : e.findIndex((_, e) => i(e));
            return s < 0 ? t : (a.add(s), e[s]);
          });
        })(n?.swipes, e.swiped.swipes, t, n?.applied_swipes)
      : void 0;
  o &&
    e.swiped &&
    n?.owner &&
    e.swiped.swipes.forEach((a, r) => {
      const i = Se(e.swiped.swipes_data[r]);
      i?.owner?.chat_id === n.owner.chat_id &&
        i.owner.message_id === n.owner.message_id &&
        void 0 !== i.page_original &&
        (o[r] = Ye(a, i.page_original, i.page_applied, t) ? i.page_original : a);
    });
  const a = e.message.message,
    r = e.swiped?.swipe_id,
    i =
      void 0 !== r && e.swiped?.swipes[r] === a && void 0 !== o?.[r]
        ? o[r]
        : n && Ye(a, n.message, n.applied_message, t)
          ? n.message
          : a;
  return (o && void 0 !== r && (o[r] = i), { message: i, swipes: o });
}
function Ze(e, t, n, o) {
  const a = { message_id: e.message.message_id };
  if (e.swiped && n?.length) {
    const r = n.slice();
    r[e.swiped.swipe_id] = t;
    const i = r.map((_, t) =>
      Ee(
        t === e.swiped.swipe_id ? e.message.data : e.swiped.swipes_data[t],
        o ? { ...o, page_original: o.swipes?.[t] ?? o.message, page_applied: r[t] } : null,
      ),
    );
    (ke(r, e.swiped.swipes) || (a.swipes = r),
      JSON.stringify(i) !== JSON.stringify(e.swiped.swipes_data) && (a.swipes_data = i));
  } else {
    t !== e.message.message && (a.message = t);
    const n = Ee(e.message.data, o);
    JSON.stringify(n) !== JSON.stringify(e.message.data) && (a.data = n);
  }
  return Object.keys(a).length > 1 ? a : null;
}
function Ke(e, t, n = he(t)) {
  if (!e.backup && !e.hasStoredBackup) return null;
  if (!Ge(e)) return Ve(e);
  const o = Qe(e, n);
  return Ze(e, o.message, o.swipes, null);
}
function et(e, t, n = he(t)) {
  if (!Ge(e)) return Ve(e);
  if (!t.enabled || !t.replace_message_content || !n) return Ke(e, t, n);
  const o = Qe(e, n),
    a = _e(o.message, n),
    r = o.swipes?.map((e) => _e(e, n));
  return Ze(
    e,
    a,
    r,
    a !== o.message || !ke(r, o.swipes)
      ? {
          ...o,
          owner: { chat_id: Xe(), message_id: e.message.message_id },
          applied_message: a,
          applied_swipes: r,
        }
      : null,
  );
}
async function tt(e) {
  const t = e.filter((e) => null !== e);
  return 0 === t.length ? [] : (await setChatMessages(t, { refresh: 'none' }), t);
}
async function nt(e, t = he(e)) {
  const n = Fe().map((n) => Ke(n, e, t));
  return await tt(n);
}
function ot(e) {
  return void 0 !== e.message || void 0 !== e.swipes;
}
function at(e, t, n) {
  return thCreateSettingsUI(e, t, n);
}
function rt(e, t, n, o) {
  return thCreateFloatingUI(e, t, n, o);
}
async function it() {
  console.info(`${l} 已加载`);
  let startupCancelled = false;
  const cancelStartup = () => { startupCancelled = true; };
  window.addEventListener('pagehide', cancelStartup, { once: true });
  const settingsStore = thCreateSettingsStore();
  try { await settingsStore.load(); }
  finally { window.removeEventListener('pagehide', cancelStartup); }
  if (startupCancelled) return;
  const t = () => settingsStore.get(), n = (value, options) => settingsStore.save(value, options);
  let s = !1;
  const d = thUiDocument(),
    c = d.defaultView,
    p = c.$ ?? $,
    m = De(t, d);
  thSelectionRedactor = createSelectionRedactor({
    document: d, getSettings: t, saveSettings: settings => n(M.parse(settings)),
    getMessageStamp: messageId => {
      try {
        const message = getChatMessages(messageId)[0];
        return message ? JSON.stringify([message.swipe_id ?? 0, message.message]) : null;
      } catch { return null; }
    },
  });
  const pageReplacement = thCreatePageReplacement({ document: d, getSettings: t });
  let u = t(),
    f = null;
  const h = o(
    {
      prepare: () => {
        if (((u = t()), !u.enabled || !u.replace_echo_theater)) return ((f = null), null);
        const e = ge(u);
        return ((f = be(e)), f ? JSON.stringify({ rules: e, mode: F(u), strength: u.rule_redaction_strength }) : null);
      },
      replaceElement: (e) => Oe(p(e), f, u),
      restoreElement: (e) => Me(p(e)),
    },
    d,
    c,
  );
  let b = t(),
    x = null;
  const T = (function (e, t, n) {
      const o = new Map(),
        s = new Map(),
        p = n.MutationObserver;
      let l = !1,
        c = null;
      const d = () => {
          (null !== c && n.clearTimeout(c), (c = null));
        },
        m = () => {
          (o.forEach((e, t) => {
            t.isConnected &&
              t.getAttribute('srcdoc') === e.rendered &&
              e.rendered !== e.original &&
              t.setAttribute('srcdoc', e.original);
          }),
            o.clear(),
            s.forEach((_, t) => e.restoreElement(t)),
            s.clear());
        },
        u = () => {
          if (l) return;
          if ((d(), f.disconnect(), !e.isEnabled())) return void m();
          const n = e.signature(),
            i = new Set(t.querySelectorAll(a));
          (o.forEach((_, e) => {
            i.has(e) || o.delete(e);
          }),
            i.forEach((t) => {
              const a = t.getAttribute('srcdoc');
              if (!a) return void o.delete(t);
              const r = o.get(t);
              if (r?.rendered === a && r.signature === n) return;
              const i = r?.rendered === a ? r.original : a,
                s = e.replaceHtml(i);
              (o.set(t, { original: i, rendered: s, signature: n }),
                a !== s && t.setAttribute('srcdoc', s));
            }));
          const p = new Set(t.querySelectorAll(r));
          (s.forEach((_, t) => {
            p.has(t) || (e.restoreElement(t), s.delete(t));
          }),
            p.forEach((t) => {
              const o = s.get(t);
              (o?.rendered === t.innerHTML && o.signature === n) ||
                (e.replaceElement(t), s.set(t, { rendered: t.innerHTML, signature: n }));
            }),
            t.body &&
              f.observe(t.body, {
                childList: !0,
                characterData: !0,
                subtree: !0,
                attributes: !0,
                attributeFilter: ['srcdoc'],
              }));
        },
        f = new p((e) => {
          if (e.every(thRedactionOnlyMutation)) return;
          e.some((e) => {
            const t = 1 === e.target.nodeType ? e.target : e.target.parentElement;
            if ('attributes' === e.type) return !!t?.matches(a);
            if (t?.closest(r)) return !0;
            const n = (e) => 1 === e.nodeType && (e.matches(i) || !!e.querySelector(i));
            return Array.from(e.addedNodes).some(n) || Array.from(e.removedNodes).some(n);
          }) &&
            null === c &&
            (c = n.setTimeout(u, 0));
        });
      return {
        reapply: u,
        destroy: (e) => {
          l || ((l = !0), d(), f.disconnect(), e ? m() : (o.clear(), s.clear()));
        },
      };
    })(
      {
        isEnabled: () => t().enabled && t().replace_qianye_theater,
        signature: () => {
          b = t();
          const e = ge(b);
          return ((x = be(e)), JSON.stringify({ rules: e, mode: F(b), strength: b.rule_redaction_strength }));
        },
        replaceHtml: (e) =>
          (function (e, t, n) {
            if (!t) return e;
            const o = new DOMParser().parseFromString(e, 'text/html');
            return (
              Ae(o.body, t, n),
              o.body.querySelector(`.${g}`)
                ? (o.doctype ? new XMLSerializer().serializeToString(o.doctype) + '\n' : '') +
                  o.documentElement.outerHTML
                : e
            );
          })(e, x, b),
        replaceElement: (e) => Oe(p(e), x, b),
        restoreElement: (e) => Me(p(e)),
      },
      d,
      c,
    ),
    v = c.IntersectionObserver,
    k = c.MutationObserver,
    H = new Set(),
    C = new Map();
  let S = Promise.resolve(),
    E = null,
    A = null;
  k &&
    d.body &&
    ((A = new k((e) => {
      const n = new Set();
      (e.some((e) => e.removedNodes.length > 0) && Re(),
        e.forEach((e) => {
          e.addedNodes.forEach((e) =>
            ((e, t) => {
              if (1 !== e.nodeType) return;
              const n = e;
              ('IFRAME' === n.tagName && t.add(n),
                n.querySelectorAll('iframe').forEach((e) => t.add(e)));
            })(e, n),
          );
        }),
        ((e) => {
          if (s) return;
          const n = new Set();
          for (const t of e) {
            if (!t.closest('.mes_text, .mes_reasoning')) continue;
            const e = t.closest('#chat > .mes');
            e && n.add(e);
          }
          if (0 === n.size) return;
          const o = t(),
            a = be(ge(o));
          n.forEach((e) => {
            qe(p(e), a, o);
          });
        })(n));
    })),
    A.observe(d.getElementById('chat') ?? d.body, { childList: !0, subtree: !0 }));
  const L = (e) => {
      H.delete(e);
      const t = C.get(e);
      t && (E?.unobserve(t), C.delete(e));
    },
    R = (e) => {
      (L(e),
        (S = S.then(async () => {
          if (!s)
            try {
              (await refreshOneMessage(e), s || Ue(e, t()));
            } catch (t) {
              console.error(`${l} 懒刷新正则楼层失败`, e, t);
            }
        })));
    };
  v &&
    (E = new v(
      (e) => {
        e.forEach((e) => {
          if (!e.isIntersecting) return;
          const t = Number(e.target.getAttribute('mesid'));
          ze(t) && H.has(t) && R(t);
        });
      },
      { root: null, rootMargin: '120px 0px' },
    ));
  const q = (e) => {
      e.filter(ot).forEach((e) => {
        const t = p(`#chat > .mes[mesid='${e.message_id}']`)[0];
        t &&
          (L(e.message_id),
          H.add(e.message_id),
          C.set(e.message_id, t),
          E ? E.observe(t) : R(e.message_id));
      });
    },
    W = () => {
      (E?.disconnect(), H.clear(), C.clear());
    };
  let U = 0;
  let appliedDisplaySignature = null, selectionSignature = null;
  const syncSelection = (settings, force = false) => {
    const signature = JSON.stringify([settings.selection_redaction_enabled, settings.selection_redaction_tool, settings.selection_redaction_style,
      settings.selection_redaction_strength, settings.selection_toolbar_x, settings.selection_toolbar_y, settings.selection_toolbar_collapsed]);
    if (force || signature !== selectionSignature) { selectionSignature = signature; thSelectionRedactor?.refresh(); }
  };
  const J = async (force = false) => {
      const e = Xe(),
        n = U,
        o = t();
      const rules = ge(o);
      const signature = JSON.stringify([e, n, o.enabled, o.replace_message_content, o.replace_message_header_names,
        o.replace_echo_theater, o.replace_qianye_theater, o.rule_redaction_strength, F(o), rules]);
      if (!force && signature === appliedDisplaySignature) { syncSelection(o); return; }
      let a, matcher;
      ((a =
        o.enabled && o.replace_message_content
          ? await (async function (e) {
              const t = he(e);
              if (!t) return await nt(e, t);
              const n = Fe().map((n) => et(n, e, t));
              return await tt(n);
            })(o)
          : await nt(o)),
        s ||
          e !== Xe() ||
          n !== U ||
          (q(a),
          thBatchDisplayReplacements(() => {
            matcher = be(rules);
            $('#chat > .mes').each((_, message) => We($(message), matcher, o));
            h.reapply(); T.reapply();
          }),
          pageReplacement.reapply(o, matcher),
          (appliedDisplaySignature = signature),
          syncSelection(o, true)));
    },
    V = new Set(),
    X = (e) => {
      if (s || !ze(e)) return;
      if (V.has(e)) return;
      (L(e), V.add(e));
      const n = Xe(),
        o = U;
      setTimeout(() => {
        (async () => {
          try {
            if (s || n !== Xe() || o !== U) return;
            const a = t();
            let r;
            if (
              ((r =
                a.enabled && a.replace_message_content
                  ? await (async function (e, t, n = he(t)) {
                      if (!ze(e)) return [];
                      const o = Je(e);
                      return o ? await tt([et(o, t, n)]) : [];
                    })(e, a)
                  : await (async function (e, t, n = he(t)) {
                      if (!ze(e)) return [];
                      const o = Je(e);
                      return o ? await tt([Ke(o, t, n)]) : [];
                    })(e, a)),
              s || n !== Xe() || o !== U)
            )
              return;
            (q(r), Ue(e, a));
          } catch (t) {
            console.error(`${l} 楼层同步失败`, e, t);
          } finally {
            o === U && V.delete(e);
          }
        })();
      }, 0);
    },
    Y = () => {
      (U++,
        V.clear(),
        W(),
        J().catch((e) => {
          console.error(`${l} 全量同步失败`, e);
        }));
    },
    Q = [],
    Z = `.TH_user_name_replace_${getScriptId()}`;
  let avatarTimer = null;
  const avatarContext = () => {
    const avatars = new Map(['char_avatar', 'user_avatar'].map(source => [source, thCurrentAvatarUrl(source)]));
    return { avatars, signature: JSON.stringify([Xe(), (SillyTavern.name1 ?? '').trim(), (SillyTavern.name2 ?? '').trim(), ...avatars.values()]) };
  };
  const usesActiveAvatars = settings => settings.enabled && me(settings).rules.some(rule => rule.enabled && thRuleReplacementMode(rule) === 'image' && thRuleImageSource(rule) !== 'custom');
  let lastAvatarSignature = usesActiveAvatars(t()) ? avatarContext().signature : null;
  const avatarChanged = () => {
    if (s || avatarTimer !== null) return;
    avatarTimer = c.setTimeout(() => {
      avatarTimer = null;
      if (s) return;
      const settings = t();
      const active = usesActiveAvatars(settings);
      if (!active && !thAvatarChangeListeners.size) return;
      const context = avatarContext();
      if (context.signature === lastAvatarSignature) return;
      lastAvatarSignature = context.signature;
      thNotifyAvatarChange(context.avatars);
      if (active) {
        J().catch(error => console.error(`${l} 头像同步失败`, error));
      }
    }, 80);
  };
  const avatarObserver = new c.MutationObserver(mutations => {
    if (mutations.some(mutation => mutation.target.closest?.('#user_avatar_block') || mutation.target.matches?.('#chat > .mes .avatar img'))) avatarChanged();
  });
  const chatElement = d.getElementById('chat'), personaElement = d.getElementById('user_avatar_block');
  if (chatElement) avatarObserver.observe(chatElement, { attributes: true, attributeFilter: ['src'], subtree: true });
  if (personaElement) avatarObserver.observe(personaElement, { childList: true, attributes: true, attributeFilter: ['class', 'src', 'data-avatar-id'], subtree: true });
  for (const key of ['SETTINGS_UPDATED', 'CHARACTER_EDITED', 'GROUP_UPDATED']) {
    const event = tavern_events[key] ?? SillyTavern.eventTypes?.[key];
    if (event) Q.push(eventOn(event, avatarChanged).stop);
  }
  let K = null;
  const ee = () =>
      K ||
      ((K = (function (e, t, n) {
        let o = !1,
          a = null,
          i = null;
        const open = () => {
          if (o) return;
          i ??= at(e, t, () => { n(); r(); });
          i.open();
        };
        const r = () => {
            if (!o)
              return G(e())
                ? void (a ? a.refresh() : (a = rt(e, t, n, open)))
                : (a?.destroy(), void (a = null));
          };
        return (
          r(),
          {
            refresh: r,
            openSettings: () => {
              open();
            },
            destroy: () => {
              o || ((o = !0), a?.destroy(), (a = null), i?.destroy());
            },
          }
        );
      })(t, n, J)),
      K),
    te = async (e) => {
      const o = (() => {
        const e = t();
        if (!e.replace_message_content) return null;
        const o = M.parse({ ...e, replace_message_content: !1 });
        return (n(o), K?.refresh(), e);
      })();
      if (o)
        try {
          (await nt(o), console.info(`${l} ${e}，已关闭正文同步并检查当前聊天的原文备份`));
        } catch (t) {
          console.error(`${l} ${e}时恢复正文失败`, t);
        }
    };
  const toggleRules = () => {
    const settings = P(t());
    n(settings);
    K?.refresh();
    J().catch(error => console.error(`${l} 快捷切换替换失败`, error));
    toastr.info(settings.enabled ? '名称替换：已开启' : '名称替换：已关闭');
  };
  const toggleSelection = () => {
    thSelectionRedactor?.toggleMode();
    K?.refresh();
    toastr.info(thSelectionRedactor?.isModeActive() ? '划词打码：已开启' : '划词打码：已关闭，已清除临时遮盖');
  };
  // Restore deleted built-in entries without changing saved checks or order.
  // Missing entries have no saved visibility, so leave them unchecked.
  appendInexistentScriptButtons(
    [N, '悬浮控件开关', TH_RULE_TOGGLE_BUTTON, TH_SELECTION_TOGGLE_BUTTON].map(name => ({ name, visible: false })),
  );
  (
    Q.push(eventOn(getButtonEvent('清除划词打码'), () => thSelectionRedactor?.clear()).stop),
    Q.push(eventOn(getButtonEvent('划词打码模式'), toggleSelection).stop),
    Q.push(eventOn(getButtonEvent(TH_SELECTION_TOGGLE_BUTTON), toggleSelection).stop),
    Q.push(eventOn(getButtonEvent(TH_RULE_TOGGLE_BUTTON), toggleRules).stop),
    Q.push(eventOn(getButtonEvent('悬浮控件开关'), () => {
      const enabled = !G(t());
      n(M.parse({ ...t(), fab_enabled: enabled, fab_auto_show: enabled }));
      ee().refresh();
      toastr.info(enabled ? '悬浮控件：已显示' : '悬浮控件：已隐藏');
    }).stop),
    Q.push(
      eventOn(getButtonEvent(N), () => {
        ee().openSettings();
      }).stop,
    ),
    Q.push(
      eventOn(getButtonEvent(B), toggleRules).stop,
    ),
    Q.push(
      eventOn(getButtonEvent(j), () => {
        const e = I(t());
        (n(e),
          K?.refresh(),
          J().catch((e) => {
            console.error(`${l} 快捷切换正文同步失败`, e);
          }),
          toastr.info(O(e) ? '同步正文替换：已开启' : '同步正文替换：已关闭'));
      }).stop,
    ),
    ee(),
    Q.push(
      eventMakeLast(tavern_events.USER_MESSAGE_RENDERED, (e) => {
        X(e);
      }).stop,
    ),
    Q.push(
      eventMakeLast(tavern_events.CHARACTER_MESSAGE_RENDERED, (e) => {
        X(e);
      }).stop,
    ),
    Q.push(
      eventMakeLast(tavern_events.MESSAGE_UPDATED, (e) => {
        X(e);
      }).stop,
    ),
    Q.push(
      eventMakeLast(tavern_events.MESSAGE_SWIPED, (e) => {
        thSelectionRedactor?.forgetMessage(e);
        X(e);
      }).stop,
    ),
    Q.push(
      eventMakeLast('fhb_message_rendered', (e) => {
        if (s || !ze(e)) return;
        const n = Xe(),
          o = U;
        setTimeout(() => {
          s || n !== Xe() || o !== U || Ue(e, t());
        }, 0);
      }).stop,
    ),
    Q.push(
      eventOn(tavern_events.MESSAGE_DELETED, () => {
        Y();
      }).stop,
    ),
    Q.push(
      eventOn(tavern_events.MESSAGE_SWIPE_DELETED, (e) => {
        X(e.messageId);
      }).stop,
    ),
    Q.push(
      eventOn(tavern_events.MORE_MESSAGES_LOADED, () => {
        J(true).catch((e) => {
          console.error(`${l} 历史消息同步失败`, e);
        });
      }).stop,
    ),
    Q.push(
      eventOn(tavern_events.CHAT_CHANGED, () => {
        avatarChanged();
        thProfileContextVersion++;
        thSetManualProfile(null);
        thSelectionRedactor?.exitMode();
        thSelectionRedactor?.clear();
        (U++,
          V.clear(),
          W(),
          (async () => {
            (await te('切换聊天'), s || Y());
          })().catch((e) => {
            console.error(`${l} 切换聊天同步失败`, e);
          }));
      }).stop,
    ),
    J().catch((e) => {
      console.error(`${l} 初始化同步失败`, e);
    }));
  $(window).on(`pagehide${Z}`, () => {
    if (!s) {
      (te('卸载脚本'), (s = !0));
      for (const e of Q) e();
      avatarObserver.disconnect();
      if (avatarTimer !== null) c.clearTimeout(avatarTimer);
      (V.clear(),
        W(),
        thSelectionRedactor?.destroy(),
        (thSelectionRedactor = null),
        A?.disconnect(),
        (A = null),
        m(),
        (function (e) {
          const t = `.TH_user_name_replace_nested_iframe_${getScriptId()}`;
          $('#chat > .mes').find(w).off(`load${t}`);
          for (const t of Array.from(Pe.keys())) Ie(t, e);
        })(!0),
        h.destroy(!0),
        T.destroy(!0),
        pageReplacement.destroy(),
        $('#chat > .mes')
          .find(`${y}, .name_text`)
          .each((e, t) => {
            Me($(t));
          }),
        K?.destroy(),
        (K = null),
        thDestroyUi(d),
        $(window).off(`pagehide${Z}`),
        console.info(`${l} 已卸载`));
    }
  });
}
$(() => {
  errorCatched(it)();
});

})();
