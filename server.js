const express = require('express'), http = require('http'), crypto = require('crypto');
const { Server } = require('socket.io'), mammoth = require('mammoth');
const app = express(); app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));
const srv = http.createServer(app), io = new Server(srv, { maxHttpBufferSize: 6e6 });
const rooms = new Map();

async function parse(buffer) {
  const { value } = await mammoth.convertToHtml({ buffer }, { styleMap: ['u => u'] });
  const qs = []; let q = null;
  for (const m of value.matchAll(/<(p|li|h\d)>([\s\S]*?)<\/\1>/g)) {
    const raw = m[2].normalize('NFC');
    const underlined = raw.includes('<u>');
    // chỉ giữ ảnh, chỉ số trên/dưới
    const html = raw.replace(/<(?!\/?su[pb]>|img [^>]*src="data:image)[^>]*>/g, '').trim();
    const text = html.replace(/<[^>]*>/g, '').trim();
    let x;
    if ((x = text.match(/^Câu\s*\d+\s*[.:)]/i))) {
      qs.push(q = { text: html.replace(/^\s*Câu\s*\d+\s*[.:)]\s*/i, ''), options: [], answers: new Set() });
    } else if (!q) continue;
    else if ((x = text.match(/^Đáp án\s*[:.]?\s*([A-F])/i))) {
      q.answers.add('ABCDEF'.indexOf(x[1].toUpperCase()));
    } else if ((x = text.match(/^(\*?)\s*([A-F])\s*[.)]/))) {
      if (x[1] || underlined) q.answers.add(q.options.length);
      q.options.push(html.replace(/^\s*\*?\s*[A-F]\s*[.)]\s*/, ''));
    } else if (html) {
      if (q.options.length) q.options[q.options.length - 1] += '<br>' + html;
      else q.text += '<br>' + html;
    }
  }
  if (!qs.length) throw Error('Không tìm thấy câu nào. Mỗi câu phải bắt đầu bằng "Câu 1." (gõ tay, không dùng đánh số tự động).');
  const bad = qs.map((q, i) => q.options.length < 2 ? i + 1 : 0).filter(Boolean);
  if (bad.length) throw Error('Kiểm tra lại câu ' + bad.join(', ') + ': cần ít nhất 2 lựa chọn, mỗi lựa chọn một dòng.');
  return qs.map(q => ({ text: q.text, options: q.options, answer: q.answers.size === 1 && [...q.answers][0] < q.options.length ? [...q.answers][0] : -1 }));
}

function state(room, p) {
  const s = { code: room.code, status: room.status, max: room.max, minutes: room.minutes, total: room.qs.length,
    host: p.host, mine: p.answers, done: p.done,
    players: room.players.map(x => ({ name: x.name, done: x.done, online: x.online, host: x.host })) };
  if (room.status === 'lobby' && p.host) s.questions = room.qs; // chỉ chủ phòng thấy đáp án
  if (room.status === 'playing') {
    s.left = room.end - Date.now();
    s.questions = room.qs.map(q => ({ text: q.text, options: q.options })); // không gửi đáp án
  }
  if (room.status === 'ended') {
    s.questions = room.qs;
    s.ranking = room.players.map(x => ({ name: x.name, score: room.qs.filter((q, i) => x.answers[i] === q.answer).length }))
      .sort((a, b) => b.score - a.score);
  }
  return s;
}
const push = room => room.players.forEach(p => io.to(p.sid).emit('state', state(room, p)));
function finish(room) { if (room.status !== 'playing') return; clearTimeout(room.timer); room.status = 'ended'; push(room); }

io.on('connection', socket => {
  let room, me;
  function join(r, name, host, reply) {
    room = r; me = { name: String(name || '').trim().slice(0, 20) || 'Ẩn danh', host, answers: {}, done: false,
      online: true, sid: socket.id, token: crypto.randomUUID() };
    r.players.push(me); reply({ code: r.code, token: me.token }); push(r);
  }
  socket.on('create', async (d, reply) => {
    if (typeof reply !== 'function') return;
    try {
      const qs = await parse(Buffer.from(d.file));
      let code; do code = String(crypto.randomInt(1000, 10000)); while (rooms.has(code));
      const r = { code, qs, players: [], status: 'lobby', touched: Date.now(),
        max: Math.min(6, Math.max(2, +d.max || 2)), minutes: Math.min(180, Math.max(1, +d.minutes || 15)) };
      rooms.set(code, r); join(r, d.name, true, reply);
    } catch (e) { reply({ error: e.message }); }
  });
  socket.on('join', (d, reply) => {
    if (typeof reply !== 'function') return;
    const r = rooms.get(String(d?.code));
    if (!r) return reply({ error: 'Không có phòng này. Kiểm tra lại mã.' });
    if (r.status !== 'lobby') return reply({ error: 'Phòng đã bắt đầu thi.' });
    if (r.players.length >= r.max) return reply({ error: 'Phòng đã đủ người.' });
    join(r, d.name, false, reply);
  });
  socket.on('rejoin', (d, reply) => {
    if (typeof reply !== 'function') return;
    const r = rooms.get(String(d?.code)), p = r?.players.find(x => x.token === d.token);
    if (!p) return reply({ error: true });
    room = r; me = p; p.sid = socket.id; p.online = true; reply({}); push(r);
  });
  socket.on('key', d => {
    if (me?.host && room.status === 'lobby' && room.qs[d?.q]?.options[d.a] !== undefined) { room.qs[d.q].answer = d.a; push(room); }
  });
  socket.on('start', () => {
    if (!me?.host || room.status !== 'lobby' || room.players.length < 2 || room.qs.some(q => q.answer < 0)) return;
    room.status = 'playing'; room.end = Date.now() + room.minutes * 60000;
    room.timer = setTimeout(finish, room.minutes * 60000, room); push(room);
  });
  socket.on('answer', d => {
    if (room?.status === 'playing' && !me.done && room.qs[d?.q]?.options[d.a] !== undefined) me.answers[d.q] = d.a;
  });
  socket.on('submit', () => {
    if (room?.status !== 'playing') return;
    me.done = true;
    room.players.every(p => p.done) ? finish(room) : push(room);
  });
  socket.on('disconnect', () => { if (me && me.sid === socket.id) { me.online = false; push(room); } });
});
// xóa phòng cũ sau 6 giờ
setInterval(() => rooms.forEach((r, c) => Date.now() - r.touched > 216e5 && rooms.delete(c)), 36e5);
srv.listen(process.env.PORT || 3000, () => console.log('http://localhost:' + (process.env.PORT || 3000)));
