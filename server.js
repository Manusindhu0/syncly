const express  = require('express');
const { createServer } = require('http');
const { Server }  = require('socket.io');
const cors    = require('cors');
const { v4: uuidv4 } = require('uuid');

const app  = express();
const http = createServer(app);

const PORT   = process.env.PORT || 3747;
const CLIENT = process.env.CLIENT_ORIGIN || '*';

// ── CORS ──
app.use(cors({ origin: CLIENT, credentials: true }));
app.use(express.json());

const io = new Server(http, {
  cors: { origin: CLIENT, methods: ['GET','POST'] },
  pingTimeout: 30000,
  pingInterval: 10000
});

// ── ROOMS ──
// rooms[roomId] = { members: [{ socketId, name, emoji, color }], createdAt }
const rooms = new Map();

function cleanRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.members.length === 0) {
    rooms.delete(roomId);
    console.log(`[Syncly] Room ${roomId} cleaned up`);
  }
}

// ── REST API ──
app.get('/health', (_, res) => res.json({ status: 'ok', rooms: rooms.size }));

app.post('/room/create', (req, res) => {
  const roomId = uuidv4().replace(/-/g,'').toUpperCase().slice(0,8);
  rooms.set(roomId, { members: [], createdAt: Date.now() });
  console.log(`[Syncly] Room created: ${roomId}`);
  res.json({ roomId });
});

app.get('/room/:id', (req, res) => {
  const room = rooms.get(req.params.id.toUpperCase());
  if (!room) return res.status(404).json({ error: 'Room not found' });
  res.json({ roomId: req.params.id.toUpperCase(), memberCount: room.members.length });
});

// ── SOCKET.IO ──
io.on('connection', (socket) => {
  console.log(`[Syncly] Connected: ${socket.id}`);
  let currentRoom = null;
  let myInfo = {};

  // ── JOIN ROOM ──
  socket.on('join-room', ({ roomId, name, emoji, color }) => {
    if (!rooms.has(roomId)) {
      socket.emit('error', { message: 'Room not found' });
      return;
    }

    // Leave previous room if any
    if (currentRoom && currentRoom !== roomId) {
      leaveRoom(socket, currentRoom);
    }

    currentRoom = roomId;
    myInfo = { socketId: socket.id, name: name || 'Anon', emoji: emoji || '😎', color: color || '#06b6d4' };

    socket.join(roomId);

    const room = rooms.get(roomId);
    // Remove old entry if rejoining
    room.members = room.members.filter(m => m.socketId !== socket.id);
    room.members.push(myInfo);

    // Send current members to the joiner
    socket.emit('room-joined', { members: room.members });

    // Notify others
    socket.to(roomId).emit('user-joined', { member: myInfo, members: room.members });
    console.log(`[Syncly] ${name} joined room ${roomId} (${room.members.length} members)`);
  });

  // ── LEAVE ROOM ──
  socket.on('leave-room', ({ roomId }) => leaveRoom(socket, roomId));

  // ── VIDEO SYNC ──
  socket.on('video-sync', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('video-sync', data);
  });

  // ── CHAT ──
  socket.on('chat-message', (data) => {
    if (!currentRoom) return;
    const msg = {
      id: uuidv4(),
      text: data.text,
      from: myInfo,
      timestamp: Date.now()
    };
    // Broadcast to others (sender adds own message locally)
    socket.to(currentRoom).emit('chat-message', msg);
  });

  // ── EMOJI REACTION ──
  socket.on('emoji-react', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('emoji-react', { emoji: data.emoji, from: myInfo, timestamp: Date.now() });
  });

  // ── CURSOR (ShopSync) ──
  socket.on('cursor-move', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('cursor-move', { ...data, from: myInfo });
  });

  // ── PRODUCT REACTION ──
  socket.on('product-react', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('product-react', { ...data, from: myInfo });
  });

  // ── WEBRTC SIGNALING ──
  socket.on('webrtc-offer', ({ targetId, sdp }) => {
    io.to(targetId).emit('webrtc-offer', { from: myInfo, sdp });
  });

  socket.on('webrtc-answer', ({ targetId, sdp }) => {
    io.to(targetId).emit('webrtc-answer', { from: myInfo, sdp });
  });

  socket.on('webrtc-ice', ({ targetId, candidate }) => {
    io.to(targetId).emit('webrtc-ice', { from: myInfo, candidate });
  });

  // ── CALL EVENTS ──
  socket.on('call-started', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('call-started', { from: myInfo, video: data.video });
  });

  socket.on('call-ended', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('call-ended', { from: myInfo });
  });

  socket.on('toggle-media', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('peer-media-toggle', { from: myInfo, ...data });
  });

  // ── DISCONNECT ──
  socket.on('disconnect', () => {
    if (currentRoom) leaveRoom(socket, currentRoom);
    console.log(`[Syncly] Disconnected: ${socket.id}`);
  });

  function leaveRoom(sock, roomId) {
    sock.leave(roomId);
    const room = rooms.get(roomId);
    if (!room) return;
    room.members = room.members.filter(m => m.socketId !== sock.id);
    sock.to(roomId).emit('user-left', { socketId: sock.id, members: room.members });
    console.log(`[Syncly] ${myInfo.name || sock.id} left room ${roomId}`);
    cleanRoom(roomId);
    if (currentRoom === roomId) currentRoom = null;
  }
});

// ── CLEANUP OLD ROOMS (every 30 min) ──
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (room.members.length === 0 && now - room.createdAt > 30 * 60 * 1000) {
      rooms.delete(id);
    }
  }
}, 30 * 60 * 1000);

// ── START ──
http.listen(PORT, () => {
  console.log(`\n🚀 Syncly Server running on port ${PORT}`);
  console.log(`📡 WebSocket signaling ready`);
  console.log(`🌐 CORS origin: ${CLIENT}\n`);
});
