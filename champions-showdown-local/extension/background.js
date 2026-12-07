const officialHosts = ['play.pokemonshowdown.com', 'replay.pokemonshowdown.com'];
const localHosts = ['127.0.0.1', 'localhost'];

chrome.runtime.onInstalled.addListener(() => {
  const { onPageChanged, PageStateMatcher, ShowAction } = chrome.declarativeContent;
  const conditions = [
    ...officialHosts.map(host => ({ hostEquals: host, schemes: ['https'], ports: [443] })),
    ...localHosts.map(host => ({ hostEquals: host, schemes: ['http'] })),
  ].map(pageUrl => new PageStateMatcher({ pageUrl }));
  onPageChanged.removeRules(undefined, () => onPageChanged.addRules([{ conditions, actions: [new ShowAction()] }]));
});

chrome.action.onClicked.addListener(tab => {
  if (!tab.url) return;
  const url = new URL(tab.url);
  if (!(url.protocol === 'https:' && !url.port && officialHosts.includes(url.hostname)) &&
      !(url.protocol === 'http:' && localHosts.includes(url.hostname))) return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(error => console.error(error.message));
  // If the panel was already open, its active tab just gained activeTab access.
  chrome.runtime.sendMessage({ type: 'coach-access-granted', windowId: tab.windowId }).catch(() => {});
});
