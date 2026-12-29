(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AgentDeskFirstTask = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // When the task written on the start page may be typed into a CLI that has just started (native-cli.js).

  // Sign-in, folder trust and other menus: there the text would be taken for an answer.
  const BUSY = /not signed in|signing in|sign in|log ?in (with|to)|trust (the|this)|do you trust|enter (to )?(confirm|select|continue)|press enter|navigate|authoriz/i;
  const busyScreen = (screen) => BUSY.test(String(screen || ''));

  // The CLI has drawn its page, has been still for a moment, accepts pasted text and asks nothing.
  function mayFill({ screen, quietMs, bracketed }) {
    return bracketed === true && quietMs >= 1500 && Boolean(String(screen || '').trim()) && !busyScreen(screen);
  }

  // As a terminal pastes: one block, so line breaks do not send it. Control characters cannot end the block early.
  function pasteText(text, bracketed) {
    const clean = String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    return bracketed ? '\x1b[200~' + clean + '\x1b[201~' : clean.replace(/\n+/g, ' ');
  }

  // Whether the text is on the screen (wrapped lines and box borders aside); long text is shown as "[Pasted …]".
  function shows(screen, text) {
    const plain = (value) => String(value).replace(/[\s│┃|>❯]+/g, '');
    const start = plain(text).slice(0, 12);
    return Boolean(start) && (plain(screen).includes(start) || /\[pasted/i.test(screen));
  }

  function titleOf(text) {
    const line = String(text || '').trim().split('\n')[0].trim();
    const chars = [...line];
    return chars.length > 28 ? chars.slice(0, 27).join('') + '…' : line;
  }

  return { busyScreen, mayFill, pasteText, shows, titleOf };
});
