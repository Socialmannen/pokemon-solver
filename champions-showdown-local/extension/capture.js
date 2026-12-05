chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'read-local-capture' ||
      location.origin !== 'http://127.0.0.1:48731' || location.pathname !== '/capture' ||
      location.search !== message.query) return;
  const source = document.querySelector('script#showdown-observation[type="application/json"]');
  if (source && source.textContent.length <= 2 * 1024 * 1024) respond({ url: location.href, text: source.textContent });
});
