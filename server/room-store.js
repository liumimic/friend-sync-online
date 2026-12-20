'use strict';

const crypto = require('node:crypto');
const { QUESTIONS, DIMENSIONS, TIERS, DIMENSION_INSIGHTS } = require('../shared/questions');

function check(condition, status, message) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

function player(role, { name, avatar }, size, isBot = false) {
  check(typeof name === 'string' && name.trim() && Number.isSafeInteger(avatar) && avatar >= 0,
    400, '昵称或头像无效');
  return {
    role, name: name.trim(), avatar, isBot, token: crypto.randomBytes(32).toString('hex'),
    answers: Array(size).fill(null), streams: new Set(), online: true,
  };
}

function count(p) {
  return p.answers.filter(value => value !== null).length;
}

function freezeReport(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeReport(child);
  }
  return value;
}

function buildReport({ questions, host, guest }) {
  const details = questions.map(({ id, dim, prompt, options }, i) => {
    const { name, icon } = DIMENSIONS.find(d => d.id === dim);
    const hostChoice = host.answers[i];
    const guestChoice = guest.answers[i];
    return {
      questionId: id, dim, dimName: name, dimIcon: icon, prompt, hostChoice, guestChoice,
      hostOption: { ...options[hostChoice] }, guestOption: { ...options[guestChoice] },
      isSame: hostChoice === guestChoice,
    };
  });
  const same = details.filter(d => d.isSame);
  const totalQuestions = details.length;
  const sameCount = same.length;
  const overallScore = Math.round(100 * sameCount / totalQuestions);
  const tier = TIERS.find(t => overallScore >= t.minScore);
  const dimensions = [];
  for (const dim of DIMENSIONS) {
    const items = details.filter(d => d.dim === dim.id);
    if (!items.length) continue;
    const matches = items.filter(d => d.isSame).length;
    const score = Math.round(100 * matches / items.length);
    const level = score >= 75 ? 'high' : score >= 45 ? 'mid' : 'low';
    dimensions.push({ ...dim, sameCount: matches, totalCount: items.length, score, level,
      insight: DIMENSION_INSIGHTS[dim.id][level] });
  }
  const ranked = [...dimensions].sort((a, b) => b.score - a.score);
  const strongestDim = ranked[0];
  const weakestDim = ranked.at(-1);
  return freezeReport({
    sameCount, totalQuestions, overallScore, tier: { ...tier }, dimensions, strongestDim, weakestDim,
    sameHighlights: same.slice(0, 4), diffHighlights: details.filter(d => !d.isSame).slice(0, 4),
    details, narrative: tier.summary + strongestDim.insight +
      (strongestDim.score > weakestDim.score ? weakestDim.insight : ''),
    shareText: `我和搭子答了 ${totalQuestions} 道题，有 ${sameCount} 道选得一样，默契度 ${overallScore}%！${tier.badge}${tier.title}`,
  });
}

class RoomStore {
  constructor({ ttlMs = 7200000, botDelayMs } = {}) {
    this.rooms = new Map();
    this.botDelayMs = botDelayMs;
    this.cleanup = setInterval(() => {
      for (const room of this.rooms.values()) {
        if (Date.now() - room.updated >= ttlMs) this.remove(room);
      }
    }, Math.min(ttlMs, 60000)).unref();
  }

  remove(room) {
    this.rooms.delete(room.id);
    clearTimeout(room.timer);
    for (const p of [room.host, room.guest]) {
      if (p) for (const res of p.streams) res.end();
    }
  }

  destroy() {
    clearInterval(this.cleanup);
    for (const room of this.rooms.values()) this.remove(room);
  }

  lookup(id) {
    const room = this.rooms.get(id);
    check(room, 404, '房间不存在或已过期');
    return room;
  }

  authenticate(id, token) {
    const room = this.lookup(id);
    const me = [room.host, room.guest].find(p => p && p.token === token);
    check(me, 401, '玩家凭证无效');
    room.updated = Date.now();
    return { room, me };
  }

  createRoom(body) {
    const { pace = 'sync', countMode = 'standard', dims = DIMENSIONS.map(d => d.id) } = body;
    const tier = ['quick', 'standard', 'full'].indexOf(countMode) + 1;
    check(tier && ['sync', 'free'].includes(pace) && Array.isArray(dims) && dims.length &&
      dims.every(id => DIMENSIONS.some(d => d.id === id)), 400, '房间设置无效');
    const questions = QUESTIONS.filter(q => q.tier <= tier && dims.includes(q.dim));
    const host = player('host', body, questions.length);
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let id;
    do {
      id = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    } while (this.rooms.has(id));
    const room = { id, pace, countMode, questions, host, guest: null, status: 'waiting',
      index: 0, revealed: false, report: null, revision: 1, updated: Date.now() };
    this.rooms.set(id, room);
    return { roomId: id, playerId: 'host', token: host.token, state: this.view(room, host) };
  }

  joinRoom(id, body) {
    const room = this.lookup(id);
    check(room.status === 'waiting', 409, '房间已满');
    const guest = player('guest', body, room.questions.length);
    room.guest = guest;
    room.status = 'playing';
    room.updated = Date.now();
    this.broadcast(room);
    return { roomId: id, playerId: 'guest', token: guest.token, state: this.view(room, guest) };
  }

  addBot(id, token) {
    const { room, me } = this.authenticate(id, token);
    check(me === room.host, 403, '仅房主可添加搭子');
    check(room.status === 'waiting', 409, '房间已满');
    room.guest = player('guest', { name: '阿梨 · 陪测搭子', avatar: 1 }, room.questions.length, true);
    room.status = 'playing';
    return this.publish(room, me);
  }

  scheduleBot(room) {
    if (!room.guest.isBot || room.status !== 'playing' || room.timer) return;
    const i = room.pace === 'sync' ? room.index : room.guest.answers.indexOf(null);
    if (room.guest.answers[i] !== null) return;
    room.timer = setTimeout(() => {
      room.timer = null;
      this.submitAnswer(room.id, room.guest.token, { questionIndex: i, choice: crypto.randomInt(2) });
    }, this.botDelayMs ?? crypto.randomInt(700, 1201)).unref();
  }

  publish(room, me) {
    this.scheduleBot(room);
    this.broadcast(room);
    return this.view(room, me);
  }

  submitAnswer(id, token, { questionIndex, choice }) {
    const { room, me } = this.authenticate(id, token);
    check(room.status === 'playing', 409, '当前无法答题');
    check(Number.isInteger(questionIndex) && questionIndex >= 0 &&
      questionIndex < room.questions.length && [0, 1].includes(choice), 400, '题号或选项无效');
    if (room.pace === 'sync') {
      check(room.index === questionIndex && !room.revealed, 409, '当前题目不可修改');
    }
    me.answers[questionIndex] = choice;
    if (room.pace === 'sync') {
      room.revealed = [room.host, room.guest].every(p => p.answers[questionIndex] !== null);
    } else if ([room.host, room.guest].every(p => !p.answers.includes(null))) {
      this.finish(room);
    }
    return this.publish(room, me);
  }

  finish(room) {
    room.status = 'finished';
    room.report = buildReport(room);
  }

  nextQuestion(id, token) {
    const { room, me } = this.authenticate(id, token);
    check(room.status === 'playing' && room.pace === 'sync' && room.revealed, 409, '暂时无法翻页');
    if (room.index + 1 === room.questions.length) this.finish(room);
    else {
      room.index++;
      room.revealed = false;
    }
    return this.publish(room, me);
  }

  rematch(id, token) {
    const { room, me } = this.authenticate(id, token);
    check(room.status === 'finished', 409, '本轮尚未结束');
    clearTimeout(room.timer);
    room.timer = null;
    room.host.answers.fill(null);
    room.guest.answers.fill(null);
    room.status = 'playing';
    room.index = 0;
    room.revealed = false;
    room.report = null;
    return this.publish(room, me);
  }

  getPlayerState(id, token) {
    const { room, me } = this.authenticate(id, token);
    return this.view(room, me);
  }

  view(room, me) {
    const p = me === room.host ? room.guest : room.host;
    const sync = room.pace === 'sync';
    const unanswered = me.answers.indexOf(null);
    const i = sync ? room.index : (unanswered < 0 ? room.questions.length - 1 : unanswered);
    const visible = sync ? room.revealed : room.status === 'finished';
    return {
      roomId: room.id, revision: room.revision, status: room.status, pace: room.pace, countMode: room.countMode,
      questionIds: room.questions.map(q => q.id), totalQuestions: room.questions.length,
      currentIndex: i, currentRevealed: room.revealed,
      isSame: room.revealed ? me.answers[i] === p.answers[i] : null,
      me: { role: me.role, name: me.name, avatar: me.avatar,
        answeredCount: count(me), answers: [...me.answers] },
      partner: p && { role: p.role, name: p.name, avatar: p.avatar, isBot: p.isBot,
        online: p.online, answeredCount: count(p), answeredCurrent: p.answers[i] !== null,
        currentChoice: visible ? p.answers[i] : null },
      report: room.report,
    };
  }

  subscribe(id, token, res) {
    const { room, me } = this.authenticate(id, token);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const reconnect = !me.online;
    me.online = true;
    me.streams.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000).unref();
    res.once('close', () => {
      clearInterval(ping);
      me.streams.delete(res);
      if (!me.streams.size && this.rooms.has(id)) {
        me.online = false;
        this.broadcast(room);
      }
    });
    if (reconnect) this.broadcast(room);
    else this.send(res, this.view(room, me));
  }

  send(res, state) {
    res.write('event: state\ndata: ' + JSON.stringify(state) + '\n\n');
  }

  broadcast(room) {
    room.revision++;
    for (const p of [room.host, room.guest]) {
      if (!p || !p.streams.size) continue;
      const state = this.view(room, p);
      for (const res of p.streams) this.send(res, state);
    }
  }
}

module.exports = { RoomStore };
