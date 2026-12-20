'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer } = require('../server/server');
const { RoomStore } = require('../server/room-store');
const data = require('../shared/questions');
const { DIMENSIONS, QUESTIONS, TIERS, DIMENSION_INSIGHTS } = data;

test('binary bank, tiers and insights', () => {
  assert.equal(globalThis.FriendSyncBinaryData, data);
  assert.deepEqual(DIMENSIONS.map(d => d.id), ['gaming','food','anime','daily','aesthetic','soul']);
  assert.equal(QUESTIONS.length, 48);
  assert.deepEqual([1,2,3].map(n => QUESTIONS.filter(q => q.tier <= n).length), [18,30,48]);
  for (const { id } of DIMENSIONS) {
    const group = QUESTIONS.filter(q => q.dim === id);
    assert.deepEqual([1,2,3].map(n => group.filter(q => q.tier === n).length), [3,2,3]);
    for (const level of ['high','mid','low']) assert.ok(DIMENSION_INSIGHTS[id][level]);
  }
  QUESTIONS.forEach((q, i) => {
    assert.equal(q.id, 'b' + String(i + 1).padStart(2, '0'));
    assert.ok(q.prompt);
    assert.equal(q.options.length, 2);
    for (const { label, tag, emoji } of q.options) {
      assert.ok(label.length >= 4 && label.length <= 18, label);
      assert.ok(tag.length >= 2 && tag.length <= 4, tag);
      assert.ok(emoji);
    }
  });
  assert.equal(TIERS.length, 6);
  assert.equal(TIERS.at(-1).minScore, 0);
  TIERS.forEach((tier, i) => {
    if (i) assert.ok(tier.minScore < TIERS[i - 1].minScore);
    for (const key of ['title','badge','subtitle','summary','advice']) assert.ok(tier[key]);
  });
});

const host = { name: '小蓝', avatar: 0 };
const friend = { name: '小橘', avatar: 1 };

async function fixture(t, settings = {}, options = {}) {
  const server = createServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const streams = [];
  t.after(async () => {
    for (const reader of streams) await reader.cancel();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });

  async function request(path, token, body, status = 200) {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: token ? { 'x-player-token': token } : {},
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result).slice(0, 150));
    assert.equal(result.ok, status < 400);
    if (!result.ok) assert.ok(result.error);
    return result;
  }

  const created = await request('/api/rooms', null, { ...host, ...settings }, 201);
  const prefix = '/api/rooms/' + created.roomId + '/';
  const api = (action, ...args) => request(prefix + action, ...args);
  const answer = (token, questionIndex, choice, status) =>
    api('answer', token, { questionIndex, choice }, status).then(r => r.state);
  async function events(token) {
    const res = await fetch(base + prefix + 'events?token=' + token, {
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    streams.push(reader);
    let buffer = '';
    return async () => {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        buffer += value;
      }
      const end = buffer.indexOf('\n\n');
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      assert.match(event, /^event: state\ndata: /);
      return JSON.parse(event.split('data: ')[1]);
    };
  }
  return { base, request, created, api, answer, events, a: created.token };
}

function hidden(state) {
  assert.equal(state.partner.currentChoice, null);
  assert.equal(state.currentRevealed, false);
  assert.equal(state.isSame, null);
  assert.equal(state.report, null);
  assert.ok(!('answers' in state.partner));
  assert.ok(!('token' in state.partner));
}

test('sync HTTP and both SSE views through reveal, scoring and rematch', async t => {
  const { created, a, api, events, answer } = await fixture(t, { countMode: 'quick' });
  assert.match(created.roomId, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(created.playerId, 'host');
  assert.equal(created.state.totalQuestions, 18);
  const readA = await events(a);
  assert.equal((await readA()).status, 'waiting');
  const guest = await api('join', null, friend);
  const b = guest.token;
  assert.notEqual(a, b);
  assert.equal(guest.playerId, 'guest');
  assert.equal((await readA()).status, 'playing');
  const readB = await events(b);
  assert.deepEqual(await readB(), guest.state);
  await answer(a, 1, 0, 409);
  await api('rematch', b, {}, 409);
  let state;
  for (let i = 0; i < 18; i++) {
    const choice = i % 2;
    const same = i < 13;
    const other = same ? choice : 1 - choice;
    hidden(await answer(a, i, choice));
    const waiting = await readB();
    hidden(waiting);
    assert.equal(waiting.partner.answeredCurrent, true);
    assert.equal((await readA()).me.answers[i], choice);
    hidden((await api('state?token=' + b)).state);
    await api('next', a, {}, 409);
    const revealed = await answer(b, i, other);
    assert.deepEqual(await readB(), revealed);
    assert.equal(revealed.partner.currentChoice, choice);
    const view = await readA();
    assert.equal(view.currentRevealed, true);
    assert.equal(view.partner.currentChoice, other);
    assert.equal(view.isSame, same);
    await answer(a, i, 1 - choice, 409);
    state = (await api('next', i % 2 ? b : a, {})).state;
    assert.equal((await readA()).status, state.status);
    assert.equal((await readB()).currentIndex, state.currentIndex);
    if (i < 17) {
      hidden(state);
      assert.equal(state.currentIndex, i + 1);
    }
  }
  assert.equal(state.status, 'finished');
  const r = state.report;
  assert.deepEqual([r.sameCount, r.totalQuestions, r.overallScore], [13,18,72]);
  assert.deepEqual(r.tier, TIERS.find(tier => tier.minScore <= 72));
  assert.deepEqual(r.dimensions.map(d => d.score), [100,100,100,100,33,0]);
  assert.equal(r.strongestDim.score, 100);
  assert.equal(r.weakestDim.score, 0);
  assert.equal(r.sameHighlights.length, 4);
  assert.equal(r.diffHighlights.length, 4);
  assert.ok(r.narrative && r.shareText.includes('72%'));
  assert.equal(r.details.length, 18);
  r.details.forEach((d, i) => {
    const q = QUESTIONS.find(q => q.id === state.questionIds[i]);
    assert.equal(d.questionId, q.id);
    assert.equal(d.isSame, i < 13);
    assert.deepEqual(d.hostOption, q.options[i % 2]);
    assert.deepEqual(d.guestOption, q.options[i < 13 ? i % 2 : 1 - i % 2]);
  });
  await answer(b, 17, 1, 409);
  assert.deepEqual((await api('state', a)).state.report, r);
  await api('rematch', b, {});
  for (const s of [await readA(), await readB()]) {
    hidden(s);
    assert.equal(s.status, 'playing');
    assert.equal(s.currentIndex, 0);
    assert.deepEqual(s.me.answers, Array(18).fill(null));
    assert.equal(s.partner.answeredCount, 0);
  }
});

test('free pace hides answers until both finish, including live SSE progress', async t => {
  const { a, api, answer, events } = await fixture(t, { pace: 'free', dims: ['food','daily'] });
  const { token: b, state } = await api('join', null, friend);
  assert.equal(state.totalQuestions, 10);
  const read = await events(b);
  await read();
  await api('next', a, {}, 409);
  for (let i = 0; i < 5; i++) {
    const both = await Promise.all([answer(a, i, 0), answer(b, i, i % 2)]);
    both.forEach(hidden);
    hidden(await read());
    const update = await read();
    hidden(update);
    assert.equal(update.partner.answeredCount, i + 1);
  }
  for (let i = 5; i < 10; i++) {
    hidden(await answer(a, i, 0));
    hidden(await read());
  }
  const waiting = (await api('state', b)).state;
  hidden(waiting);
  assert.equal(waiting.partner.answeredCount, 10);
  for (let i = 5; i < 9; i++) {
    hidden(await answer(b, i, i % 2));
    hidden(await read());
  }
  const end = await answer(b, 9, 1);
  assert.deepEqual(await read(), end);
  assert.equal(end.status, 'finished');
  assert.equal(end.report.overallScore, 50);
  assert.equal(end.report.sameCount, 5);
  assert.deepEqual(end.report.dimensions.map(d => d.id), ['food','daily']);
  assert.deepEqual((await api('state', a)).state.report, end.report);
});

test('solo bot answers each sync question and restarts', async t => {
  const { api, events, a, answer } = await fixture(t,
    { countMode: 'quick', dims: ['soul'] }, { botDelayMs: 10 });
  const read = await events(a);
  await read();
  const { state } = await api('add-bot', a, {});
  assert.equal(state.partner.isBot, true);
  assert.equal(state.partner.name, '阿梨 · 陪测搭子');
  await read();
  for (let i = 0; i < 3; i++) {
    await answer(a, i, 0);
    hidden(await read());
    assert.equal((await read()).currentRevealed, true);
    await api('next', a, {});
    assert.equal((await read()).status, i === 2 ? 'finished' : 'playing');
  }
  await api('rematch', a, {});
  hidden(await read());
  const botFirst = await read();
  hidden(botFirst);
  assert.equal(botFirst.partner.answeredCurrent, true);
});

test('auth, invalid inputs, health, static allowlist and traversal', async t => {
  const { base, request, api, created, a, answer } = await fixture(t, { countMode: 'full' });
  assert.equal(created.state.totalQuestions, 48);
  assert.equal((await request('/api/health')).activeRooms, 1);
  await api('state', 'bad', undefined, 401);
  await api('events?token=bad', null, undefined, 401);
  await api('add-bot?token=' + a, null, {}, 401);
  await request('/api/rooms', null, { ...host, dims: [] }, 400);
  await request('/api/rooms', null, '{', 400);
  await request('/api/rooms', null, 'a'.repeat(20000), 413);
  const { token: b } = await api('join', null, friend);
  await api('join', null, friend, 409);
  await api('add-bot', b, {}, 403);
  await api('add-bot', a, {}, 409);
  await answer('wrong', 0, 0, 401);
  await answer(a, 0, '0', 400);
  await answer(a, -1, 0, 400);
  await answer(a, 48, 1, 400);
  await request('/server/server.js', null, undefined, 404);
  const js = await fetch(base + '/shared/questions.js');
  assert.match(await js.text(), /FriendSyncBinaryData/);
  for (const path of ['/../CONTRACT.md','/%2e%2e/server/server.js','/..%5cCONTRACT.md','/x%2f..%2f..%2fCONTRACT.md']) {
    const status = await new Promise((resolve, reject) => {
      http.get(base, { path }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(status, 403);
  }
});

test('free pace tracks skipped questions and freezes the finished report', t => {
  const store = new RoomStore();
  t.after(() => store.destroy());
  const { roomId, token } = store.createRoom({
    ...host, pace: 'free', countMode: 'quick', dims: ['gaming'],
  });
  const guest = store.joinRoom(roomId, friend);
  for (const questionIndex of [1, 0, 2]) {
    const body = { questionIndex, choice: 0 };
    const state = store.submitAnswer(roomId, token, body);
    if (questionIndex === 1) assert.equal(state.currentIndex, 0);
    store.submitAnswer(roomId, guest.token, body);
  }
  const { report } = store.getPlayerState(roomId, token);
  assert.equal(report.overallScore, 100);
  assert.throws(() => { report.details[0].hostChoice = 1; }, TypeError);
  store.rematch(roomId, token);
  assert.equal(report.sameCount, 3);
});

test('idle room expires with a pending bot', async t => {
  const { request, api, a } = await fixture(t, {}, { ttlMs: 100, botDelayMs: 300 });
  await api('add-bot', a, {});
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal((await request('/api/health')).activeRooms, 0);
  await api('state', a, undefined, 404);
});
