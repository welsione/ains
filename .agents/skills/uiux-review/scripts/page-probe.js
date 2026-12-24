/*
 * uiux-review 页面探针
 *
 * 用法（渲染完成后，在默认主题、目标视口下运行）：
 *   1. DevTools Console 粘贴运行，展开返回对象或复制 JSON
 *   2. Playwright: await page.evaluate(fs.readFileSync('scripts/page-probe.js', 'utf8'))
 *   3. 拿到 JSON 后保存为证据；只把它当候选信号，不自动判错。
 *
 * 返回：文本量、重复行、机器值候选、控件/标签可访问性、命中区、溢出、
 *       首屏标题/动作、字号/颜色分布、主题状态。
 */
(() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const label = (el) => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const raw = typeof el.className === 'string' ? el.className.trim() : '';
    const cls = raw ? `.${raw.split(/\s+/).slice(0, 3).join('.')}` : '';
    return `${tag}${id}${cls}`;
  };
  const accName = (el) => {
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    const by = (el.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => clean(document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || ''))
      .filter(Boolean)
      .join(' ');
    if (by) return by;
    const txt = clean(el.innerText || el.textContent || '');
    if (txt) return txt;
    const title = clean(el.getAttribute('title'));
    if (title) return title;
    const img = el.querySelector('img[alt]');
    if (img && clean(img.getAttribute('alt'))) return clean(img.getAttribute('alt'));
    const svgTitle = el.querySelector('svg title');
    if (svgTitle && clean(svgTitle.textContent)) return clean(svgTitle.textContent);
    return '';
  };
  const top = (map, n = 8) =>
    [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([value, count]) => ({ value, count }));

  const rawText = (document.body && document.body.innerText) || '';
  const lines = rawText.split(/\n+/).map((s) => clean(s)).filter(Boolean);
  const text = clean(rawText);

  // 1. 文本量与重复行
  const lineCounts = new Map();
  for (const line of lines) {
    if (line.length >= 6 && line.length <= 80) lineCounts.set(line, (lineCounts.get(line) || 0) + 1);
  }
  const repeatedLines = [...lineCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([value, count]) => ({ value, count }));
  const longestLines = [...lines]
    .sort((a, b) => b.length - a.length)
    .slice(0, 6)
    .map((value) => ({ value: value.slice(0, 120), length: value.length }));

  // 2. 机器值候选（启发式，必须人工确认）
  const scan = (re, kind) => {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    const regex = new RegExp(re.source, flags);
    const found = new Map();
    let m;
    while ((m = regex.exec(rawText)) && found.size < 30) {
      const value = clean(m[0]);
      if (!value || found.has(value)) continue;
      const start = Math.max(0, m.index - 20);
      const context = clean(rawText.slice(start, Math.min(rawText.length, m.index + value.length + 20)));
      found.set(value, context);
    }
    return { kind, matches: [...found.entries()].slice(0, 12).map(([value, context]) => ({ value, context })) };
  };
  const machineCandidates = [
    scan(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'uuid'),
    scan(/\b[0-9a-f]{16,}\b/gi, 'long_hex'),
    scan(/\b[0-9A-F]{24,}\b/g, 'hex_or_token'),
    scan(/\b[a-z][a-z0-9]*(?:[_.][a-z0-9]+){1,6}\b/g, 'key_or_path'),
    scan(/\b[a-z]{2,8}-[a-z0-9]{1,}(?:-[a-z0-9]{1,})*\b/gi, 'id_like'),
    scan(/\b[a-z]+(?:[A-Z][a-z0-9]+){1,}\b/g, 'camelCase'),
    scan(/\b(?:ERR|ERROR|HTTP|E)[-_]?[A-Z0-9]{2,}\b/g, 'error_code'),
    scan(/\bv?\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/g, 'version'),
  ].filter((item) => item.matches.length > 0);

  // 3. 控件：可访问名称、纯图标、emoji、命中区
  const controlSel = 'button, a[href], [role="button"], [role="link"], summary, input[type="button"], input[type="submit"], input[type="reset"]';
  const controls = [...document.querySelectorAll(controlSel)].filter(isVisible);
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const unnamedControls = [];
  const iconOnlyControls = [];
  const emojiControls = [];
  const smallTargets = [];
  for (const el of controls) {
    const name = accName(el);
    const txt = clean(el.innerText || el.textContent || '');
    if (!name) unnamedControls.push(label(el));
    const hasIcon = !!el.querySelector('svg, img, i[class*="icon"], span[class*="icon"]');
    if (!txt && hasIcon) iconOnlyControls.push({ el: label(el), name: name || '(无名称)' });
    if (emojiRe.test(txt)) emojiControls.push({ el: label(el), text: txt.slice(0, 40) });
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 24) {
      smallTargets.push({ el: label(el), name: (name || '(无名称)').slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) });
    }
  }

  // 4. 输入控件标签
  const inputSel = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea';
  const unlabeledInputs = [];
  for (const el of [...document.querySelectorAll(inputSel)].filter(isVisible)) {
    let name = clean(el.getAttribute('aria-label'));
    if (!name && el.getAttribute('aria-labelledby')) name = el.getAttribute('aria-labelledby');
    if (!name && el.id) {
      const sel = window.CSS && CSS.escape ? `label[for="${CSS.escape(el.id)}"]` : null;
      const l = sel ? document.querySelector(sel) : null;
      if (l) name = clean(l.innerText || l.textContent);
    }
    if (!name && el.closest('label')) name = clean(el.closest('label').innerText || el.closest('label').textContent);
    if (!name && el.getAttribute('title')) name = clean(el.getAttribute('title'));
    if (!name) unlabeledInputs.push({ el: label(el), placeholder: el.getAttribute('placeholder') || '' });
  }

  // 5. 结构与首屏
  const headingEls = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')].filter(isVisible);
  const headings = headingEls.slice(0, 12).map((el) => clean(el.innerText || el.textContent).slice(0, 60));
  const inViewport = (el) => {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  };
  const firstScreenHeadings = headingEls.filter(inViewport).map((el) => clean(el.innerText || el.textContent).slice(0, 60));
  const firstScreenControls = controls
    .filter(inViewport)
    .map((el) => accName(el).slice(0, 30))
    .filter(Boolean)
    .slice(0, 12);
  const landmarks = {
    h1: document.querySelectorAll('h1').length,
    headings: headingEls.length,
    main: document.querySelectorAll('main, [role="main"]').length,
    nav: document.querySelectorAll('nav, [role="navigation"]').length,
  };

  // 6. 布局
  const overflowing = [...document.querySelectorAll('body *')]
    .filter((el) => isVisible(el) && el.getBoundingClientRect().right > innerWidth + 1)
    .slice(0, 8)
    .map((el) => ({ el: label(el), right: Math.round(el.getBoundingClientRect().right) }));

  // 7. 可见文字的字号 / 颜色 / 字重分布
  const fontSizes = new Map();
  const colors = new Map();
  const fontWeights = new Map();
  let textElements = 0;
  for (const el of document.querySelectorAll('body *')) {
    if (!isVisible(el)) continue;
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!hasText) continue;
    textElements += 1;
    const cs = getComputedStyle(el);
    fontSizes.set(cs.fontSize, (fontSizes.get(cs.fontSize) || 0) + 1);
    colors.set(cs.color, (colors.get(cs.color) || 0) + 1);
    fontWeights.set(cs.fontWeight, (fontWeights.get(cs.fontWeight) || 0) + 1);
  }

  // 8. 主题状态
  const body = document.body;
  const theme = {
    prefersDark: window.matchMedia ? matchMedia('(prefers-color-scheme: dark)').matches : null,
    dataTheme: document.documentElement.getAttribute('data-theme') || (body && body.getAttribute('data-theme')) || null,
    colorSchemeMeta: document.querySelector('meta[name="color-scheme"]')?.getAttribute('content') || null,
    htmlClass: String(document.documentElement.className || '').slice(0, 120),
    bodyClass: String((body && body.className) || '').slice(0, 120),
    bodyBackground: body ? getComputedStyle(body).backgroundColor : null,
    bodyColor: body ? getComputedStyle(body).color : null,
  };

  return {
    probe: 'uiux-review/page-probe',
    note: '候选信号，需结合截图与规范人工判断，不代表问题结论',
    url: location.href,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    theme,
    text: {
      chars: text.length,
      lines: lines.length,
      blocksOver30Chars: lines.filter((s) => s.length > 30).length,
      repeatedLines,
      longestLines,
    },
    machineCandidates,
    controls: {
      count: controls.length,
      unnamedCount: unnamedControls.length,
      iconOnlyCount: iconOnlyControls.length,
      smallTargetCount: smallTargets.length,
      unnamedControls: unnamedControls.slice(0, 8),
      iconOnlyControls: iconOnlyControls.slice(0, 8),
      emojiControls: emojiControls.slice(0, 8),
      smallTargets: smallTargets.slice(0, 8),
    },
    inputs: { count: document.querySelectorAll(inputSel).length, unlabeledInputs: unlabeledInputs.slice(0, 12) },
    structure: { landmarks, headings, firstScreenHeadings, firstScreenControls },
    layout: {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      overflowing,
    },
    styles: {
      textElements,
      fontSizes: top(fontSizes),
      colors: top(colors),
      fontWeights: top(fontWeights),
    },
  };
})();
