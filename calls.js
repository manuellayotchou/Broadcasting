
// ==================================================
// BroadCastGroup - Gestion des appels audio / vidéo
// Signalisation WebRTC avec Socket.IO
// ==================================================

const crypto = require('crypto');

const RING_TIMEOUT_MS = Number(process.env.RING_TIMEOUT_MS) || 35000;
const MAX_PARTICIPANTS = 8;

module.exports = function createCallManager({
    io,
    pool,
    getMembers,
    postMessage
}) {
    // Une conversation ne peut avoir qu'un appel actif.
    const calls = new Map();

    const userRoom = (id) => `user_${id}`;

    function emitToUsers(userIds, event, payload) {
        for (const id of userIds) {
            io.to(userRoom(id)).emit(event, payload);
        }
    }

    function findCallOfUser(userId) {
        for (const call of calls.values()) {
            for (const participantId of call.participants.values()) {
                if (Number(participantId) === Number(userId)) {
                    return call;
                }
            }
        }

        return null;
    }

    function publicCall(call) {
        return {
            callId: call.id,
            conversationId: call.convId,
            video: call.video,
            isGroup: call.isGroup,
            title: call.title,
            callerId: call.caller.id,
            callerName: call.caller.name,
            answeredAt: call.answeredAt
        };
    }

    async function logCall(call, status, duration = 0) {
        const content = JSON.stringify({
            callId: call.id,
            video: call.video,
            status,
            duration
        });

        await postMessage(
            call.convId,
            call.caller.id,
            'call',
            content
        );
    }

    async function endCall(call, status) {
        // Évite de terminer deux fois le même appel.
        if (calls.get(call.convId) !== call) {
            return;
        }

        calls.delete(call.convId);

        if (call.timer) {
            clearTimeout(call.timer);
            call.timer = null;
        }

        const duration = call.answeredAt
            ? Math.max(0, Math.round((Date.now() - call.answeredAt) / 1000))
            : 0;

        const finalStatus = call.answeredAt ? 'answered' : status;

        // Libération des sockets participants.
        for (const socketId of call.participants.keys()) {
            const socket = io.sockets.sockets.get(socketId);

            if (socket) {
                socket.data.callConvId = null;
            }
        }

        try {
            const members = await getMembers(call.convId);

            emitToUsers(members, 'call:ended', {
                callId: call.id,
                conversationId: call.convId,
                status: finalStatus,
                duration
            });

            await logCall(call, finalStatus, duration);
        } catch (error) {
            console.error('Erreur lors de la fermeture de l’appel :', error);
        }
    }

    function addParticipant(call, socket) {
        const userId = Number(socket.user.id);

        const peers = [...call.participants.entries()].map(
            ([socketId, participantId]) => ({
                socketId,
                userId: participantId,
                name: call.names.get(participantId) || 'Utilisateur'
            })
        );

        call.participants.set(socket.id, userId);
        call.names.set(userId, socket.user.username);

        call.ringing.delete(userId);
        socket.data.callConvId = call.convId;

        return peers;
    }

    async function joinCall(socket, call) {
        const userId = Number(socket.user.id);

        if (findCallOfUser(userId)) {
            return {
                ok: false,
                error: 'Vous participez déjà à un appel.'
            };
        }

        if (call.participants.size >= MAX_PARTICIPANTS) {
            return {
                ok: false,
                error: 'Le nombre maximal de participants est atteint.'
            };
        }

        const peers = addParticipant(call, socket);

        // Le premier participant autre que l'appelant répond à l'appel.
        if (userId !== call.caller.id && !call.answeredAt) {
            call.answeredAt = Date.now();

            if (call.timer) {
                clearTimeout(call.timer);
                call.timer = null;
            }
        }

        io.to(userRoom(userId)).emit('call:handled', {
            callId: call.id
        });

        for (const peer of peers) {
            io.to(peer.socketId).emit('call:peer-joined', {
                callId: call.id,
                socketId: socket.id,
                userId,
                name: socket.user.username,
                answeredAt: call.answeredAt
            });
        }

        return {
            ok: true,
            call: publicCall(call),
            peers
        };
    }

    async function startCall(socket, data) {
        const conversationId = Number(data?.conversationId);
        const userId = Number(socket.user.id);
        const video = Boolean(data?.video);

        if (!conversationId) {
            return {
                ok: false,
                error: 'Identifiant de conversation invalide.'
            };
        }

        const members = await getMembers(conversationId);

        if (!members.includes(userId)) {
            return {
                ok: false,
                error: 'Vous ne faites pas partie de cette conversation.'
            };
        }

        // Si un appel existe déjà dans cette conversation,
        // l'utilisateur peut le rejoindre.
        const existingCall = calls.get(conversationId);

        if (existingCall) {
            return joinCall(socket, existingCall);
        }

        if (findCallOfUser(userId)) {
            return {
                ok: false,
                error: 'Vous êtes déjà dans un autre appel.'
            };
        }

        const [conversations] = await pool.query(
            `SELECT id, type, title
             FROM conversations
             WHERE id = ?
             LIMIT 1`,
            [conversationId]
        );

        if (!conversations.length) {
            return {
                ok: false,
                error: 'Conversation introuvable.'
            };
        }

        const conversation = conversations[0];
        const isGroup = conversation.type === 'group';

        const otherMembers = members.filter(id => id !== userId);

        if (!otherMembers.length) {
            return {
                ok: false,
                error: 'Aucun autre membre dans cette conversation.'
            };
        }

        // Pour une conversation privée, vérifier si le correspondant
        // participe déjà à un autre appel.
        if (!isGroup) {
            const otherCall = findCallOfUser(otherMembers[0]);

            if (otherCall) {
                await postMessage(
                    conversationId,
                    userId,
                    'call',
                    JSON.stringify({
                        video,
                        status: 'busy',
                        duration: 0
                    })
                );

                return {
                    ok: false,
                    error: 'Votre correspondant est déjà en appel.'
                };
            }
        }

        const call = {
            id: crypto.randomUUID(),
            convId: conversationId,
            video,
            isGroup,
            title: isGroup
                ? (conversation.title || 'Groupe')
                : socket.user.username,
            caller: {
                id: userId,
                name: socket.user.username
            },
            participants: new Map(),
            names: new Map(),
            ringing: new Set(otherMembers),
            answeredAt: null,
            timer: null
        };

        calls.set(conversationId, call);

        addParticipant(call, socket);

        call.timer = setTimeout(() => {
            endCall(call, 'missed').catch(error => {
                console.error('Erreur expiration appel :', error);
            });
        }, RING_TIMEOUT_MS);

        emitToUsers(otherMembers, 'call:incoming', publicCall(call));
        emitToUsers(members, 'call:state', publicCall(call));

        return {
            ok: true,
            call: publicCall(call),
            peers: []
        };
    }

    async function leaveCall(socket) {
        const conversationId = socket.data.callConvId;

        if (!conversationId) {
            return;
        }

        const call = calls.get(Number(conversationId));

        socket.data.callConvId = null;

        if (!call || !call.participants.has(socket.id)) {
            return;
        }

        call.participants.delete(socket.id);

        const userId = Number(socket.user.id);

        // Prévenir les autres participants.
        for (const socketId of call.participants.keys()) {
            io.to(socketId).emit('call:peer-left', {
                callId: call.id,
                socketId: socket.id,
                userId
            });
        }

        // Si personne n'a répondu, l'appel est manqué.
        if (!call.answeredAt) {
            await endCall(call, 'missed');
            return;
        }

        // En appel privé, le départ d'un participant termine l'appel.
        if (!call.isGroup) {
            await endCall(call, 'ended');
            return;
        }

        // En groupe, l'appel continue tant qu'il reste au moins
        // deux participants.
        if (call.participants.size < 2) {
            await endCall(call, 'ended');
        }
    }

    function register(socket) {
        const userId = Number(socket.user.id);

        socket.data.callConvId = null;

        // Gestion centralisée des événements avec accusé de réception.
        function on(event, handler) {
            socket.on(event, async (data, ack) => {
                const reply = typeof ack === 'function' ? ack : () => {};

                try {
                    const result = await handler(data || {});
                    reply(result || { ok: true });
                } catch (error) {
                    console.error(`Erreur ${event} :`, error);

                    reply({
                        ok: false,
                        error: 'Une erreur est survenue pendant le traitement de l’appel.'
                    });
                }
            });
        }

        // Démarrer un appel.
        on('call:start', (data) => {
            return startCall(socket, data);
        });

        // Rejoindre un appel existant.
        on('call:join', async (data) => {
            const conversationId = Number(data?.conversationId);
            const call = calls.get(conversationId);

            if (!call) {
                return {
                    ok: false,
                    error: 'Cet appel est terminé ou inexistant.'
                };
            }

            const members = await getMembers(conversationId);

            if (!members.includes(userId)) {
                return {
                    ok: false,
                    error: 'Accès interdit à cet appel.'
                };
            }

            return joinCall(socket, call);
        });

        // Refuser un appel entrant.
        on('call:decline', async (data) => {
            const conversationId = Number(data?.conversationId);
            const call = calls.get(conversationId);

            if (!call || !call.ringing.has(userId)) {
                return {
                    ok: false,
                    error: 'Cet appel n’est plus disponible.'
                };
            }

            call.ringing.delete(userId);

            io.to(userRoom(userId)).emit('call:handled', {
                callId: call.id
            });

            // Dans un appel privé, le refus termine l'appel.
            if (!call.isGroup) {
                await endCall(call, 'declined');
            } else if (!call.ringing.size && !call.answeredAt) {
                await endCall(call, 'declined');
            }

            return { ok: true };
        });

        // Quitter un appel.
        on('call:leave', async () => {
            await leaveCall(socket);
            return { ok: true };
        });

        // Signalisation WebRTC : SDP et candidats ICE.
        socket.on('call:signal', (data) => {
            const call = calls.get(Number(socket.data.callConvId));

            if (!call || !data || !data.to) {
                return;
            }

            // L'émetteur doit être un participant de l'appel.
            if (!call.participants.has(socket.id)) {
                return;
            }

            // Le destinataire doit également être participant.
            if (!call.participants.has(data.to)) {
                return;
            }

            io.to(data.to).emit('call:signal', {
                from: socket.id,
                description: data.description || null,
                candidate: data.candidate || null
            });
        });

        // Si le navigateur ferme la connexion pendant un appel.
        socket.on('disconnect', () => {
            leaveCall(socket).catch(error => {
                console.error('Erreur déconnexion appel :', error);
            });
        });
    }

    // Restaurer l'état des appels actifs lors d'une reconnexion.
    async function syncSocket(socket, conversationIds) {
        const userId = Number(socket.user.id);

        for (const conversationId of conversationIds) {
            const call = calls.get(Number(conversationId));

            if (!call) {
                continue;
            }

            const members = await getMembers(conversationId);

            if (!members.includes(userId)) {
                continue;
            }

            socket.emit('call:state', publicCall(call));

            if (call.ringing.has(userId)) {
                socket.emit('call:incoming', publicCall(call));
            }
        }
    }

    return {
        register,
        syncSocket
    };
};
