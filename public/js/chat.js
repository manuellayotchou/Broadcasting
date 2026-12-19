
// ============================================================
// BroadCastGroup - Messagerie
// Discussions, messages, fichiers, médias, coches, présence,
// notes vocales, indicateur de saisie et appels audio/vidéo.
// ============================================================

const Chat = (() => {
    let messages = [];
    let hasMore = false;
    let unreadFrom = null;
    let filter = 'all';
    let loadToken = 0;

    const typing = {};
    const drafts = {};
    const cache = new Map();

    let recorder = null;
    let recordTimer = null;
    let refreshing = null;
    let refreshAgain = false;
    let lastTyping = 0;
    let connectedOnce = false;
    let stick = true;

    // ------------------------------------------------------------
    // Utilitaires
    // ------------------------------------------------------------

    const isMine = (m) =>
        Number(m.sender_id) === Number(state.me?.id);

    const activeConv = () => findConv(state.activeId);

    const isViewing = (convId) =>
        Number(state.activeId) === Number(convId) &&
        document.visibilityState === 'visible';

    const nearBottom = () => {
        const box = $('messages');
        return box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    };

    const keepBottom = () => {
        if (stick) {
            $('messages').scrollTop = $('messages').scrollHeight;
        }
    };

    $('messages').addEventListener('scroll', () => {
        stick = nearBottom();
    });

    // ------------------------------------------------------------
    // Accusés de réception : envoyé, reçu, lu
    // ------------------------------------------------------------

    function tick(m, conv) {
        if (m.failed) {
            return el('span', {
                className: 'tick failed',
                textContent: '!',
                title: 'Non envoyé'
            });
        }

        if (m.pending) {
            return el('span', {
                className: 'tick',
                textContent: '🕓',
                title: 'Envoi en cours'
            });
        }

        const others = (conv?.members || []).filter(
            x => Number(x.user_id) !== Number(state.me.id)
        );

        const messageId = Number(m.id);

        const all = field =>
            others.length > 0 &&
            others.every(x => Number(x[field] || 0) >= messageId);

        const status = all('last_read_id')
            ? 'read'
            : all('last_delivered_id')
                ? 'delivered'
                : 'sent';

        let title = {
            read: 'Lu',
            delivered: 'Reçu',
            sent: 'Envoyé'
        }[status];

        if (conv?.type === 'group') {
            const readers = others
                .filter(x => Number(x.last_read_id || 0) >= messageId)
                .map(x => findContact(x.user_id)?.username)
                .filter(Boolean);

            if (readers.length) {
                title = `Lu par : ${readers.join(', ')}`;
            }
        }

        const path = status === 'sent'
            ? 'M5 7l4 4 7-9'
            : 'M1 7l4 4 7-9M10 10l1 1 7-9';

        const span = el('span', {
            className: `tick ${status === 'read' ? 'read' : ''}`,
            title
        });

        span.innerHTML =
            `<svg viewBox="0 0 20 13"><path d="${path}"/></svg>`;

        span.dataset.status = status;

        return span;
    }

    // ------------------------------------------------------------
    // Appels
    // ------------------------------------------------------------

    function parseCall(m) {
        try {
            return JSON.parse(m.content || '{}');
        } catch {
            return {};
        }
    }

    function callText(m) {
        const call = parseCall(m);
        const kind = call.video ? 'Appel vidéo' : 'Appel vocal';
        const mine = isMine(m);

        const missed =
            !mine && ['missed', 'busy'].includes(call.status);

        let detail = '';

        if (call.status === 'answered') {
            detail = duration(call.duration);
        } else if (call.status === 'declined') {
            detail = 'Refusé';
        } else if (mine) {
            detail = call.status === 'busy'
                ? 'Occupé'
                : 'Pas de réponse';
        }

        return {
            video: Boolean(call.video),
            missed,
            title: missed ? `${kind} manqué` : kind,
            detail
        };
    }

    // ------------------------------------------------------------
    // Aperçu du dernier message
    // ------------------------------------------------------------

    function preview(m) {
        if (!m) return '';

        if (m.msg_type === 'call') {
            return callText(m).title;
        }

        const mime = m.file_mime || '';

        if (['file', 'image', 'video', 'audio'].includes(m.msg_type)) {
            if (mime.startsWith('image/')) return '📷 Photo';
            if (mime.startsWith('video/')) return '🎥 Vidéo';
            if (mime.startsWith('audio/')) return '🎤 Note vocale';

            return `📄 ${m.file_name || 'Fichier'}`;
        }

        return m.content || '';
    }

    // ------------------------------------------------------------
    // Liste des discussions
    // ------------------------------------------------------------

    function renderList() {
        const q = $('searchInput').value.trim().toLowerCase();

        const items = (state.conversations || [])
            .filter(c => (c.title || '').toLowerCase().includes(q))
            .filter(c =>
                filter === 'all' ||
                (filter === 'group' && c.type === 'group') ||
                (filter === 'unread' && Number(c.unread || 0) > 0)
            )
            .sort((a, b) =>
                Number(b.last_message?.id || 0) -
                Number(a.last_message?.id || 0)
            );

        $('convList').replaceChildren(
            ...items.map(c => {
                const avatar = el('div', {
                    className: 'avatar'
                });

                paintAvatar(
                    avatar,
                    c.title || 'Discussion',
                    c.avatar_color,
                    findContact(c.other_id)?.online
                );

                const m = c.last_message;
                const sub = el('div', {
                    className: 'item-sub'
                });

                if (typing[c.id]) {
                    sub.classList.add('accent');
                    sub.append(
                        c.type === 'group'
                            ? `${typing[c.id].name} écrit…`
                            : 'écrit…'
                    );
                } else if (state.activeCalls?.[c.id]) {
                    sub.classList.add('accent');
                    sub.append('🔴 Appel en cours');
                } else if (m) {
                    if (isMine(m) && m.msg_type !== 'call') {
                        sub.append(tick(m, c));
                    }

                    if (m.msg_type === 'call' && callText(m).missed) {
                        sub.classList.add('missed');
                    }

                    const author =
                        c.type === 'group' && !isMine(m)
                            ? `${m.sender_name || ''} : `
                            : '';

                    sub.append(el('span', {
                        className: 'ellipsis',
                        textContent: author + preview(m)
                    }));
                } else {
                    sub.append('Aucun message');
                }

                const time = m
                    ? (
                        dayLabel(m.created_at) === 'aujourd’hui'
                            ? clock(m.created_at)
                            : dayLabel(m.created_at)
                    )
                    : '';

                const unread = Number(c.unread || 0);

                const item = el(
                    'button',
                    {
                        type: 'button',
                        className:
                            `item${Number(c.id) === Number(state.activeId) ? ' active' : ''}` +
                            `${unread ? ' unread' : ''}`
                    },
                    avatar,
                    el(
                        'div',
                        { className: 'item-body' },
                        el(
                            'div',
                            { className: 'item-line' },
                            el('span', {
                                className: 'item-title ellipsis',
                                textContent: c.title || 'Discussion'
                            }),
                            el('span', {
                                className: 'item-time',
                                textContent: time
                            })
                        ),
                        el(
                            'div',
                            { className: 'item-line' },
                            sub,
                            unread
                                ? el('span', {
                                    className: 'badge',
                                    textContent: unread > 99 ? '99+' : unread
                                })
                                : null
                        )
                    )
                );

                item.dataset.id = c.id;
                item.onclick = () => open(c.id);

                return item;
            })
        );

        if (!items.length) {
            $('convList').append(el('div', {
                className: 'empty',
                textContent:
                    filter === 'unread'
                        ? 'Aucun message non lu.'
                        : 'Aucune discussion. Utilisez « Contacts et invitations ».'
            }));
        }

        const total = (state.conversations || []).reduce(
            (sum, c) => sum + Number(c.unread || 0),
            0
        );

        document.title =
            `${total ? `(${total}) ` : ''}BROADCASTGROUP • Messagerie`;
    }

    // ------------------------------------------------------------
    // Présence
    // ------------------------------------------------------------

    function presenceText(user) {
        if (!user) return '';

        if (user.online) return 'en ligne';

        if (!user.last_seen) return 'hors ligne';

        return `vu ${dayLabel(user.last_seen)} à ${clock(user.last_seen)}`;
    }

    async function contactAction(method, url, body) {
        try {
            const res = await fetch(url, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: body ? JSON.stringify(body) : undefined
            });
            const data = await res.json();

            if (!res.ok) toast(data.error || 'Action impossible.');

            await refresh();
        } catch (error) {
            console.error(error);
            toast('Action impossible.');
        }
    }

    function contactRow(u) {
        const avatar = el('div', { className: 'avatar' });
        paintAvatar(avatar, u.username, u.avatar_color, u.online);

        const button = (textContent, className, onclick) =>
            el('button', {
                type: 'button',
                className: `action ${className}`,
                textContent,
                onclick: e => {
                    e.stopPropagation();
                    onclick();
                }
            });

        const actions = [];

        if (u.relation === 'none') {
            actions.push(button('Inviter', 'primary', () =>
                contactAction('POST', '/api/contacts', { userId: u.id })));
        } else if (u.relation === 'sent') {
            actions.push(button('Annuler l’invitation', '', () =>
                contactAction('DELETE', `/api/contacts/${u.id}`)));
        } else if (u.relation === 'received') {
            actions.push(
                button('Accepter', 'primary', () =>
                    contactAction('POST', `/api/contacts/${u.id}/accept`)),
                button('Refuser', '', () =>
                    contactAction('DELETE', `/api/contacts/${u.id}`))
            );
        }

        const row = el(
            'div',
            { className: 'item contact' },
            avatar,
            el(
                'div',
                { className: 'item-body' },
                el('div', {
                    className: 'item-title ellipsis',
                    textContent: u.username
                }),
                el(
                    'div',
                    { className: 'item-sub' },
                    el('span', {
                        className: 'ellipsis',
                        textContent: `${presenceText(u)}${u.bio ? ` • ${u.bio}` : ''}`
                    })
                ),
                actions.length
                    ? el('div', { className: 'actions' }, ...actions)
                    : null
            )
        );

        if (u.relation === 'accepted') {
            row.tabIndex = 0;
            row.title = 'Envoyer un message';
            row.onclick = () => startPrivate(u.id);
        }

        return row;
    }

    function renderContacts() {
        const q = $('contactSearch').value.trim().toLowerCase();

        const list = (state.contacts || [])
            .filter(u =>
                `${u.username} ${u.bio || ''}`.toLowerCase().includes(q)
            )
            .sort((a, b) =>
                Number(b.online) - Number(a.online) ||
                a.username.localeCompare(b.username)
            );

        const sections = [
            ['Invitations reçues', u => u.relation === 'received'],
            ['Mes contacts', u => u.relation === 'accepted'],
            ['Autres membres du groupe', u => ['none', 'sent'].includes(u.relation)]
        ];

        const nodes = [];

        for (const [title, match] of sections) {
            const users = list.filter(match);

            if (users.length) {
                nodes.push(
                    el('div', {
                        className: 'section',
                        textContent: `${title} (${users.length})`
                    }),
                    ...users.map(contactRow)
                );
            }
        }

        if (!nodes.length) {
            nodes.push(el('div', {
                className: 'empty',
                textContent: 'Aucun utilisateur.'
            }));
        }

        $('contactsList').replaceChildren(...nodes);

        // Pastille sur le bouton : invitations en attente
        const pending = (state.contacts || [])
            .filter(u => u.relation === 'received').length;

        $('newChatBtn').querySelector('.badge')?.remove();

        if (pending) {
            $('newChatBtn').append(el('span', {
                className: 'badge',
                textContent: pending
            }));
        }
    }

    // ------------------------------------------------------------
    // Nouvelle discussion privée
    // ------------------------------------------------------------

    async function startPrivate(userId) {
        try {
            const res = await fetch('/api/conversations/private', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    userId: Number(userId)
                })
            });

            const data = await res.json();

            if (!res.ok || !data.ok || !data.conversationId) {
                toast(data.error || 'Impossible d’ouvrir la discussion.');
                return;
            }

            await refresh();

            $('contactsDrawer').classList.remove('open');

            const conv = findConv(data.conversationId);

            if (!conv) {
                toast('Discussion créée, mais impossible de la charger.');
                return;
            }

            open(conv.id);

        } catch (error) {
            console.error('Erreur startPrivate :', error);
            toast('Erreur lors de l’ouverture de la discussion.');
        }
    }

    // ------------------------------------------------------------
    // En-tête de la discussion
    // ------------------------------------------------------------

    function renderHeader() {
        const conv = activeConv();

        if (!conv) return;

        const other = findContact(conv.other_id);

        paintAvatar(
            $('chatAvatar'),
            conv.title,
            conv.avatar_color,
            other?.online
        );

        $('chatTitle').textContent = conv.title;

        let status;

        if (typing[conv.id]) {
            status = conv.type === 'group'
                ? `${typing[conv.id].name} écrit…`
                : 'écrit…';
        } else if (conv.type === 'group') {
            const members = conv.members || [];

            const online = members.filter(x =>
                Number(x.user_id) === Number(state.me.id) ||
                findContact(x.user_id)?.online
            ).length;

            status = `${members.length} membres • ${online} en ligne`;
        } else {
            status = presenceText(other);
        }

        $('chatStatus').textContent = status;

        $('chatStatus').classList.toggle(
            'accent',
            Boolean(typing[conv.id]) || status === 'en ligne'
        );

        const call = state.activeCalls?.[conv.id];
        const show = call && !Calls.isInCall(conv.id);

        $('joinBanner').classList.toggle('hidden', !show);

        if (show) {
            $('joinBanner').textContent =
                `${call.video ? '📹' : '📞'} Appel en cours — Rejoindre`;
        }
    }

    // ------------------------------------------------------------
    // Affichage des fichiers et médias
    // ------------------------------------------------------------

    function mediaNode(m) {
        const url = `/api/files/${encodeURIComponent(m.id)}`;
        const mime = m.file_mime || '';

        if (mime.startsWith('image/')) {
            const link = el('a', {
                href: url,
                target: '_blank',
                rel: 'noopener noreferrer'
            });

            const img = el('img', {
                className: 'media',
                src: url,
                alt: m.file_name || 'Photo'
            });

            img.onload = keepBottom;

            link.append(img);

            return link;
        }

        if (mime.startsWith('video/')) {
            return el('video', {
                className: 'media',
                src: url,
                controls: true,
                preload: 'metadata'
            });
        }

        if (mime.startsWith('audio/')) {
            return el('audio', {
                className: 'media',
                src: url,
                controls: true,
                preload: 'metadata'
            });
        }

        const link = el('a', {
            className: 'file-link',
            href: url,
            download: m.file_name || 'fichier'
        });

        link.append(
            icon('file'),
            el('span', {
                textContent: m.file_name || 'Télécharger'
            })
        );

        return link;
    }

    // ------------------------------------------------------------
    // Construction d'une bulle de message
    // ------------------------------------------------------------

    function bubble(m, conv, first) {
        const mine = isMine(m);

        const node = el('div', {
            className:
                `msg${mine ? ' me' : ''}${first ? ' first' : ''}`
        });

        if (first && !mine && conv.type === 'group') {
            const author = el('div', {
                className: 'msg-author',
                textContent: m.sender_name || 'Utilisateur'
            });

            author.style.color =
                findContact(m.sender_id)?.avatar_color ||
                'var(--primary)';

            node.append(author);
        }

        if (m.msg_type === 'call') {
            const info = callText(m);

            const log = el('button', {
                type: 'button',
                className: `call-log${info.missed ? ' missed' : ''}`,
                title: 'Rappeler'
            });

            log.append(
                icon(info.video ? 'video' : 'phone'),
                el(
                    'span',
                    {},
                    info.title,
                    el('small', {
                        textContent: info.detail || 'Appuyez pour rappeler'
                    })
                )
            );

            log.onclick = () => Calls.start(
                conv.id,
                Boolean(info.video)
            );

            node.append(log);

        } else if (
            ['file', 'image', 'video', 'audio'].includes(m.msg_type)
        ) {
            node.append(mediaNode(m));

        } else {
            node.append(el('div', {
                className: 'msg-text',
                textContent: m.content || ''
            }));
        }

        node.append(
            el(
                'div',
                { className: 'msg-meta' },
                el('span', {
                    textContent: clock(m.created_at)
                }),
                mine && m.msg_type !== 'call'
                    ? tick(m, conv)
                    : null
            )
        );

        if (m.failed) {
            node.title = 'Touchez pour réessayer';

            node.onclick = () => {
                m.failed = false;
                deliver(m);
                renderMessages();
            };
        }

        node.dataset.id = m.id || '';

        return node;
    }

    // ------------------------------------------------------------
    // Rendu des messages
    // ------------------------------------------------------------

    function renderMessages(toBottom = false) {
        const conv = activeConv();

        if (!conv) return;

        const box = $('messages');
        const scroll = box.scrollTop;

        if (toBottom) stick = true;

        const nodes = [];

        if (hasMore) {
            const older = el('button', {
                type: 'button',
                className: 'older',
                textContent: 'Voir les messages précédents'
            });

            older.onclick = loadOlder;

            nodes.push(older);
        }

        let previous = null;

        for (const m of messages) {
            const day = dayLabel(m.created_at);

            const newDay =
                !previous ||
                dayLabel(previous.created_at) !== day;

            if (newDay) {
                nodes.push(el('div', {
                    className: 'day',
                    textContent: day
                }));
            }

            if (
                m.id &&
                Number(m.id) === Number(unreadFrom)
            ) {
                nodes.push(el('div', {
                    className: 'unread-divider',
                    textContent: 'Messages non lus'
                }));
            }

            const first =
                newDay ||
                Number(previous?.sender_id) !== Number(m.sender_id);

            const signature = [
                first,
                isMine(m) ? tick(m, conv).outerHTML : '',
                m.failed,
                m.pending,
                day,
                m.msg_type
            ].join('|');

            const key = m.id || m.client_id;

            let entry = cache.get(key);

            if (!entry) {
                entry = {
                    node: bubble(m, conv, first),
                    signature
                };

                cache.set(key, entry);

            } else if (entry.signature !== signature) {
                const fresh = bubble(m, conv, first);

                const oldMedia = entry.node.querySelector(
                    'audio, video, a > img'
                )?.closest('audio, video, a');

                const newMedia = fresh.querySelector(
                    'audio, video, a > img'
                )?.closest('audio, video, a');

                if (oldMedia && newMedia) {
                    newMedia.replaceWith(oldMedia);
                }

                entry = {
                    node: fresh,
                    signature
                };

                cache.set(key, entry);
            }

            nodes.push(entry.node);
            previous = m;
        }

        if (!messages.length) {
            nodes.push(el('div', {
                className: 'empty',
                textContent: 'Aucun message pour le moment. Dites bonjour 👋'
            }));
        }

        const keep = new Set(nodes);

        [...box.children].forEach(child => {
            if (!keep.has(child)) {
                child.remove();
            }
        });

        nodes.forEach((node, i) => {
            if (box.children[i] !== node) {
                box.insertBefore(node, box.children[i] || null);
            }
        });

        if (stick) {
            keepBottom();
        } else {
            box.scrollTop = scroll;
        }
    }

    // ------------------------------------------------------------
    // Chargement des messages depuis le serveur
    // ------------------------------------------------------------

    async function fetchMessages(convId, before) {
        const url =
            `/api/conversations/${encodeURIComponent(convId)}/messages` +
            (before ? `?before=${encodeURIComponent(before)}` : '');

        const res = await fetch(url);

        if (!res.ok) {
            throw new Error('Impossible de charger les messages.');
        }

        const data = await res.json();

        if (!data.ok) {
            throw new Error(data.error || 'Erreur de chargement.');
        }

        return data;
    }

    async function loadOlder() {
        const convId = state.activeId;

        const firstId = messages.find(m => m.id)?.id;

        if (!firstId || !hasMore) return;

        const box = $('messages');
        const height = box.scrollHeight;

        try {
            const data = await fetchMessages(convId, firstId);

            if (Number(state.activeId) !== Number(convId)) return;

            if (
                Number(messages.find(m => m.id)?.id) !== Number(firstId)
            ) {
                return;
            }

            const existing = new Set(messages.map(m => Number(m.id)));

            const olderMessages = (data.messages || []).filter(
                m => !existing.has(Number(m.id))
            );

            messages = olderMessages.concat(messages);

            hasMore = Boolean(data.hasMore);

            stick = false;

            renderMessages();

            box.scrollTop += box.scrollHeight - height;

        } catch (error) {
            console.error(error);
            toast('Impossible de charger les anciens messages.');
        }
    }

    // ------------------------------------------------------------
    // Accusé de lecture
    // ------------------------------------------------------------

    function markRead() {
        const conv = activeConv();

        if (!conv || !isViewing(conv.id)) return;

        const last = [...messages]
            .reverse()
            .find(m => m.id);

        if (last) {
            socket.emit('message:read', {
                conversationId: Number(conv.id),
                messageId: Number(last.id)
            });
        }

        conv.unread = 0;

        renderList();
    }

    // ------------------------------------------------------------
    // Ouverture d'une discussion
    // ------------------------------------------------------------

    async function open(id) {
        const conv = findConv(id);

        if (!conv) return;

        if (state.activeId) {
            drafts[state.activeId] = $('msgInput').value;
        }

        if (recorder) {
            stopRecording(false);
        }

        const token = ++loadToken;
        const unread = Number(conv.unread || 0);

        state.activeId = conv.id;

        messages = [];
        hasMore = false;
        unreadFrom = null;

        cache.clear();

        $('messages').replaceChildren();

        $('welcome').classList.add('hidden');
        $('chat').classList.remove('hidden');
        $('app').classList.add('in-chat');
        $('emojiPicker').classList.add('hidden');

        $('msgInput').value = drafts[conv.id] || '';

        resizeInput();

        renderHeader();
        renderList();

        try {
            const data = await fetchMessages(conv.id);

            if (token !== loadToken) return;

            const loaded = new Set(
                (data.messages || []).map(m => Number(m.id))
            );

            messages = (data.messages || []).concat(
                messages.filter(m => !loaded.has(Number(m.id)))
            );

            hasMore = Boolean(data.hasMore);

            if (unread) {
                unreadFrom = messages
                    .filter(m => !isMine(m) && m.msg_type !== 'call')
                    .slice(-unread)[0]?.id;
            }

            renderMessages(true);
            markRead();

        } catch (error) {
            console.error(error);
            toast('Impossible de charger la discussion.');
        }
    }

    // ------------------------------------------------------------
    // Envoi d'un message texte
    // ------------------------------------------------------------

    function sendText() {
        const input = $('msgInput');
        const content = input.value.trim();
        const conv = activeConv();

        if (!content || !conv) return;

        const message = {
            id: null,
            client_id: `${Date.now()}-${Math.random()}`,
            conversation_id: Number(conv.id),
            sender_id: Number(state.me.id),
            sender_name: state.me.username,
            msg_type: 'text',
            content,
            created_at: new Date().toISOString(),
            pending: true,
            failed: false
        };

        messages.push(message);

        input.value = '';

        resizeInput();

        renderMessages(true);

        conv.last_message = message;

        renderList();

        deliver(message);
    }

    // ------------------------------------------------------------
    // Envoi d'un message texte au serveur
    // ------------------------------------------------------------

    function deliver(m) {
        m.pending = true;
        m.failed = false;

        renderMessages();

        socket.timeout(10000).emit(
            'message:send',
            {
                conversationId: Number(m.conversation_id),
                content: String(m.content || '').trim(),
                clientId: m.client_id
            },
            (err, res) => {
                if (err || !res?.ok || !res.message) {
                    m.pending = false;
                    m.failed = true;

                    toast(
                        res?.error ||
                        'Impossible d’envoyer le message.'
                    );

                    renderMessages();
                    renderList();

                    return;
                }

                const index = messages.findIndex(x =>
                    x.client_id === m.client_id ||
                    Number(x.id) === Number(res.message.id)
                );

                if (index !== -1) {
                    messages[index] = {
                        ...res.message,
                        pending: false,
                        failed: false
                    };

                    cache.delete(m.client_id);
                }

                const conv = findConv(m.conversation_id);

                if (conv) {
                    conv.last_message = res.message;
                }

                renderMessages();
                renderList();
            }
        );
    }

    // ------------------------------------------------------------
    // Envoi de fichiers, images, vidéos et audios
    // ------------------------------------------------------------

    function sendFile(blob, name, conversationId) {
        if (!blob || !conversationId) {
            toast('Fichier invalide.');
            return;
        }

        const maxBytes =
            Number(state.maxFileBytes) ||
            25 * 1024 * 1024;

        if (blob.size > maxBytes) {
            toast('Le fichier dépasse la taille maximale autorisée.');
            return;
        }

        const reader = new FileReader();

        reader.onerror = () => {
            toast('Impossible de lire le fichier.');
        };

        reader.onload = () => {
            socket.timeout(60000).emit(
                'file:send',
                {
                    conversationId: Number(conversationId),
                    fileName: name,
                    fileMime: blob.type || 'application/octet-stream',
                    fileData: reader.result
                },
                async (err, res) => {
                    if (err || !res?.ok || !res.message) {
                        toast(
                            res?.error ||
                            'Échec de l’envoi du fichier.'
                        );
                        return;
                    }

                    const conv = findConv(conversationId);

                    if (conv) {
                        conv.last_message = res.message;
                    }

                    if (
                        Number(state.activeId) === Number(conversationId)
                    ) {
                        const exists = messages.some(
                            m => Number(m.id) === Number(res.message.id)
                        );

                        if (!exists) {
                            messages.push(res.message);
                        }

                        renderMessages(true);
                    }

                    renderList();
                }
            );
        };

        reader.readAsDataURL(blob);
    }

    // ------------------------------------------------------------
    // Notes vocales
    // ------------------------------------------------------------

    async function startRecording() {
        const convId = state.activeId;

        if (!convId) return;

        if (!navigator.mediaDevices?.getUserMedia) {
            toast('Votre navigateur ne permet pas l’enregistrement audio.');
            return;
        }

        try {
            const stream =
                await navigator.mediaDevices.getUserMedia({
                    audio: true
                });

            const chunks = [];

            const rec = new MediaRecorder(stream);

            rec.convId = convId;

            rec.ondataavailable = e => {
                if (e.data.size) {
                    chunks.push(e.data);
                }
            };

            rec.onstop = () => {
                stream.getTracks().forEach(t => t.stop());

                if (!rec.keep) return;

                const type =
                    (rec.mimeType || 'audio/webm').split(';')[0];

                const ext = type.includes('mp4')
                    ? 'm4a'
                    : type.includes('ogg')
                        ? 'ogg'
                        : 'webm';

                const blob = new Blob(chunks, { type });

                sendFile(
                    blob,
                    `vocal-${Date.now()}.${ext}`,
                    rec.convId
                );
            };

            recorder = rec;

            rec.start();

            const startedAt = Date.now();

            $('recordTime').textContent = '0:00';

            recordTimer = setInterval(() => {
                $('recordTime').textContent =
                    duration((Date.now() - startedAt) / 1000);
            }, 500);

            $('composeRow').classList.add('hidden');
            $('recordRow').classList.remove('hidden');

        } catch (error) {
            console.error(error);
            toast('Impossible d’accéder au microphone.');
        }
    }

    function stopRecording(keep) {
        if (!recorder) return;

        recorder.keep = keep;

        if (recorder.state !== 'inactive') {
            recorder.stop();
        }

        recorder = null;

        clearInterval(recordTimer);

        $('recordRow').classList.add('hidden');
        $('composeRow').classList.remove('hidden');
    }

    // ------------------------------------------------------------
    // Redimensionnement de la zone de texte
    // ------------------------------------------------------------

    function resizeInput() {
        const input = $('msgInput');

        input.style.height = 'auto';

        input.style.height =
            `${Math.min(input.scrollHeight + 2, 120)}px`;

        const hasText = Boolean(input.value.trim());

        setIcon(
            $('sendBtn'),
            hasText ? 'send' : 'mic'
        );

        $('sendBtn').title = hasText
            ? 'Envoyer'
            : 'Note vocale';
    }

    // ------------------------------------------------------------
    // Actualisation des discussions et contacts
    // ------------------------------------------------------------

    function refresh() {
        if (refreshing) {
            refreshAgain = true;
            return refreshing;
        }

        refreshing = (async () => {
            const res = await fetch('/api/dashboard-data');

            if (res.status === 401) {
                return location.assign('/');
            }

            if (!res.ok) {
                throw new Error('Erreur dashboard-data');
            }

            const data = await res.json();

            state.conversations = data.conversations || [];
            state.contacts = data.contacts || [];

            if (
                state.activeId &&
                isViewing(state.activeId) &&
                activeConv()
            ) {
                activeConv().unread = 0;
            }

            renderList();
            renderContacts();
            renderHeader();

        })().finally(() => {
            refreshing = null;
        }).then(() => {
            if (refreshAgain) {
                refreshAgain = false;
                return refresh();
            }
        });

        return refreshing;
    }

    // ------------------------------------------------------------
    // Notifications
    // ------------------------------------------------------------

    function notify(m, conv) {
        if (
            !document.hidden ||
            !window.Notification ||
            Notification.permission !== 'granted'
        ) {
            return;
        }

        const n = new Notification(conv.title, {
            body: preview(m),
            tag: `conv-${conv.id}`
        });

        n.onclick = () => {
            window.focus();
            open(conv.id);
            n.close();
        };
    }

    // ------------------------------------------------------------
    // Réception des nouveaux messages
    // ------------------------------------------------------------

    socket.on('message:new', async m => {
        const mine = isMine(m);

        const countable =
            !mine &&
            m.msg_type !== 'call';

        if (countable) {
            socket.emit('message:delivered', {
                conversationId: Number(m.conversation_id),
                messageId: Number(m.id)
            });
        }

        let conv = findConv(m.conversation_id);

        const isNew = !conv;

        if (isNew) {
            try {
                await refresh();
            } catch (error) {
                console.error(error);
                return;
            }

            conv = findConv(m.conversation_id);

            if (!conv) return;
        }

        if (
            !conv.last_message ||
            Number(conv.last_message.id || 0) < Number(m.id || 0)
        ) {
            conv.last_message = m;
        }

        clearTyping(conv.id);

        if (Number(state.activeId) === Number(conv.id)) {
            const index = messages.findIndex(x =>
                (m.client_id && x.client_id === m.client_id) ||
                (m.id && Number(x.id) === Number(m.id))
            );

            if (index >= 0) {
                cache.delete(messages[index].client_id);
                messages[index] = m;
            } else {
                messages.push(m);
            }

            renderMessages(mine);
        }

        if (countable && isViewing(conv.id)) {
            markRead();
        } else if (countable && !isNew) {
            conv.unread = Number(conv.unread || 0) + 1;
        }

        if (countable) {
            notify(m, conv);
        }

        renderList();
    });

    // ------------------------------------------------------------
    // Mise à jour des accusés de réception
    // ------------------------------------------------------------

    function updateReceipt(r, field) {
        const conv = findConv(r.conversationId);

        if (!conv) {
            refresh();
            return;
        }

        const member = (conv.members || []).find(
            x => Number(x.user_id) === Number(r.userId)
        );

        if (!member) {
            refresh();
            return;
        }

        const messageId = Number(r.messageId);

        if (
            Number(member[field] || 0) < messageId
        ) {
            member[field] = messageId;
        }

        if (
            Number(r.userId) === Number(state.me.id) &&
            field === 'last_read_id'
        ) {
            conv.unread = 0;
        }

        renderList();

        if (Number(state.activeId) === Number(conv.id)) {
            renderMessages();
        }
    }

    socket.on('message:delivered', r => {
        updateReceipt(r, 'last_delivered_id');
    });

    socket.on('message:read', r => {
        updateReceipt(r, 'last_read_id');
    });

    // ------------------------------------------------------------
    // Présence en ligne / hors ligne
    // ------------------------------------------------------------

    socket.on('presence:changed', ({ userId, online, lastSeen }) => {
        const user = findContact(userId);

        if (!user) return;

        user.online = online;

        if (lastSeen) {
            user.last_seen = lastSeen;
        }

        renderList();
        renderContacts();
        renderHeader();
    });

    // ------------------------------------------------------------
    // Indicateur de saisie
    // ------------------------------------------------------------

    function clearTyping(convId) {
        clearTimeout(typing[convId]?.timer);
        delete typing[convId];
    }

    socket.on('typing:start', ({ conversationId, username }) => {
        clearTyping(conversationId);

        typing[conversationId] = {
            name: username || 'Utilisateur',
            timer: setTimeout(() => {
                delete typing[conversationId];
                renderList();
                renderHeader();
            }, 3000)
        };

        renderList();
        renderHeader();
    });

    socket.on('typing:stop', ({ conversationId }) => {
        clearTyping(conversationId);
        renderList();
        renderHeader();
    });

    // ------------------------------------------------------------
    // Changements dans les utilisateurs
    // ------------------------------------------------------------

    socket.on('users:changed', () => {
        if (state.me) refresh();
    });

    socket.on('contacts:invited', ({ username }) => {
        toast(`${username} vous invite à devenir contacts.`);
    });

    // ------------------------------------------------------------
    // Connexion et reconnexion Socket.IO
    // ------------------------------------------------------------

    socket.on('connect', async () => {
        if (connectedOnce) {
            try {
                await refresh();

                if (state.activeId) {
                    open(state.activeId);
                }
            } catch (error) {
                console.error('Erreur de reconnexion :', error);
            }
        }

        connectedOnce = true;
    });

    socket.on('disconnect', () => {
        $('chatStatus').textContent = 'Connexion…';
    });

    socket.on('connect_error', err => {
        if (/authentifi|Session/i.test(err.message)) {
            location.assign('/');
        }
    });

    // ------------------------------------------------------------
    // Événements de la zone de saisie
    // ------------------------------------------------------------

    $('msgInput').addEventListener('input', () => {
        resizeInput();

        if (!state.activeId) return;

        if (
            $('msgInput').value.trim() &&
            Date.now() - lastTyping > 2000
        ) {
            lastTyping = Date.now();

            socket.emit('typing:start', {
                conversationId: Number(state.activeId)
            });
        }

        if (!$('msgInput').value.trim()) {
            socket.emit('typing:stop', {
                conversationId: Number(state.activeId)
            });
        }
    });

    $('msgInput').addEventListener('keydown', e => {
        if (
            e.key === 'Enter' &&
            !e.shiftKey &&
            !e.isComposing
        ) {
            e.preventDefault();
            sendText();
        }
    });

    $('msgInput').addEventListener('blur', () => {
        if (state.activeId) {
            socket.emit('typing:stop', {
                conversationId: Number(state.activeId)
            });
        }
    });

    $('sendBtn').onclick = () => {
        if ($('msgInput').value.trim()) {
            sendText();
        } else {
            startRecording();
        }
    };

    // ------------------------------------------------------------
    // Commandes des notes vocales
    // ------------------------------------------------------------

    $('cancelRecordBtn').onclick = () => stopRecording(false);
    $('sendRecordBtn').onclick = () => stopRecording(true);

    // ------------------------------------------------------------
    // Pièces jointes
    // ------------------------------------------------------------

    $('attachBtn').onclick = () => {
        $('fileInput').click();
    };

    $('fileInput').onchange = e => {
        const file = e.target.files[0];

        if (file) {
            sendFile(file, file.name, state.activeId);
        }

        e.target.value = '';
    };

    // ------------------------------------------------------------
    // Recherche et navigation
    // ------------------------------------------------------------

    $('searchInput').oninput = renderList;
    $('contactSearch').oninput = renderContacts;

    $('newChatBtn').onclick = () => {
        renderContacts();
        $('contactsDrawer').classList.add('open');
    };

    // Toucher le nom d'un groupe affiche ses membres
    $('chatTitle').parentElement.onclick = () => {
        if (activeConv()?.type === 'group') {
            $('app').classList.remove('in-chat');
            $('newChatBtn').click();
        }
    };

    $('closeDrawerBtn').onclick = () => {
        if (state.activeId) $('app').classList.add('in-chat');
        $('contactsDrawer').classList.remove('open');
    };

    $('chips').onclick = e => {
        const target = e.target.closest('[data-filter]');

        if (!target) return;

        filter = target.dataset.filter;

        [...$('chips').children].forEach(c => {
            c.classList.toggle('active', c === target);
        });

        renderList();
    };

    $('backBtn').onclick = () => {
        drafts[state.activeId] = $('msgInput').value;

        if (recorder) {
            stopRecording(false);
        }

        if (state.activeId) {
            socket.emit('typing:stop', {
                conversationId: Number(state.activeId)
            });
        }

        state.activeId = null;

        loadToken++;

        $('app').classList.remove('in-chat');
        $('chat').classList.add('hidden');
        $('welcome').classList.remove('hidden');

        renderList();
    };

    // ------------------------------------------------------------
    // Appels audio et vidéo
    // La gestion des appels reste dans calls.js
    // ------------------------------------------------------------

    $('audioCallBtn').onclick = () => {
        if (state.activeId) {
            Calls.start(state.activeId, false);
        }
    };

    $('videoCallBtn').onclick = () => {
        if (state.activeId) {
            Calls.start(state.activeId, true);
        }
    };

    $('joinBanner').onclick = () => {
        if (state.activeId) {
            Calls.join(state.activeId);
        }
    };

    // ------------------------------------------------------------
    // Déconnexion
    // ------------------------------------------------------------

    $('logoutBtn').onclick = async () => {
        Calls.hangup();

        await fetch('/api/logout', {
            method: 'POST'
        });

        location.assign('/');
    };

    document.addEventListener('visibilitychange', markRead);

    // ------------------------------------------------------------
    // Émojis
    // ------------------------------------------------------------

    const EMOJIS = [
        [
            '😀',
            '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 🤩 😘 😋 😛 😜 🤪 🤗 🤭 🤫 🤔 😐 😏 🙄 😴 😷 🤒 🥳 😎 🤓 😕 😮 😳 🥺 😨 😢 😭 😱 😞 😩 😤 😡'
        ],
        [
            '👍',
            '👍 👎 👌 ✌️ 🤞 🤙 👈 👉 👆 👇 ✋ 👋 🤝 💪 🙏 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💕 💖 🔥 ✨ 💯'
        ],
        [
            '🎉',
            '🎉 🎈 🎂 🎁 🏆 ⚽ 🏀 🎮 🎵 🎤 🎧 🎬 📸 💻 📱 📞 📧 💬 💡 📌 ✅ ❌ ⚠️ 🚀 🌍 ☀️ 🌙 ⭐ ⚡ ☔'
        ]
    ];

    function renderEmojis(active = 0) {
        $('emojiTabs').replaceChildren(
            ...EMOJIS.map(([label], i) => {
                const tab = el('button', {
                    type: 'button',
                    textContent: label,
                    className: i === active ? 'active' : ''
                });

                tab.onclick = e => {
                    e.stopPropagation();
                    renderEmojis(i);
                };

                return tab;
            })
        );

        $('emojiGrid').replaceChildren(
            ...EMOJIS[active][1].split(' ').map(emoji => {
                const button = el('button', {
                    type: 'button',
                    textContent: emoji
                });

                button.onclick = () => {
                    const input = $('msgInput');

                    input.setRangeText(
                        emoji,
                        input.selectionStart,
                        input.selectionEnd,
                        'end'
                    );

                    resizeInput();
                    input.focus();
                };

                return button;
            })
        );
    }

    renderEmojis();

    $('emojiBtn').onclick = () => {
        $('emojiPicker').classList.toggle('hidden');
    };

    document.addEventListener('click', e => {
        if (
            !$('emojiPicker').contains(e.target) &&
            !$('emojiBtn').contains(e.target)
        ) {
            $('emojiPicker').classList.add('hidden');
        }
    });

    // ------------------------------------------------------------
    // Démarrage de la messagerie
    // ------------------------------------------------------------

    (async () => {
        const res = await fetch('/api/me');

        if (!res.ok) {
            return location.assign('/');
        }

        const data = await res.json();

        state.me = data.user;
        state.iceServers = data.iceServers;
        state.maxFileBytes = data.maxFileBytes;

        $('myName').textContent = state.me.username;

        paintAvatar(
            $('myAvatar'),
            state.me.username,
            state.me.avatar_color
        );

        await refresh();

    })().catch(error => {
        console.error('Erreur initialisation Chat :', error);
        toast('Impossible de charger vos discussions.');
    });

    // ------------------------------------------------------------
    // Fonctions accessibles aux autres modules
    // ------------------------------------------------------------

    return {
        open,
        refresh,
        refreshCallUi: () => {
            if (state.me) {
                renderList();
                renderHeader();
            }
        }
    };

})();
