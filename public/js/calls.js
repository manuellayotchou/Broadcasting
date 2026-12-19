// Appels vocaux et vidéo (WebRTC), individuels et de groupe
const Calls = (() => {
    let current = null;  // l'appel auquel je participe
    let ringing = null;  // l'appel entrant qui sonne
    let busy = false;    // demande de micro / caméra en cours
    const peers = new Map(); // socketId -> { pc, tile, queue, candidates }
    let timer = null;

    // ---------------- Sonneries (générées par le navigateur, aucun fichier audio) ----------------
    let audioCtx = null;
    let toneTimer = null;
    document.addEventListener('pointerdown', () => {
        audioCtx = audioCtx || new AudioContext();
        audioCtx.resume();
        if (window.Notification?.permission === 'default') Notification.requestPermission();
    });

    function beep(freq, start, length) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = freq;
        gain.gain.value = 0.08;
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(audioCtx.currentTime + start);
        osc.stop(audioCtx.currentTime + start + length);
    }

    function playTone(kind) {
        stopTone();
        const play = () => {
            if (kind === 'incoming') navigator.vibrate?.([400, 200, 400]);
            if (!audioCtx || audioCtx.state !== 'running') return;
            if (kind === 'incoming') [0, 0.25, 0.7, 0.95].forEach((t, i) => beep(i % 2 ? 880 : 660, t, 0.2));
            else beep(425, 0, 1.2);
        };
        play();
        toneTimer = setInterval(play, kind === 'incoming' ? 2200 : 3500);
    }

    function stopTone() {
        clearInterval(toneTimer);
        navigator.vibrate?.(0);
    }

    // ---------------- Affichage ----------------
    function showCall(minimized = false) {
        $('callScreen').classList.toggle('hidden', !current || minimized);
        $('callPill').classList.toggle('hidden', !current || !minimized);
    }

    function updateStatus() {
        if (!current) return;
        const connected = current.answeredAt && peers.size;
        const text = connected
            ? duration((Date.now() - current.answeredAt) / 1000)
            : current.isCaller ? 'Sonnerie…' : 'Connexion…';
        const failed = [...peers.values()].some((p) => p.pc.connectionState === 'failed');
        $('callStatus').textContent = failed ? 'Connexion difficile (réseau)' : text;
        $('callPill').textContent = `📞 ${current.title} • ${text} — revenir à l’appel`;
        $('callWaiting').classList.toggle('hidden', peers.size > 0);
    }

    function openScreen(info) {
        current = info;
        const conv = findConv(info.conversationId);
        $('callTitle').textContent = info.title;
        $('callScreen').classList.toggle('video', info.video);
        paintAvatar($('waitingAvatar'), info.title, conv?.avatar_color);

        const local = current.stream;
        $('localVideo').srcObject = local;
        $('localVideo').classList.toggle('hidden', !local.getVideoTracks().length);
        $('localVideo').classList.remove('sharing');
        $('micBtn').classList.remove('off');
        $('camBtn').classList.remove('off');
        $('screenBtn').classList.remove('off');
        $('camBtn').classList.toggle('hidden', !local.getVideoTracks().length);
        $('screenBtn').classList.toggle(
            'hidden',
            !local.getVideoTracks().length || !navigator.mediaDevices.getDisplayMedia
        );
        showCall();
        clearInterval(timer);
        timer = setInterval(updateStatus, 1000);
        updateStatus();
    }

    function cleanup() {
        stopTone();
        clearInterval(timer);
        peers.forEach((p) => p.pc.close());
        peers.clear();
        $('callGrid').replaceChildren();
        current?.stream.getTracks().forEach((t) => t.stop());
        current?.screen?.getTracks().forEach((t) => t.stop());
        $('localVideo').srcObject = null;
        current = null;
        showCall();
        Chat.refreshCallUi();
    }

    // ---------------- WebRTC ----------------
    function getPeer(socketId, name) {
        if (peers.has(socketId)) return peers.get(socketId);

        const pc = new RTCPeerConnection({ iceServers: state.iceServers });
        const video = el('video', { autoplay: true, playsInline: true });
        const avatar = el('div', { className: 'avatar xl' });
        paintAvatar(avatar, name, state.contacts.find((c) => c.username === name)?.avatar_color);
        const tile = el('div', { className: 'tile' }, avatar, video, el('span', { textContent: name || 'Participant' }));
        $('callGrid').append(tile);

        const peer = { pc, tile, queue: Promise.resolve(), candidates: [] };
        peers.set(socketId, peer);

        current.stream.getTracks().forEach((track) => {
            const screenTrack = track.kind === 'video' && current.screen?.getVideoTracks()[0];
            pc.addTrack(screenTrack || track, current.stream);
        });

        pc.onicecandidate = (e) => {
            if (e.candidate) socket.emit('call:signal', { to: socketId, candidate: e.candidate });
        };
        pc.ontrack = (e) => {
            video.srcObject = e.streams[0] || new MediaStream([e.track]);
            video.play().catch(() => {});
        };
        pc.onconnectionstatechange = updateStatus;
        updateStatus();
        return peer;
    }

    function removePeer(socketId) {
        const peer = peers.get(socketId);
        if (!peer) return;
        peer.pc.close();
        peer.tile.remove();
        peers.delete(socketId);
        updateStatus();
    }

    async function sendOffer(socketId, name) {
        const { pc } = getPeer(socketId, name);
        // Sans caméra, on doit tout de même pouvoir recevoir la vidéo des autres
        if (current.video && !current.stream.getVideoTracks().length) {
            pc.addTransceiver('video', { direction: 'recvonly' });
        }
        await pc.setLocalDescription(await pc.createOffer());
        socket.emit('call:signal', { to: socketId, description: pc.localDescription });
    }

    socket.on('call:signal', ({ from, description, candidate }) => {
        if (!current) return;
        const peer = getPeer(from);
        const { pc } = peer;
        // Les messages sont traités un par un, dans leur ordre d'arrivée
        peer.queue = peer.queue.then(async () => {
            if (description) {
                await pc.setRemoteDescription(description);
                if (description.type === 'offer') {
                    await pc.setLocalDescription(await pc.createAnswer());
                    socket.emit('call:signal', { to: from, description: pc.localDescription });
                }
                for (const c of peer.candidates.splice(0)) await pc.addIceCandidate(c);
            } else if (candidate) {
                if (pc.remoteDescription) await pc.addIceCandidate(candidate);
                else peer.candidates.push(candidate);
            }
        }).catch((err) => console.error('WebRTC :', err));
    });

    async function getMedia(video) {
        if (!navigator.mediaDevices?.getUserMedia) {
            toast('Les appels nécessitent HTTPS (ou http://localhost).');
            return null;
        }
        const audio = { echoCancellation: true, noiseSuppression: true };
        try {
            return await navigator.mediaDevices.getUserMedia({ audio, video: video && { facingMode: 'user' } });
        } catch {
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio });
                if (video) toast('Caméra indisponible : vous participez avec le micro.');
                return stream;
            } catch {
                toast('Autorisez l’accès au microphone pour appeler.');
                return null;
            }
        }
    }

    // ---------------- Démarrer / rejoindre ----------------
    async function enter(event, payload, video, isCaller) {
        if (current || busy) return showCall();
        busy = true;
        const stream = await getMedia(video);
        if (!stream) {
            busy = false;
            if (!isCaller) socket.emit('call:decline', payload);
            return;
        }
        socket.timeout(10000).emit(event, payload, (err, res) => {
            busy = false;
            if (err || !res?.ok) {
                stream.getTracks().forEach((t) => t.stop());
                return toast(res?.error || 'Appel impossible.');
            }
            const started = isCaller && !res.peers.length;
            openScreen({
                ...res.call,
                stream,
                isCaller: started,
                title: res.call.isGroup ? res.call.title : findConv(res.call.conversationId)?.title || res.call.title
            });
            if (started) playTone('outgoing');
            res.peers.forEach((p) => sendOffer(p.socketId, p.name).catch(console.error));
        });
    }

    const start = (conversationId, video) =>
        enter('call:start', { conversationId, video }, state.activeCalls[conversationId]?.video ?? video, true);

    const join = (conversationId) =>
        enter('call:join', { conversationId }, state.activeCalls[conversationId]?.video, false);

    function hangup() {
        if (!current) return;
        socket.emit('call:leave', {});
        cleanup();
    }

    // ---------------- Appel entrant ----------------
    function stopRinging() {
        ringing = null;
        stopTone();
        $('incoming').classList.add('hidden');
    }

    socket.on('call:incoming', (call) => {
        state.activeCalls[call.conversationId] = call;
        if (current || ringing) return; // double appel : la discussion affiche « appel en cours »
        ringing = call;
        const conv = findConv(call.conversationId);
        paintAvatar($('incomingAvatar'), call.title, conv?.avatar_color);
        $('incomingName').textContent = call.title;
        const kind = call.video ? 'Appel vidéo' : 'Appel vocal';
        $('incomingLabel').textContent = call.isGroup ? `${kind} de groupe • ${call.callerName}` : `${kind} entrant`;
        $('incoming').classList.remove('hidden');
        playTone('incoming');
        if (document.hidden && window.Notification?.permission === 'granted') {
            const n = new Notification(call.title, { body: `${kind} entrant`, tag: call.callId, requireInteraction: true });
            n.onclick = () => window.focus();
        }
    });

    socket.on('call:state', (call) => {
        state.activeCalls[call.conversationId] = call;
        Chat.refreshCallUi();
    });

    socket.on('call:handled', ({ callId }) => {
        if (ringing?.callId === callId) stopRinging();
    });

    socket.on('call:peer-joined', ({ callId, socketId, name, answeredAt }) => {
        if (current?.callId !== callId) return;
        stopTone();
        current.answeredAt = answeredAt;
        current.isCaller = false;
        getPeer(socketId, name);
    });

    socket.on('call:peer-left', ({ callId, socketId }) => {
        if (current?.callId === callId) removePeer(socketId);
    });

    socket.on('call:ended', ({ callId, conversationId, status, duration: seconds }) => {
        delete state.activeCalls[conversationId];
        if (ringing?.callId === callId) stopRinging();
        if (current?.callId === callId) {
            const labels = { declined: 'Appel refusé', missed: 'Pas de réponse' };
            toast(labels[status] || `Appel terminé • ${duration(seconds)}`);
            cleanup();
        }
        Chat.refreshCallUi();
    });

    socket.on('disconnect', () => {
        stopRinging();
        state.activeCalls = {};
        if (current) {
            toast('Connexion perdue : appel interrompu.');
            cleanup();
        }
    });

    // ---------------- Boutons ----------------
    $('acceptBtn').onclick = () => {
        if (!ringing) return;
        const { conversationId } = ringing;
        stopRinging();
        Chat.open(conversationId);
        join(conversationId);
    };
    $('declineBtn').onclick = () => {
        if (!ringing) return;
        socket.emit('call:decline', { conversationId: ringing.conversationId });
        stopRinging();
    };
    $('hangupBtn').onclick = hangup;
    $('minimizeBtn').onclick = () => showCall(true);
    $('callPill').onclick = () => showCall(false);

    function toggle(kind, button) {
        const track = current?.stream.getTracks().find((t) => t.kind === kind);
        if (!track) return;
        track.enabled = !track.enabled;
        button.classList.toggle('off', !track.enabled);
    }
    $('micBtn').onclick = () => toggle('audio', $('micBtn'));
    $('camBtn').onclick = () => toggle('video', $('camBtn'));

    function sendVideoTrack(track) {
        peers.forEach(({ pc }) => {
            const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
            sender?.replaceTrack(track);
        });
    }

    function stopScreenShare() {
        if (!current?.screen) return;
        current.screen.getTracks().forEach((t) => t.stop());
        current.screen = null;
        sendVideoTrack(current.stream.getVideoTracks()[0]);
        $('localVideo').srcObject = current.stream;
        $('localVideo').classList.remove('sharing');
        $('screenBtn').classList.remove('off');
    }

    $('screenBtn').onclick = async () => {
        if (!current) return;
        if (current.screen) return stopScreenShare();
        const call = current;
        try {
            const screen = await navigator.mediaDevices.getDisplayMedia({ video: true });
            if (current !== call) return screen.getTracks().forEach((t) => t.stop());
            current.screen = screen;
            const track = screen.getVideoTracks()[0];
            track.onended = stopScreenShare;
            sendVideoTrack(track);
            $('localVideo').srcObject = screen;
            $('localVideo').classList.add('sharing');
            $('screenBtn').classList.add('off');
        } catch { /* partage annulé par l'utilisateur */ }
    };

    return { start, join, hangup, isInCall: (id) => current?.conversationId === id };
})();
