// Hover cards: key information shown while the pointer (or keyboard focus) rests on something, gone when it
// leaves. One card at a time, placed beside its anchor and kept inside the window.
//
// An element opts in with data-hover="<kind>" (plus whatever data-* its provider reads). A provider is registered
// with AgentDeskHover.register(kind, (element) => html | ''); an empty result shows nothing.
//
// Timing: appears after 300 ms of rest (passing over things does not flash cards), hides 120 ms after the pointer
// leaves unless it moved into the card (so buttons in a card stay usable). Esc closes. Motion: fade and a short
// rise with a soft spring; none when the system asks for reduced motion.
(() => {
  const providers = new Map();
  const SHOW_MS = 300, HIDE_MS = 120, GAP = 8;
  let card = null, anchor = null, showTimer = 0, hideTimer = 0;

  function ensureCard() {
    if (card) return card;
    card = document.createElement('div');
    card.className = 'hovercard';
    card.setAttribute('role', 'tooltip');
    card.id = 'agentdesk-hovercard';
    card.hidden = true;
    card.addEventListener('pointerenter', () => clearTimeout(hideTimer));
    card.addEventListener('pointerleave', () => scheduleHide());
    document.body.appendChild(card);
    return card;
  }

  function place(target) {
    const box = target.getBoundingClientRect();
    const own = card.getBoundingClientRect();
    const below = box.bottom + GAP + own.height <= innerHeight - 8;
    const prefer = target.dataset.hoverSide;
    let top, left, side;
    if (prefer === 'right' && box.right + GAP + own.width <= innerWidth - 8) {
      side = 'right'; left = box.right + GAP; top = box.top + box.height / 2 - own.height / 2;
    } else if (prefer === 'left' && box.left - GAP - own.width >= 8) {
      side = 'left'; left = box.left - GAP - own.width; top = box.top + box.height / 2 - own.height / 2;
    } else {
      side = below ? 'bottom' : 'top';
      top = below ? box.bottom + GAP : box.top - GAP - own.height;
      left = box.left + box.width / 2 - own.width / 2;
    }
    card.style.left = Math.round(Math.max(8, Math.min(innerWidth - own.width - 8, left))) + 'px';
    card.style.top = Math.round(Math.max(8, Math.min(innerHeight - own.height - 8, top))) + 'px';
    card.dataset.side = side;
  }

  function show(target) {
    const provider = providers.get(target.dataset.hover);
    if (!provider || !target.isConnected) return;
    let html = '';
    try { html = provider(target) || ''; } catch { html = ''; }
    if (!html) return;
    ensureCard();
    clearTimeout(hideTimer);
    anchor = target;
    card.innerHTML = html;
    card.hidden = false;
    card.classList.remove('in');
    card.style.left = '-9999px';
    target.setAttribute('aria-describedby', card.id);
    place(target);
    requestAnimationFrame(() => card.classList.add('in'));
  }

  function hide() {
    clearTimeout(showTimer);
    if (!card || card.hidden) return;
    anchor?.removeAttribute('aria-describedby');
    anchor = null;
    card.classList.remove('in');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(() => { if (!anchor) card.hidden = true; }, reduce ? 0 : 140);
  }
  const scheduleHide = () => { clearTimeout(hideTimer); hideTimer = setTimeout(hide, HIDE_MS); };

  const targetOf = (event) => event.target instanceof Element ? event.target.closest('[data-hover]') : null;
  document.addEventListener('pointerover', (event) => {
    const target = targetOf(event);
    if (!target) return;
    if (target === anchor) { clearTimeout(hideTimer); return; }
    clearTimeout(showTimer);
    // Moving from one anchor to the next while a card is open switches at once; otherwise wait a moment.
    showTimer = setTimeout(() => show(target), card && !card.hidden ? 60 : SHOW_MS);
  });
  document.addEventListener('pointerout', (event) => {
    const target = targetOf(event);
    if (!target || (event.relatedTarget instanceof Node && target.contains(event.relatedTarget))) return;
    clearTimeout(showTimer);
    if (target === anchor) scheduleHide();
  });
  document.addEventListener('focusin', (event) => { const target = targetOf(event); if (target) { clearTimeout(showTimer); showTimer = setTimeout(() => show(target), 120); } });
  document.addEventListener('focusout', (event) => { if (targetOf(event) === anchor && !card?.contains(event.relatedTarget)) scheduleHide(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hide(); });
  // A click on the anchor means the person wants the thing itself, not the summary.
  document.addEventListener('pointerdown', (event) => { if (!card?.contains(event.target)) hide(); }, true);
  addEventListener('scroll', () => { if (anchor) hide(); }, true);
  addEventListener('blur', hide);

  window.AgentDeskHover = {
    register(kind, provider) { providers.set(kind, provider); },
    hide,
    // Rows for a card: [[label, value], ...]; empty values are skipped.
    rows(list) {
      const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
      return '<dl class="hc-rows">' + list.filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join('') + '</dl>';
    },
  };
})();
