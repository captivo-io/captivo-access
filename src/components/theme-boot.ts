/**
 * What the server renders before it knows better. Without a choice the console
 * follows the device (owner's decision, 2026-12-26); an explicit choice (the
 * family's captivo-theme cookie, or this host's old ca-theme setting) always
 * wins. Plain module, so the server layout and the client switcher share it.
 */
export const SERVER_THEME = "light" as const;

// The theme before first paint: the family's captivo-theme cookie, else this
// host's old ca-theme setting, else the device's (see theme-switcher.tsx). It
// also keeps following the device while the page is open.
export const THEME_SCRIPT = `(function(){var h=document.documentElement,q=null;try{q=matchMedia('(prefers-color-scheme: dark)');}catch(e){}function s(){var t='';try{var m=document.cookie.match(/(?:^|; )captivo-theme=(light|dark|system)/);if(m){t=m[1];}else{t=localStorage.getItem('ca-theme');}}catch(e){}h.dataset.theme=t==='light'||t==='dark'?t:q&&q.matches?'dark':'light';}s();if(q)q.addEventListener('change',s);})();`;
