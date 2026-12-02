// Opens the settings page from the toolbar icon, or from the shelf's Settings button.
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'open-settings') chrome.runtime.openOptionsPage();
});
