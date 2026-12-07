chrome.action.onClicked.addListener(tab => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(error => console.error(error.message));
  // If the panel was already open, its active tab just gained activeTab access.
  chrome.runtime.sendMessage({ type: 'coach-access-granted', windowId: tab.windowId }).catch(() => {});
});
