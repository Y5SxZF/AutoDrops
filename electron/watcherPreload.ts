try {
  if (window.location.origin === 'https://www.twitch.tv') {
    window.localStorage.setItem('video-quality', JSON.stringify({ default: '160p30' }));
    window.localStorage.setItem('video-muted', JSON.stringify({ default: false }));
    window.localStorage.setItem('volume', '0.5');
    window.localStorage.setItem('mature', 'true');
    window.localStorage.setItem('twilight.chat.isCollapsed', 'true');
  }
} catch {
  // Ignore storage restrictions on non-Twitch origins
}
