
require('dotenv').config();

const express = require('express');
const http = require('http');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { Server } = require('socket.io');

const createCallManager = require('./calls');
const { pool, initDatabase } = require('./db');

const app = express();
const server = http.createServer(app);

// En ligne, l'hébergeur sert de relais : nécessaire pour voir l'adresse réelle de chacun
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;
// En ligne, une clé secrète est obligatoire. Sans elle, une clé aléatoire est
// générée à chaque démarrage (les utilisateurs devront alors se reconnecter).
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
    console.warn('ATTENTION : JWT_SECRET absent. Ajoutez-le dans les variables d’environnement.');
}
const JWT_SECRET = process.env.JWT_SECRET ||
    (process.env.NODE_ENV === 'production'
        ? require('crypto').randomBytes(48).toString('hex')
        : 'cle-de-developpement-locale');
const COOKIE_NAME = 'bc_token';
const SESSION_DAYS = 7;
const MAX_FILE_BYTES = (Number(process.env.MAX_FILE_MB) || 25) * 1024 * 1024;
const PAGE_SIZE = 50;

// --------------------------------------------------
// 2. SOCKET.IO ET EXPRESS
// --------------------------------------------------

const io = new Server(server, {
    transports: ['websocket', 'polling'],
    maxHttpBufferSize: MAX_FILE_BYTES + 1024 * 1024
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// --------------------------------------------------
// 3. FONCTIONS UTILITAIRES
// --------------------------------------------------

const userRoom = (id) => `user_${id}`;

function createToken(user) {
    return jwt.sign(
        {
            id: user.id,
            username: user.username
        },
        JWT_SECRET,
        { expiresIn: `${SESSION_DAYS}d` }
    );
}

function setSessionCookie(res, token) {
    res.cookie(COOKIE_NAME, token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000
    });
}

function clearSessionCookie(res) {
    res.clearCookie(COOKIE_NAME, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax'
    });
}

function verifyToken(token) {
    try {
        return jwt.verify(token, JWT_SECRET);
    } catch {
        return null;
    }
}

function requireAuth(req, res, next) {
    const token = req.cookies[COOKIE_NAME];
    const decoded = token ? verifyToken(token) : null;

    if (!decoded) {
        return res.status(401).json({
            ok: false,
            error: 'Authentification requise.'
        });
    }

    req.user = decoded;
    next();
}

function asyncRoute(handler) {
    return (req, res, next) => {
        Promise.resolve(handler(req, res, next)).catch(next);
    };
}

async function getMembers(conversationId) {
    const [rows] = await pool.query(
        `SELECT user_id
         FROM conversation_members
         WHERE conversation_id = ?`,
        [conversationId]
    );

    return rows.map(row => Number(row.user_id));
}

async function isMember(conversationId, userId) {
    const [rows] = await pool.query(
        `SELECT 1
         FROM conversation_members
         WHERE conversation_id = ? AND user_id = ?
         LIMIT 1`,
        [conversationId, userId]
    );

    return rows.length > 0;
}

// Envoi à tous les membres, même si la discussion vient d'être créée
async function emitToConversation(conversationId, event, payload, exceptSocket = null) {
    const members = await getMembers(conversationId);
    if (!members.length) return;
    const rooms = members.map(userRoom);
    const target = exceptSocket ? exceptSocket.to(rooms) : io.to(rooms);
    target.emit(event, payload);
}

async function ensureInGeneralGroup(userId) {
    const connection = await pool.getConnection();

    try {
        await connection.beginTransaction();

        const [groups] = await connection.query(
            `SELECT id
             FROM conversations
             WHERE type = 'group' AND title = 'Groupe Général'
             ORDER BY id ASC
             LIMIT 1
             FOR UPDATE`
        );

        let groupId;

        if (groups.length) {
            groupId = groups[0].id;
        } else {
            const [created] = await connection.query(
                `INSERT INTO conversations
                    (type, title, description, created_by)
                 VALUES ('group', 'Groupe Général',
                    'Discussion générale des membres', ?)`,
                [userId]
            );

            groupId = created.insertId;
        }

        await connection.query(
            `INSERT IGNORE INTO conversation_members
                (conversation_id, user_id, role)
             VALUES (?, ?, 'member')`,
            [groupId, userId]
        );

        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

const MESSAGE_FIELDS = `
    m.id,
    m.conversation_id,
    m.sender_id,
    m.msg_type,
    m.content,
    m.file_name,
    m.file_mime,
    m.created_at,
    u.username AS sender_name
`;

async function postMessage(
    conversationId,
    senderId,
    msgType,
    content,
    fileName = null,
    fileMime = null,
    fileData = null,
    clientId = null
) {
    const [result] = await pool.query(
        `INSERT INTO messages
            (conversation_id, sender_id, msg_type, content,
             file_name, file_mime, file_data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
            conversationId,
            senderId,
            msgType,
            content || '',
            fileName,
            fileMime,
            fileData
        ]
    );

    const [rows] = await pool.query(
        `SELECT ${MESSAGE_FIELDS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.id = ?`,
        [result.insertId]
    );

    // client_id permet à l'envoyeur de reconnaître son message (évite le doublon)
    const message = { ...rows[0], client_id: clientId };

    await emitToConversation(conversationId, 'message:new', message);

    return message;
}

// --------------------------------------------------
// 4. LIMITATION SIMPLE DES TENTATIVES
// --------------------------------------------------

const attempts = new Map();

function rateLimit(req, res, next) {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const period = 15 * 60 * 1000;
    const max = 20;

    let record = attempts.get(key);

    if (!record || now - record.start > period) {
        record = { start: now, count: 0 };
    }

    record.count++;
    attempts.set(key, record);

    if (record.count > max) {
        return res.status(429).json({
            ok: false,
            error: 'Trop de tentatives. Réessayez plus tard.'
        });
    }

    next();
}

// --------------------------------------------------
// 5. PAGES
// --------------------------------------------------

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/dashboard', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.get('/contacts.html', (req, res) => {
    res.redirect('/contact.html');
});

// --------------------------------------------------
// 6. INSCRIPTION
// --------------------------------------------------

app.post('/api/register', rateLimit, asyncRoute(async (req, res) => {
    const { username, email, password, fullName, bio } = req.body;

    if (!username || !email || !password) {
        return res.status(400).json({
            ok: false,
            error: 'Nom utilisateur, adresse e-mail et mot de passe requis.'
        });
    }

    if (String(password).length < 6) {
        return res.status(400).json({
            ok: false,
            error: 'Le mot de passe doit contenir au moins 6 caractères.'
        });
    }

    const [existing] = await pool.query(
        'SELECT id FROM users WHERE username = ? OR email = ? LIMIT 1',
        [username.trim(), email.trim().toLowerCase()]
    );

    if (existing.length) {
        return res.status(409).json({
            ok: false,
            error: 'Ce nom utilisateur ou cette adresse e-mail existe déjà.'
        });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const [result] = await pool.query(
        `INSERT INTO users
            (username, email, password_hash, full_name, bio)
         VALUES (?, ?, ?, ?, ?)`,
        [
            username.trim(),
            email.trim().toLowerCase(),
            passwordHash,
            fullName || username.trim(),
            String(bio || '').trim().slice(0, 180) || null
        ]
    );

    const user = {
        id: result.insertId,
        username: username.trim()
    };

    await ensureInGeneralGroup(user.id);

    setSessionCookie(res, createToken(user));
    io.emit('users:changed');

    res.status(201).json({
        ok: true,
        user
    });
}));

// --------------------------------------------------
// 7. CONNEXION
// --------------------------------------------------

app.post('/api/login', rateLimit, asyncRoute(async (req, res) => {
    const { email, password } = req.body;

    if (!email || !password) {
        return res.status(400).json({
            ok: false,
            error: 'Adresse e-mail et mot de passe requis.'
        });
    }

    const [rows] = await pool.query(
        `SELECT id, username, email, password_hash
         FROM users
         WHERE email = ?
         LIMIT 1`,
        [email.trim().toLowerCase()]
    );

    if (!rows.length) {
        return res.status(401).json({
            ok: false,
            error: 'Identifiants incorrects.'
        });
    }

    const user = rows[0];
    const valid = await bcrypt.compare(password, user.password_hash);

    if (!valid) {
        return res.status(401).json({
            ok: false,
            error: 'Identifiants incorrects.'
        });
    }

    await ensureInGeneralGroup(user.id);

    setSessionCookie(res, createToken(user));

    res.json({
        ok: true,
        user: {
            id: user.id,
            username: user.username,
            email: user.email
        }
    });
}));

// --------------------------------------------------
// 8. DÉCONNEXION
// --------------------------------------------------

app.post('/api/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
});

// --------------------------------------------------
// 9. UTILISATEUR CONNECTÉ
// --------------------------------------------------

app.get('/api/me', requireAuth, asyncRoute(async (req, res) => {
    const [rows] = await pool.query(
        `SELECT id, username, email, full_name, bio, avatar_color, last_seen
         FROM users
         WHERE id = ?`,
        [req.user.id]
    );

    if (!rows.length) {
        return res.status(404).json({
            ok: false,
            error: 'Utilisateur introuvable.'
        });
    }

    res.json({
        ok: true,
        user: rows[0],
        maxFileBytes: MAX_FILE_BYTES,
        iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            ...(process.env.TURN_URL ? [{
                urls: process.env.TURN_URL,
                username: process.env.TURN_USERNAME,
                credential: process.env.TURN_PASSWORD
            }] : [])
        ]
    });
}));

// --------------------------------------------------
// 10. DONNÉES DU TABLEAU DE BORD
// --------------------------------------------------

// Relation entre deux utilisateurs, quel que soit celui qui a invité
async function findContactRows(a, b) {
    const [rows] = await pool.query(
        `SELECT requester_id, addressee_id, status
         FROM contacts
         WHERE (requester_id = ? AND addressee_id = ?)
            OR (requester_id = ? AND addressee_id = ?)`,
        [a, b, b, a]
    );
    return rows;
}

app.get('/api/dashboard-data', requireAuth, asyncRoute(async (req, res) => {
    const userId = Number(req.user.id);

    // Tous les utilisateurs, avec leur relation envers moi
    const [users] = await pool.query(
        `SELECT id, username, bio, avatar_color, last_seen
         FROM users
         WHERE id <> ?
         ORDER BY username`,
        [userId]
    );

    const [links] = await pool.query(
        `SELECT requester_id, addressee_id, status
         FROM contacts
         WHERE requester_id = ? OR addressee_id = ?`,
        [userId, userId]
    );

    const relations = new Map();
    for (const link of links) {
        const mine = Number(link.requester_id) === userId;
        const otherId = Number(mine ? link.addressee_id : link.requester_id);

        if (link.status === 'accepted') {
            relations.set(otherId, 'accepted');
        } else if (link.status === 'pending' && relations.get(otherId) !== 'accepted') {
            relations.set(otherId, mine ? 'sent' : 'received');
        }
    }

    const contacts = users.map(u => ({
        ...u,
        online: onlineUsers.has(Number(u.id)),
        relation: relations.get(Number(u.id)) || 'none'
    }));

    const [conversations] = await pool.query(
        `SELECT c.id, c.type, c.title,
            (SELECT COUNT(*) FROM messages m
             WHERE m.conversation_id = c.id
               AND m.id > cm.last_read_id
               AND m.sender_id <> cm.user_id
               AND m.msg_type <> 'call') AS unread,
            (SELECT MAX(id) FROM messages m
             WHERE m.conversation_id = c.id) AS last_id
         FROM conversations c
         JOIN conversation_members cm ON cm.conversation_id = c.id
         WHERE cm.user_id = ?`,
        [userId]
    );

    const ids = conversations.map(c => c.id);
    const lastIds = conversations.map(c => c.last_id).filter(Boolean);

    const [members] = ids.length ? await pool.query(
        `SELECT conversation_id, user_id, last_delivered_id, last_read_id
         FROM conversation_members
         WHERE conversation_id IN (?)`,
        [ids]
    ) : [[]];

    const [lastMessages] = lastIds.length ? await pool.query(
        `SELECT ${MESSAGE_FIELDS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.id IN (?)`,
        [lastIds]
    ) : [[]];

    for (const c of conversations) {
        c.unread = Number(c.unread);
        c.members = members.filter(m => m.conversation_id === c.id);
        c.last_message = lastMessages.find(m => m.id === c.last_id) || null;
        delete c.last_id;

        if (c.type === 'private') {
            const member = c.members.find(m => Number(m.user_id) !== userId);
            const other = contacts.find(u => u.id === member?.user_id);
            c.other_id = other?.id || null;
            c.title = other?.username || 'Discussion';
            c.avatar_color = other?.avatar_color;
        }
    }

    res.json({ ok: true, contacts, conversations });
}));

// --------------------------------------------------
// 11. INVITATIONS DE CONTACT
// --------------------------------------------------

function notifyContacts(...userIds) {
    for (const id of userIds) {
        io.to(userRoom(id)).emit('users:changed');
    }
}

// Inviter un utilisateur
app.post('/api/contacts', requireAuth, asyncRoute(async (req, res) => {
    const myId = Number(req.user.id);
    const targetId = Number(req.body.userId);

    if (!targetId || targetId === myId) {
        return res.status(400).json({ ok: false, error: 'Utilisateur invalide.' });
    }

    const [users] = await pool.query('SELECT id FROM users WHERE id = ?', [targetId]);

    if (!users.length) {
        return res.status(404).json({ ok: false, error: 'Utilisateur introuvable.' });
    }

    const rows = await findContactRows(myId, targetId);
    const active = rows.find(r => r.status === 'accepted' || r.status === 'pending');

    if (rows.some(r => r.status === 'blocked')) {
        return res.status(403).json({ ok: false, error: 'Invitation impossible.' });
    }

    if (!active) {
        // Efface un ancien refus avant de réinviter
        await pool.query(
            `DELETE FROM contacts
             WHERE (requester_id = ? AND addressee_id = ?)
                OR (requester_id = ? AND addressee_id = ?)`,
            [myId, targetId, targetId, myId]
        );
        await pool.query(
            `INSERT INTO contacts (requester_id, addressee_id, status)
             VALUES (?, ?, 'pending')`,
            [myId, targetId]
        );
        io.to(userRoom(targetId)).emit('contacts:invited', { username: req.user.username });
    }

    notifyContacts(myId, targetId);
    res.json({ ok: true });
}));

// Accepter une invitation reçue
app.post('/api/contacts/:id/accept', requireAuth, asyncRoute(async (req, res) => {
    const requesterId = Number(req.params.id);
    const myId = Number(req.user.id);

    const [result] = await pool.query(
        `UPDATE contacts SET status = 'accepted'
         WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'`,
        [requesterId, myId]
    );

    if (!result.affectedRows) {
        return res.status(404).json({ ok: false, error: 'Invitation introuvable.' });
    }

    notifyContacts(requesterId, myId);
    res.json({ ok: true });
}));

// Refuser une invitation reçue, ou annuler une invitation envoyée
app.delete('/api/contacts/:id', requireAuth, asyncRoute(async (req, res) => {
    const otherId = Number(req.params.id);
    const myId = Number(req.user.id);

    await pool.query(
        `DELETE FROM contacts
         WHERE status = 'pending'
           AND ((requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?))`,
        [myId, otherId, otherId, myId]
    );

    notifyContacts(otherId, myId);
    res.json({ ok: true });
}));

// --------------------------------------------------
// 13. CRÉER OU RÉCUPÉRER UNE CONVERSATION PRIVÉE
// --------------------------------------------------

app.post('/api/conversations/private', requireAuth, asyncRoute(async (req, res) => {
    const myId = Number(req.user.id);
    const otherId = Number(req.body.userId);

    if (!otherId || otherId === myId) {
        return res.status(400).json({
            ok: false,
            error: 'Utilisateur invalide.'
        });
    }

    const [users] = await pool.query(
        'SELECT id FROM users WHERE id = ?',
        [otherId]
    );

    if (!users.length) {
        return res.status(404).json({
            ok: false,
            error: 'Utilisateur introuvable.'
        });
    }

    const [existing] = await pool.query(
        `SELECT c.id
         FROM conversations c
         JOIN conversation_members a
           ON a.conversation_id = c.id AND a.user_id = ?
         JOIN conversation_members b
           ON b.conversation_id = c.id AND b.user_id = ?
         WHERE c.type = 'private'
         LIMIT 1`,
        [myId, otherId]
    );

    if (existing.length) {
        return res.json({
            ok: true,
            conversationId: existing[0].id
        });
    }

    const links = await findContactRows(myId, otherId);

    if (!links.some(r => r.status === 'accepted')) {
        return res.status(403).json({
            ok: false,
            error: 'Cette personne doit d’abord accepter votre invitation.'
        });
    }

    const connection = await pool.getConnection();

    try {
        await connection.beginTransaction();

        const [created] = await connection.query(
            `INSERT INTO conversations (type, created_by)
             VALUES ('private', ?)`,
            [myId]
        );

        const conversationId = created.insertId;

        await connection.query(
            `INSERT INTO conversation_members
                (conversation_id, user_id, role)
             VALUES (?, ?, 'member'), (?, ?, 'member')`,
            [conversationId, myId, conversationId, otherId]
        );

        await connection.commit();

        notifyContacts(myId, otherId);

        res.json({ ok: true, conversationId });
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}));

// --------------------------------------------------
// 14. RÉCUPÉRER LES MESSAGES D'UNE CONVERSATION
// --------------------------------------------------

app.get('/api/conversations/:id/messages', requireAuth, asyncRoute(async (req, res) => {
    const conversationId = Number(req.params.id);
    const userId = Number(req.user.id);
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;

    if (!await isMember(conversationId, userId)) {
        return res.status(403).json({
            ok: false,
            error: 'Accès interdit à cette conversation.'
        });
    }

    const [messages] = await pool.query(
        `SELECT ${MESSAGE_FIELDS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.conversation_id = ?
           AND m.id < ?
         ORDER BY m.id DESC
         LIMIT ?`,
        [conversationId, before, PAGE_SIZE + 1]
    );

    const hasMore = messages.length > PAGE_SIZE;

    res.json({
        ok: true,
        messages: messages.slice(0, PAGE_SIZE).reverse(),
        hasMore
    });
}));

// --------------------------------------------------
// 15. TÉLÉCHARGER UN FICHIER
// --------------------------------------------------

app.get('/api/files/:id', requireAuth, asyncRoute(async (req, res) => {
    const messageId = Number(req.params.id);

    const [rows] = await pool.query(
        `SELECT m.conversation_id, m.file_name, m.file_mime, m.file_data
         FROM messages m
         WHERE m.id = ?`,
        [messageId]
    );

    if (!rows.length || !rows[0].file_data) {
        return res.status(404).json({
            ok: false,
            error: 'Fichier introuvable.'
        });
    }

    const file = rows[0];

    if (!await isMember(file.conversation_id, req.user.id)) {
        return res.status(403).json({
            ok: false,
            error: 'Accès interdit.'
        });
    }

    const base64 = file.file_data.replace(/^data:.*?;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');

    res.setHeader('Content-Type', file.file_mime || 'application/octet-stream');
    res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(file.file_name || 'fichier')}`
    );

    res.send(buffer);
}));

// --------------------------------------------------
// 16. AUTHENTIFICATION SOCKET.IO
// --------------------------------------------------

io.use((socket, next) => {
    const cookies = socket.handshake.headers.cookie || '';
    const tokenCookie = cookies
        .split(';')
        .map(item => item.trim())
        .find(item => item.startsWith(`${COOKIE_NAME}=`));

    if (!tokenCookie) {
        return next(new Error('Authentification requise.'));
    }

    const token = decodeURIComponent(tokenCookie.split('=').slice(1).join('='));
    const decoded = verifyToken(token);

    if (!decoded) {
        return next(new Error('Session invalide.'));
    }

    socket.user = decoded;
    next();
});

// --------------------------------------------------
// 17. GESTION DES APPELS
// --------------------------------------------------

const calls = createCallManager({
    io,
    pool,
    getMembers,
    postMessage
});

// --------------------------------------------------
// 18. PRÉSENCE ET SOCKETS
// --------------------------------------------------

const onlineUsers = new Map();

function broadcastPresence(userId, online) {
    io.emit('presence:changed', {
        userId,
        online,
        lastSeen: online ? null : new Date()
    });
}

io.on('connection', async (socket) => {
    const userId = Number(socket.user.id);

    socket.join(userRoom(userId));

    const count = onlineUsers.get(userId) || 0;
    onlineUsers.set(userId, count + 1);

    calls.register(socket);

    // Envoi d'un message texte
    socket.on('message:send', async (data, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};

        try {
            const conversationId = Number(data?.conversationId);
            const content = String(data?.content || '').trim();

            if (!conversationId || !content) {
                return reply({ ok: false, error: 'Message invalide.' });
            }

            if (!await isMember(conversationId, userId)) {
                return reply({ ok: false, error: 'Accès interdit.' });
            }

            const message = await postMessage(
                conversationId,
                userId,
                'text',
                content,
                null,
                null,
                null,
                data.clientId ? String(data.clientId).slice(0, 60) : null
            );

            reply({ ok: true, message });
        } catch (error) {
            console.error('Erreur message:send :', error);
            reply({ ok: false, error: 'Impossible d’envoyer le message.' });
        }
    });

    // Envoi d'un fichier sous forme de Data URL base64
    socket.on('file:send', async (data, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};

        try {
            const conversationId = Number(data?.conversationId);
            const fileName = String(data?.fileName || 'fichier');
            const fileMime = String(data?.fileMime || 'application/octet-stream');
            const fileData = String(data?.fileData || '');

            if (!conversationId || !fileData.startsWith('data:')) {
                return reply({ ok: false, error: 'Fichier invalide.' });
            }

            if (!await isMember(conversationId, userId)) {
                return reply({ ok: false, error: 'Accès interdit.' });
            }

            const base64 = fileData.replace(/^data:.*?;base64,/, '');
            const size = Buffer.byteLength(base64, 'base64');

            if (size > MAX_FILE_BYTES) {
                return reply({ ok: false, error: 'Fichier trop volumineux.' });
            }

            const type = fileMime.startsWith('image/') ? 'image'
                : fileMime.startsWith('audio/') ? 'audio'
                : fileMime.startsWith('video/') ? 'video'
                : 'file';

            const message = await postMessage(
                conversationId,
                userId,
                type,
                fileName,
                fileName,
                fileMime,
                fileData
            );

            reply({ ok: true, message });
        } catch (error) {
            console.error('Erreur file:send :', error);
            reply({ ok: false, error: 'Impossible d’envoyer le fichier.' });
        }
    });

    // Accusé de réception
    socket.on('message:delivered', async (data) => {
        try {
            const conversationId = Number(data?.conversationId);
            const messageId = Number(data?.messageId);

            if (!await isMember(conversationId, userId)) return;

            await pool.query(
                `UPDATE conversation_members
                 SET last_delivered_id = GREATEST(last_delivered_id, ?)
                 WHERE conversation_id = ? AND user_id = ?`,
                [messageId, conversationId, userId]
            );

            await emitToConversation(conversationId, 'message:delivered', {
                conversationId,
                messageId,
                userId
            }, socket);
        } catch (error) {
            console.error('Erreur accusé réception :', error);
        }
    });

    // Accusé de lecture
    socket.on('message:read', async (data) => {
        try {
            const conversationId = Number(data?.conversationId);
            const messageId = Number(data?.messageId);

            if (!await isMember(conversationId, userId)) return;

            await pool.query(
                `UPDATE conversation_members
                 SET last_read_id = GREATEST(last_read_id, ?)
                 WHERE conversation_id = ? AND user_id = ?`,
                [messageId, conversationId, userId]
            );

            await emitToConversation(conversationId, 'message:read', {
                conversationId,
                messageId,
                userId
            }, socket);
        } catch (error) {
            console.error('Erreur accusé lecture :', error);
        }
    });

    // Indicateur de saisie
    for (const event of ['typing:start', 'typing:stop']) {
        socket.on(event, async (data) => {
            try {
                const conversationId = Number(data?.conversationId);
                if (!await isMember(conversationId, userId)) return;

                await emitToConversation(conversationId, event, {
                    conversationId,
                    userId,
                    username: socket.user.username
                }, socket);
            } catch (error) {
                console.error(`Erreur ${event} :`, error);
            }
        });
    }

    socket.on('disconnect', async () => {
        const remaining = (onlineUsers.get(userId) || 1) - 1;

        if (remaining <= 0) {
            onlineUsers.delete(userId);

            await pool.query(
                'UPDATE users SET last_seen = NOW() WHERE id = ?',
                [userId]
            ).catch(console.error);

            broadcastPresence(userId, false);
        } else {
            onlineUsers.set(userId, remaining);
        }
    });

    try {
        if (count === 0) {
            broadcastPresence(userId, true);
        }

        const [memberships] = await pool.query(
            `SELECT cm.conversation_id, cm.last_delivered_id,
                    (SELECT MAX(id) FROM messages m
                     WHERE m.conversation_id = cm.conversation_id) AS last_id
             FROM conversation_members cm
             WHERE cm.user_id = ?`,
            [userId]
        );

        // Les messages arrivés pendant l'absence sont maintenant « reçus »
        for (const row of memberships) {
            if (!row.last_id || row.last_id <= row.last_delivered_id) continue;

            await pool.query(
                `UPDATE conversation_members SET last_delivered_id = ?
                 WHERE conversation_id = ? AND user_id = ?`,
                [row.last_id, row.conversation_id, userId]
            );
            await emitToConversation(row.conversation_id, 'message:delivered', {
                conversationId: row.conversation_id,
                messageId: row.last_id,
                userId
            }, socket);
        }

        await calls.syncSocket(socket, memberships.map(row => Number(row.conversation_id)));
    } catch (error) {
        console.error('Erreur initialisation socket :', error);
    }
});

// --------------------------------------------------
// 19. ERREURS ET ROUTE 404
// --------------------------------------------------

app.use((req, res) => {
    res.status(404).json({
        ok: false,
        error: 'Ressource introuvable.'
    });
});

app.use((err, req, res, next) => {
    console.error('Erreur serveur :', err);

    if (res.headersSent) return next(err);

    res.status(500).json({
        ok: false,
        error: 'Une erreur interne est survenue.'
    });
});

// --------------------------------------------------
// 20. DÉMARRAGE
// --------------------------------------------------

initDatabase()
    .then(() => {
        server.listen(PORT, () => {
            console.log(`BroadCastGroup démarré sur http://localhost:${PORT}`);
        });
    })
    .catch((error) => {
        console.error('Impossible de démarrer le serveur :', error);
        process.exit(1);
    });
