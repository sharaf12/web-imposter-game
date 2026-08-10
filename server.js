const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const WORD_PAIRS = require('./words');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// rooms keyed by 4-letter code
// room = {
//   code, hostId, state: 'lobby'|'playing'|'voting'|'reveal',
//   players: Map(id -> { id, name, connected }),
//   imposterId, wordPair, votes: Map(voterId -> targetId), usedWordIndexes: Set
// }
const rooms = new Map();

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function publicPlayers(room) {
  return Array.from(room.players.values()).map(p => ({
    id: p.id,
    name: p.name,
    connected: p.connected,
    score: p.score || 0
  }));
}

function roomSummary(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    state: room.state,
    players: publicPlayers(room)
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit('room:update', roomSummary(room));
}

function connectedPlayers(room) {
  return Array.from(room.players.values()).filter(p => p.connected);
}

function pickWordPair(room) {
  if (!room.usedWordIndexes) room.usedWordIndexes = new Set();
  if (room.usedWordIndexes.size >= WORD_PAIRS.length) room.usedWordIndexes.clear();
  let idx;
  do {
    idx = Math.floor(Math.random() * WORD_PAIRS.length);
  } while (room.usedWordIndexes.has(idx));
  room.usedWordIndexes.add(idx);
  return WORD_PAIRS[idx];
}

function cleanupIfEmpty(room) {
  if (connectedPlayers(room).length === 0) {
    rooms.delete(room.code);
  }
}

function reassignHostIfNeeded(room) {
  const host = room.players.get(room.hostId);
  if (host && host.connected) return;
  const next = connectedPlayers(room)[0];
  room.hostId = next ? next.id : null;
}

io.on('connection', (socket) => {
  socket.on('room:create', ({ name }, cb) => {
    name = (name || '').trim().slice(0, 20);
    if (!name) return cb({ error: 'Enter a name.' });

    const code = makeRoomCode();
    const room = {
      code,
      hostId: socket.id,
      state: 'lobby',
      players: new Map(),
      imposterId: null,
      wordPair: null,
      votes: new Map(),
      usedWordIndexes: new Set()
    };
    room.players.set(socket.id, { id: socket.id, name, connected: true, score: 0 });
    rooms.set(code, room);

    socket.join(code);
    socket.data.roomCode = code;
    cb({ room: roomSummary(room) });
    broadcastRoom(room);
  });

  socket.on('room:join', ({ name, code }, cb) => {
    name = (name || '').trim().slice(0, 20);
    code = (code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return cb({ error: 'Room not found.' });
    if (!name) return cb({ error: 'Enter a name.' });
    if (room.state !== 'lobby') return cb({ error: 'Game already in progress. Wait for the next round.' });
    const nameTaken = Array.from(room.players.values()).some(
      p => p.connected && p.name.toLowerCase() === name.toLowerCase()
    );
    if (nameTaken) return cb({ error: 'That name is taken in this room.' });

    room.players.set(socket.id, { id: socket.id, name, connected: true, score: 0 });
    socket.join(code);
    socket.data.roomCode = code;
    cb({ room: roomSummary(room) });
    broadcastRoom(room);
  });

  socket.on('game:start', (_payload, cb) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return cb && cb({ error: 'Room not found.' });
    if (socket.id !== room.hostId) return cb && cb({ error: 'Only the host can start.' });
    const players = connectedPlayers(room);
    if (players.length < 3) return cb && cb({ error: 'Need at least 3 players.' });

    room.wordPair = pickWordPair(room);
    room.imposterId = players[Math.floor(Math.random() * players.length)].id;
    room.state = 'playing';
    room.votes = new Map();

    players.forEach(p => {
      const isImposter = p.id === room.imposterId;
      io.to(p.id).emit('game:yourWord', {
        word: isImposter ? null : room.wordPair[0],
        isImposter
      });
    });

    cb && cb({ ok: true });
    broadcastRoom(room);
  });

  socket.on('game:openVoting', (_payload, cb) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return cb && cb({ error: 'Room not found.' });
    if (socket.id !== room.hostId) return cb && cb({ error: 'Only the host can open voting.' });
    if (room.state !== 'playing') return cb && cb({ error: 'Not in the right state.' });
    room.state = 'voting';
    room.votes = new Map();
    cb && cb({ ok: true });
    broadcastRoom(room);
  });

  socket.on('game:vote', ({ targetId }, cb) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return cb && cb({ error: 'Room not found.' });
    if (room.state !== 'voting') return cb && cb({ error: 'Voting is not open.' });
    if (!room.players.has(socket.id) || !room.players.get(socket.id).connected) {
      return cb && cb({ error: 'You are not an active player.' });
    }
    if (!room.players.has(targetId) || !room.players.get(targetId).connected) {
      return cb && cb({ error: 'Invalid vote target.' });
    }
    room.votes.set(socket.id, targetId);
    io.to(room.code).emit('game:voteProgress', {
      voted: room.votes.size,
      total: connectedPlayers(room).length,
      liveVotes: Array.from(room.votes.entries()).map(([voterId, tId]) => ({
        voter: room.players.get(voterId) ? room.players.get(voterId).name : 'Unknown',
        target: room.players.get(tId) ? room.players.get(tId).name : 'Unknown'
      }))
    });
    cb && cb({ ok: true });

    if (room.votes.size >= connectedPlayers(room).length) {
      finishVoting(room);
    }
  });

  socket.on('game:nextRound', (_payload, cb) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return cb && cb({ error: 'Room not found.' });
    if (socket.id !== room.hostId) return cb && cb({ error: 'Only the host can continue.' });
    room.state = 'lobby';
    room.imposterId = null;
    room.wordPair = null;
    room.votes = new Map();
    cb && cb({ ok: true });
    broadcastRoom(room);
  });

  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (player) player.connected = false;

    reassignHostIfNeeded(room);

    if (room.state === 'voting' && room.votes.size >= connectedPlayers(room).length && connectedPlayers(room).length > 0) {
      finishVoting(room);
    } else {
      broadcastRoom(room);
    }
    cleanupIfEmpty(room);
  });
});

function finishVoting(room) {
  const tally = new Map();
  for (const targetId of room.votes.values()) {
    tally.set(targetId, (tally.get(targetId) || 0) + 1);
  }
  let topId = null;
  let topCount = -1;
  let tie = false;
  for (const [id, count] of tally.entries()) {
    if (count > topCount) {
      topCount = count;
      topId = id;
      tie = false;
    } else if (count === topCount) {
      tie = true;
    }
  }

  const votedOutId = tie ? null : topId;
  const imposterCaught = votedOutId === room.imposterId;

  if (imposterCaught) {
    connectedPlayers(room).forEach(p => {
      if (p.id !== room.imposterId) p.score = (p.score || 0) + 1;
    });
  } else {
    const imposter = room.players.get(room.imposterId);
    if (imposter) imposter.score = (imposter.score || 0) + 2;
  }

  room.state = 'reveal';
  io.to(room.code).emit('game:reveal', {
    imposterId: room.imposterId,
    imposterName: room.players.get(room.imposterId) ? room.players.get(room.imposterId).name : 'Unknown',
    votedOutId,
    imposterCaught,
    wordPair: room.wordPair,
    votes: Array.from(room.votes.entries()).map(([voterId, targetId]) => ({
      voter: room.players.get(voterId) ? room.players.get(voterId).name : 'Unknown',
      target: room.players.get(targetId) ? room.players.get(targetId).name : 'Unknown'
    }))
  });
  broadcastRoom(room);
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Imposter game running at http://localhost:${PORT}`);
});
