/**
 * The theme a page gets when the person has not chosen one: light. An explicit
 * choice (the family's captivo-theme cookie, or this host's old ca-theme
 * setting) always wins. Plain module, so the server layout and the client
 * switcher share it.
 */
export const DEFAULT_THEME = "light" as const;

// The theme before first paint: the family's captivo-theme cookie, else this
// host's old ca-theme setting, else DEFAULT_THEME (see theme-switcher.tsx).
export const THEME_SCRIPT = `(function(){var t='${DEFAULT_THEME}';try{var m=document.cookie.match(/(?:^|; )captivo-theme=(light|dark)/);if(m){t=m[1];}else{var p=localStorage.getItem('ca-theme');if(p==='light'||p==='dark')t=p;}}catch(e){}document.documentElement.dataset.theme=t;})();`;
