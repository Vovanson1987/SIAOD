const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 10e6 // 10MB for file sharing
});

const PORT = process.env.PORT || 3000;

// --- In-memory storage (replace with DB for production) ---
const users = new Map();       // id -> { id, username, displayName, passwordHash, avatar, online, socketId }
const messages = [];           // { id, from, to, text, timestamp, type, fileName, fileData }
const groups = new Map();      // id -> { id, name, members[], creator, avatar }
const groupMessages = new Map(); // groupId -> [messages]
const callSessions = new Map();  // callId -> { callId, caller, callee, type, status }

// --- Static files ---
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use(express.json({ limit: '10mb' }));

// --- REST API for registration/login ---
app.post('/api/register', async (req, res) => {
  const { username, displayName, password } = req.body;
  if (!username || !password || !displayName) {
    return res.status(400).json({ error: 'Все поля обязательны' });
  }
  if (username.length < 3 || username.length > 20) {
    return res.status(400).json({ error: 'Логин должен быть от 3 до 20 символов' });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: 'Пароль минимум 4 символа' });
  }
  const existing = [...users.values()].find(u => u.username === username);
  if (existing) {
    return res.status(409).json({ error: 'Пользователь уже существует' });
  }
  const id = uuidv4();
  const passwordHash = await bcrypt.hash(password, 10);
  const user = { id, username, displayName, passwordHash, avatar: null, online: false, socketId: null };
  users.set(id, user);
  res.json({ id, username, displayName });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const user = [...users.values()].find(u => u.username === username);
  if (!user) {
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  res.json({ id: user.id, username: user.username, displayName: user.displayName });
});

// --- Socket.IO ---
io.on('connection', (socket) => {
  let currentUserId = null;

  // User goes online
  socket.on('user:online', (userId) => {
    currentUserId = userId;
    const user = users.get(userId);
    if (user) {
      user.online = true;
      user.socketId = socket.id;
      users.set(userId, user);
      broadcastUsers();
    }
  });

  // Get all users
  socket.on('users:list', () => {
    const list = [...users.values()].map(u => ({
      id: u.id, username: u.username, displayName: u.displayName,
      avatar: u.avatar, online: u.online
    }));
    socket.emit('users:list', list);
  });

  // Private message
  socket.on('message:private', (data) => {
    const msg = {
      id: uuidv4(),
      from: data.from,
      to: data.to,
      text: data.text,
      timestamp: Date.now(),
      type: data.type || 'text',
      fileName: data.fileName || null,
      fileData: data.fileData || null
    };
    messages.push(msg);
    // Send to recipient
    const recipient = users.get(data.to);
    if (recipient && recipient.socketId) {
      io.to(recipient.socketId).emit('message:private', msg);
    }
    // Echo back to sender
    socket.emit('message:private', msg);
  });

  // Get message history between two users
  socket.on('messages:history', ({ userId, peerId }) => {
    const history = messages.filter(m =>
      (m.from === userId && m.to === peerId) ||
      (m.from === peerId && m.to === userId)
    );
    socket.emit('messages:history', { peerId, messages: history });
  });

  // --- Group chat ---
  socket.on('group:create', (data) => {
    const group = {
      id: uuidv4(),
      name: data.name,
      members: data.members,
      creator: data.creator,
      avatar: null
    };
    groups.set(group.id, group);
    groupMessages.set(group.id, []);
    // Notify all members
    group.members.forEach(memberId => {
      const member = users.get(memberId);
      if (member && member.socketId) {
        io.to(member.socketId).emit('group:created', group);
      }
    });
  });

  socket.on('groups:list', (userId) => {
    const userGroups = [...groups.values()].filter(g => g.members.includes(userId));
    socket.emit('groups:list', userGroups);
  });

  socket.on('message:group', (data) => {
    const msg = {
      id: uuidv4(),
      from: data.from,
      groupId: data.groupId,
      text: data.text,
      timestamp: Date.now(),
      type: data.type || 'text'
    };
    const gMsgs = groupMessages.get(data.groupId) || [];
    gMsgs.push(msg);
    groupMessages.set(data.groupId, gMsgs);
    // Broadcast to group members
    const group = groups.get(data.groupId);
    if (group) {
      group.members.forEach(memberId => {
        const member = users.get(memberId);
        if (member && member.socketId) {
          io.to(member.socketId).emit('message:group', msg);
        }
      });
    }
  });

  socket.on('messages:group:history', (groupId) => {
    const history = groupMessages.get(groupId) || [];
    socket.emit('messages:group:history', { groupId, messages: history });
  });

  // --- WebRTC Signaling for calls ---
  socket.on('call:initiate', (data) => {
    const callId = uuidv4();
    const session = {
      callId,
      caller: data.from,
      callee: data.to,
      type: data.callType, // 'audio' or 'video'
      status: 'ringing'
    };
    callSessions.set(callId, session);
    const callee = users.get(data.to);
    if (callee && callee.socketId) {
      io.to(callee.socketId).emit('call:incoming', {
        callId,
        from: data.from,
        fromName: users.get(data.from)?.displayName,
        callType: data.callType
      });
    }
    socket.emit('call:ringing', { callId });
  });

  socket.on('call:accept', (data) => {
    const session = callSessions.get(data.callId);
    if (session) {
      session.status = 'active';
      const caller = users.get(session.caller);
      if (caller && caller.socketId) {
        io.to(caller.socketId).emit('call:accepted', { callId: data.callId });
      }
    }
  });

  socket.on('call:reject', (data) => {
    const session = callSessions.get(data.callId);
    if (session) {
      session.status = 'rejected';
      const caller = users.get(session.caller);
      if (caller && caller.socketId) {
        io.to(caller.socketId).emit('call:rejected', { callId: data.callId });
      }
      callSessions.delete(data.callId);
    }
  });

  socket.on('call:end', (data) => {
    const session = callSessions.get(data.callId);
    if (session) {
      const otherId = session.caller === currentUserId ? session.callee : session.caller;
      const other = users.get(otherId);
      if (other && other.socketId) {
        io.to(other.socketId).emit('call:ended', { callId: data.callId });
      }
      callSessions.delete(data.callId);
    }
  });

  // WebRTC signaling relay
  socket.on('webrtc:offer', (data) => {
    const target = users.get(data.to);
    if (target && target.socketId) {
      io.to(target.socketId).emit('webrtc:offer', { from: data.from, offer: data.offer, callId: data.callId });
    }
  });

  socket.on('webrtc:answer', (data) => {
    const target = users.get(data.to);
    if (target && target.socketId) {
      io.to(target.socketId).emit('webrtc:answer', { from: data.from, answer: data.answer, callId: data.callId });
    }
  });

  socket.on('webrtc:ice-candidate', (data) => {
    const target = users.get(data.to);
    if (target && target.socketId) {
      io.to(target.socketId).emit('webrtc:ice-candidate', { from: data.from, candidate: data.candidate });
    }
  });

  // Typing indicator
  socket.on('typing:start', (data) => {
    const target = users.get(data.to);
    if (target && target.socketId) {
      io.to(target.socketId).emit('typing:start', { from: data.from });
    }
  });

  socket.on('typing:stop', (data) => {
    const target = users.get(data.to);
    if (target && target.socketId) {
      io.to(target.socketId).emit('typing:stop', { from: data.from });
    }
  });

  // Disconnect
  socket.on('disconnect', () => {
    if (currentUserId) {
      const user = users.get(currentUserId);
      if (user) {
        user.online = false;
        user.socketId = null;
        users.set(currentUserId, user);
        broadcastUsers();
      }
    }
  });
});

function broadcastUsers() {
  const list = [...users.values()].map(u => ({
    id: u.id, username: u.username, displayName: u.displayName,
    avatar: u.avatar, online: u.online
  }));
  io.emit('users:list', list);
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Семейный мессенджер запущен!`);
  console.log(`📱 Откройте в браузере: http://localhost:${PORT}`);
  console.log(`🌐 Для доступа из сети: http://<ваш-IP>:${PORT}\n`);
});
