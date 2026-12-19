// Outils partagés entre la messagerie (chat.js) et les appels (calls.js)
const socket = io({ transports: ['websocket'] });

const state = {
    me: null,
    iceServers: [],
    maxFileBytes: 25 * 1024 * 1024,
    conversations: [],
    contacts: [],
    activeId: null,
    activeCalls: {} // conversationId -> appel en cours
};

const $ = (id) => document.getElementById(id);

// Crée un élément. Le texte passe toujours par textContent : aucun HTML injecté (protection XSS)
function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
    return node;
}

const ICONS = {
    back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    chat: '<path d="M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5z"/>',
    newChat: '<path d="M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5zM13 9v6M10 12h6"/>',
    logout: '<path d="M9 4H5v16h4M15 8l4 4-4 4M19 12H9"/>',
    phone: '<path d="M5 4h4l2 5-2.500 1.500a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
    hangup: '<path d="M3 15v-2c5-5 13-5 18 0v2l-4 1-1-3c-2.500-1-5.500-1-8 0l-1 3z"/>',
    video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10.500l5-3v9l-5-3"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    screen: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4M12 13V8M9.500 10.500L12 8l2.500 2.500"/>',
    minimize: '<path d="M6 9l6 6 6-6"/>',
    smile: '<circle cx="12" cy="12" r="9"/><path d="M8 14c2 2.500 6 2.500 8 0M9 9.500h.01M15 9.500h.01"/>',
    clip: '<path d="M20 11l-8.500 8.500a5 5 0 0 1-7-7L13 4a3.300 3.300 0 0 1 5 5l-8.500 8.500a1.700 1.700 0 0 1-2.500-2.500L15 7"/>',
    send: '<path d="M4 4l17 8-17 8 3-8zM7 12h14"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    file: '<path d="M14 3H6v18h12V7zM14 3v4h4"/>'
};

function icon(name) {
    const span = document.createElement('span');
    span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
    return span.firstChild;
}

function setIcon(node, name) {
    node.replaceChildren(icon(name));
}

document.querySelectorAll('[data-icon]').forEach((n) => setIcon(n, n.dataset.icon));

function paintAvatar(node, name, color, online = false) {
    node.textContent = (name || '?').trim()[0] || '?';
    node.style.background = color || '#0f9f7a';
    node.classList.toggle('online', online);
}

let toastTimer;
function toast(text) {
    const node = $('toast');
    node.textContent = text;
    node.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('show'), 3500);
}

const clock = (date) => new Date(date).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

function dayLabel(date) {
    const d = new Date(date);
    const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((midnight(new Date()) - midnight(d)) / 86400000);
    if (diff === 0) return 'aujourd’hui';
    if (diff === 1) return 'hier';
    if (diff < 7) return d.toLocaleDateString('fr-FR', { weekday: 'long' });
    return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function duration(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rest = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

const findConv = (id) => state.conversations.find((c) => c.id === Number(id));
const findContact = (id) => state.contacts.find((c) => c.id === Number(id));
