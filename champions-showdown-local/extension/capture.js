chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const path = message?.kind === 'room' ? '/battle-coach' : '/capture';
  if (sender.id !== chrome.runtime.id || message?.type !== 'read-local-capture' ||
      location.origin !== 'http://127.0.0.1:48731' || location.pathname !== path ||
      location.search !== message.query) return;
  if (path === '/capture') {
    const source = document.querySelector('script#showdown-observation[type="application/json"]');
    if (source && source.textContent.length <= 2 * 1024 * 1024) respond({ url: location.href, text: source.textContent });
    return;
  }
  const url = location.href;
  fetch('/battle-coach/state' + location.search, { cache: 'no-store', credentials: 'omit', redirect: 'error' })
    .then(response => response.ok ? response.text() : '')
    .then(text => respond(location.href === url && text.length <= 2 * 1024 * 1024 ? { url, text } : null))
    .catch(() => respond(null));
  return true;
});
