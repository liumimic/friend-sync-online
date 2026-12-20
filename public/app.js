(function () {
  'use strict';

  const Data = window.FriendSyncBinaryData;
  const QUESTION_MAP = new Map(Data.QUESTIONS.map(q => [q.id, q]));
  const DIM_MAP = new Map(Data.DIMENSIONS.map(d => [d.id, d]));

  const AVATARS = [
    { emoji: '🦊', bg: 'linear-gradient(135deg, #ff9a6c, #ff6b4a)' },
    { emoji: '🐱', bg: 'linear-gradient(135deg, #b892ff, #7a5af8)' },
    { emoji: '🐼', bg: 'linear-gradient(135deg, #48c9b0, #1f9d8b)' },
    { emoji: '🐰', bg: 'linear-gradient(135deg, #ff85b3, #e05692)' },
    { emoji: '🐶', bg: 'linear-gradient(135deg, #f7b731, #eb8c1c)' },
    { emoji: '🦉', bg: 'linear-gradient(135deg, #6a89cc, #4a69bd)' },
    { emoji: '🐸', bg: 'linear-gradient(135deg, #78e08f, #38ada9)' },
    { emoji: '🌟', bg: 'linear-gradient(135deg, #f8a5c2, #786fa6)' },
  ];

  const SESSION_KEY = 'friend_sync_online_session_v1';

  const ui = {
    view: 'home',
    createAvatar: 0,
    joinAvatar: 1,
    pace: 'sync',
    countMode: 'standard',
    selectedDims: new Set(Data.DIMENSIONS.map(d => d.id)),
    roomId: '',
    token: '',
    roomState: null,
    sessionGen: 0,
    lastRevision: 0,
    freeCursor: 0,
    detailFilter: 'all',
    eventSource: null,
    submitting: false,
    reportRenderedKey: '',
    revealRenderedKey: '',
    lastRenderedIndex: -1,
    freeAdvanceTimer: null,
  };

  const $ = id => document.getElementById(id);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function applyAvatar(node, idx) {
    const av = AVATARS[Number.isInteger(idx) ? Math.abs(idx) % AVATARS.length : 0];
    node.textContent = av.emoji;
    node.style.background = av.bg;
  }

  let toastTimer = null;
  function showToast(msg) {
    const node = $('toast');
    node.textContent = msg;
    node.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('is-visible'), 2400);
  }

  function showView(name) {
    ui.view = name;
    document.querySelectorAll('.view').forEach(v => {
      v.classList.toggle('is-active', v.id === 'view-' + name);
    });
    const badge = $('top-room-badge');
    if (name === 'home' || !ui.roomId) {
      badge.style.display = 'none';
    } else {
      badge.style.display = 'inline-flex';
      $('top-room-id').textContent = '房间 ' + ui.roomId;
    }
  }

  async function api(method, path, body) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (ui.token) headers['x-player-token'] = ui.token;
    const res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || ('请求失败 (' + res.status + ')'));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function copyText(text, okMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast(okMsg);
        return;
      }
    } catch {}
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    document.body.removeChild(ta);
    showToast(ok ? okMsg : '复制失败，请手动复制');
  }

  function saveSession() {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ roomId: ui.roomId, token: ui.token }));
    } catch {}
  }

  function clearSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch {}
  }

  function closeStream() {
    if (ui.eventSource) {
      ui.eventSource.close();
      ui.eventSource = null;
    }
  }

  function connectStream() {
    closeStream();
    if (!ui.roomId || !ui.token) return;
    const gen = ui.sessionGen;
    const roomId = ui.roomId;
    const url = '/api/rooms/' + encodeURIComponent(roomId) + '/events?token=' + encodeURIComponent(ui.token);
    const es = new EventSource(url);
    ui.eventSource = es;
    es.addEventListener('state', ev => {
      if (gen !== ui.sessionGen) return;
      try {
        const nextState = JSON.parse(ev.data);
        applyRoomState(nextState, gen);
      } catch {}
    });
    es.onerror = async () => {
      if (gen !== ui.sessionGen) return;
      if (es.readyState !== EventSource.CLOSED) return;
      try {
        const res = await api('GET', '/api/rooms/' + encodeURIComponent(roomId) + '/state');
        if (gen !== ui.sessionGen) return;
        applyRoomState(res.state, gen);
        setTimeout(() => { if (gen === ui.sessionGen) connectStream(); }, 1500);
      } catch (err) {
        if (gen !== ui.sessionGen) return;
        if (err && (err.status === 401 || err.status === 404)) {
          leaveRoom(true);
          showToast('房间已过期或已关闭，已返回大厅');
        } else {
          setTimeout(() => { if (gen === ui.sessionGen) connectStream(); }, 2500);
        }
      }
    };
  }

  function leaveRoom(resetUrl) {
    ui.sessionGen += 1;
    ui.lastRevision = 0;
    clearTimeout(ui.freeAdvanceTimer);
    closeStream();
    clearSession();
    ui.roomId = '';
    ui.token = '';
    ui.roomState = null;
    ui.freeCursor = 0;
    ui.reportRenderedKey = '';
    ui.revealRenderedKey = '';
    ui.lastRenderedIndex = -1;
    if (resetUrl && window.location.search) {
      history.replaceState(null, '', window.location.pathname);
    }
    showView('home');
  }

  // ---- Lobby Initialization ----
  function renderAvatarRow(containerId, currentIdx, onPick) {
    const wrap = $(containerId);
    clear(wrap);
    AVATARS.forEach((av, idx) => {
      const btn = el('button', 'avatar-choice' + (currentIdx === idx ? ' is-selected' : ''), av.emoji);
      btn.type = 'button';
      btn.style.background = av.bg;
      btn.setAttribute('aria-label', '选择头像 ' + (idx + 1));
      btn.addEventListener('click', () => onPick(idx));
      wrap.appendChild(btn);
    });
  }

  function countQuestionsForSelection() {
    const maxTier = ui.countMode === 'quick' ? 1 : ui.countMode === 'standard' ? 2 : 3;
    return Data.QUESTIONS.filter(q => ui.selectedDims.has(q.dim) && q.tier <= maxTier).length;
  }

  function renderCreateDims() {
    const wrap = $('create-dims');
    clear(wrap);
    Data.DIMENSIONS.forEach(d => {
      const active = ui.selectedDims.has(d.id);
      const btn = el('button', 'dim-toggle' + (active ? ' is-selected' : ''));
      btn.type = 'button';
      btn.appendChild(el('span', '', d.icon));
      btn.appendChild(el('span', '', d.name));
      if (active) btn.style.background = d.color;
      btn.addEventListener('click', () => {
        if (ui.selectedDims.has(d.id)) {
          if (ui.selectedDims.size <= 1) {
            showToast('至少保留 1 个维度哦');
            return;
          }
          ui.selectedDims.delete(d.id);
        } else {
          ui.selectedDims.add(d.id);
        }
        renderCreateDims();
      });
      wrap.appendChild(btn);
    });
    const total = countQuestionsForSelection();
    $('create-count-hint').textContent = '已选 ' + ui.selectedDims.size + ' 维度 · 共 ' + total + ' 题';
  }

  function initLobby() {
    const pills = $('home-dim-pills');
    clear(pills);
    Data.DIMENSIONS.forEach(d => {
      const p = el('span', 'dim-pill');
      p.appendChild(el('span', '', d.icon));
      p.appendChild(el('span', '', d.name));
      p.style.borderColor = d.color + '38';
      pills.appendChild(p);
    });

    const redrawCreateAvatars = () => renderAvatarRow('create-avatars', ui.createAvatar, idx => {
      ui.createAvatar = idx;
      redrawCreateAvatars();
    });
    const redrawJoinAvatars = () => renderAvatarRow('join-avatars', ui.joinAvatar, idx => {
      ui.joinAvatar = idx;
      redrawJoinAvatars();
    });
    redrawCreateAvatars();
    redrawJoinAvatars();
    renderCreateDims();

    document.querySelectorAll('#pace-picker .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        ui.pace = btn.dataset.pace;
        document.querySelectorAll('#pace-picker .seg-btn').forEach(b => b.classList.toggle('is-selected', b === btn));
      });
    });

    document.querySelectorAll('#count-picker .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        ui.countMode = btn.dataset.count;
        document.querySelectorAll('#count-picker .seg-btn').forEach(b => b.classList.toggle('is-selected', b === btn));
        renderCreateDims();
      });
    });
  }

  // ---- Room State Router ----
  function applyRoomState(nextState, expectedGen) {
    if (expectedGen !== undefined && expectedGen !== ui.sessionGen) return;
    if (!nextState || (ui.roomId && nextState.roomId !== ui.roomId)) return;
    if (typeof nextState.revision === 'number') {
      if (nextState.revision < ui.lastRevision) return;
      ui.lastRevision = nextState.revision;
    }
    const prevStatus = ui.roomState ? ui.roomState.status : null;
    ui.roomState = nextState;
    ui.roomId = nextState.roomId;

    if (nextState.status === 'waiting') {
      renderWaitingRoom(nextState);
      showView('waiting');
      return;
    }

    if (nextState.status === 'playing') {
      // If transitioning from finished (rematch) or waiting -> reset free cursor cleanly
      if (prevStatus !== 'playing') {
        ui.reportRenderedKey = '';
        const firstUnanswered = nextState.me.answers.findIndex(a => a === null);
        ui.freeCursor = firstUnanswered === -1 ? nextState.totalQuestions : firstUnanswered;
      }
      renderQuizRoom(nextState);
      if (ui.view !== 'quiz') showView('quiz');
      return;
    }

    if (nextState.status === 'finished' && nextState.report) {
      const renderKey = nextState.roomId + ':' + nextState.report.sameCount + ':' + nextState.report.totalQuestions + ':' + nextState.me.answeredCount;
      if (ui.view !== 'report' || ui.reportRenderedKey !== renderKey) {
        ui.reportRenderedKey = renderKey;
        ui.detailFilter = 'all';
        renderReportView(nextState);
        showView('report');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  }

  // ---- Waiting Room ----
  function renderWaitingRoom(st) {
    const paceLabel = st.pace === 'sync' ? '逐题同步揭晓' : '各自畅答最后揭晓';
    $('waiting-meta').textContent = '共 ' + st.totalQuestions + ' 道二选一 · ' + paceLabel;
    $('waiting-room-code').textContent = st.roomId;
    applyAvatar($('wait-host-avatar'), st.me.avatar);
    $('wait-host-name').textContent = st.me.name + '（你）';
  }

  // ---- Live Quiz Room ----
  function renderQuizRoom(st) {
    // Update players HUD
    applyAvatar($('hud-me-avatar'), st.me.avatar);
    $('hud-me-name').textContent = st.me.name + '（你）';

    const partner = st.partner;
    if (partner) {
      applyAvatar($('hud-partner-avatar'), partner.avatar);
      $('hud-partner-name').textContent = partner.name;
    }

    const isSync = st.pace === 'sync';
    const qIdx = isSync ? st.currentIndex : Math.min(ui.freeCursor, st.totalQuestions - 1);
    const allFreeDone = !isSync && ui.freeCursor >= st.totalQuestions && st.me.answeredCount >= st.totalQuestions;

    const qId = st.questionIds[qIdx];
    const q = QUESTION_MAP.get(qId);
    const dim = DIM_MAP.get(q.dim);

    const badge = $('quiz-dim-badge');
    badge.textContent = dim.icon + ' ' + dim.name;
    badge.style.background = dim.color;

    const shownNum = allFreeDone ? st.totalQuestions : (qIdx + 1);
    $('quiz-counter').textContent = shownNum + ' / ' + st.totalQuestions;

    const pct = Math.round((shownNum / st.totalQuestions) * 100);
    const fill = $('quiz-progress-fill');
    fill.style.width = pct + '%';
    fill.style.background = dim.color;

    const card = $('quiz-card');
    card.style.setProperty('--active-dim-color', dim.color);

    // Status lines
    const meStatus = $('hud-me-status');
    const partnerStatus = $('hud-partner-status');
    if (isSync) {
      const myChoice = st.me.answers[st.currentIndex];
      meStatus.textContent = myChoice !== null ? '✓ 已锁定本题' : '思考中…';
      meStatus.classList.toggle('is-done', myChoice !== null);
      if (partner) {
        partnerStatus.textContent = partner.answeredCurrent ? '✓ 已锁定本题' : (partner.online ? '思考中…' : '重连中…');
        partnerStatus.classList.toggle('is-done', Boolean(partner.answeredCurrent));
      }
    } else {
      meStatus.textContent = '已完成 ' + st.me.answeredCount + ' / ' + st.totalQuestions;
      meStatus.classList.toggle('is-done', st.me.answeredCount >= st.totalQuestions);
      if (partner) {
        partnerStatus.textContent = '已完成 ' + partner.answeredCount + ' / ' + st.totalQuestions;
        partnerStatus.classList.toggle('is-done', partner.answeredCount >= st.totalQuestions);
      }
    }

    // Free mode waiting for partner
    if (allFreeDone) {
      $('quiz-question-stage').style.display = 'none';
      $('quiz-waiting-partner-stage').style.display = '';
      $('waiting-partner-text').textContent = partner
        ? ('正在等待 ' + partner.name + ' 完成答题（当前进度 ' + partner.answeredCount + ' / ' + st.totalQuestions + ' 题），双方完成后自动揭晓默契报告！')
        : '正在等待好友完成…';
      return;
    }

    $('quiz-question-stage').style.display = '';
    $('quiz-waiting-partner-stage').style.display = 'none';
    $('quiz-prompt').textContent = q.prompt;

    const myChoice = st.me.answers[qIdx];
    const revealed = isSync && st.currentRevealed;
    const partnerChoice = revealed && partner ? partner.currentChoice : null;
    const isSame = revealed && myChoice !== null && partnerChoice !== null && myChoice === partnerChoice;

    [0, 1].forEach(idx => {
      const opt = q.options[idx];
      const btn = $('choice-' + idx);
      $('choice-' + idx + '-emoji').textContent = opt.emoji;
      $('choice-' + idx + '-label').textContent = opt.label;
      $('choice-' + idx + '-tag').textContent = opt.tag;

      btn.disabled = revealed;
      btn.classList.toggle('is-mine', !revealed && myChoice === idx);
      btn.classList.toggle('is-match-win', isSame && myChoice === idx);
      btn.classList.toggle('is-dimmed', revealed && myChoice !== idx && partnerChoice !== idx);

      const picks = $('choice-' + idx + '-picks');
      clear(picks);
      if (myChoice === idx) {
        picks.appendChild(el('span', 'pick-pill me', st.me.name + '（你）'));
      }
      if (revealed && partnerChoice === idx && partner) {
        picks.appendChild(el('span', 'pick-pill partner', partner.name));
      }
    });

    // Clear leftover focus ring when advancing to a new question
    if (ui.lastRenderedIndex !== qIdx) {
      ui.lastRenderedIndex = qIdx;
      if (document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('choice-card')) {
        document.activeElement.blur();
      }
    }

    // Reveal slot (sync mode) vs footer (free mode)
    const revealSlot = $('quiz-reveal-slot');
    const revealKey = isSync
      ? ('sync:' + st.currentIndex + ':' + revealed + ':' + myChoice + ':' + partnerChoice + ':' + st.totalQuestions)
      : 'free';

    if (isSync) {
      $('quiz-free-footer').style.display = 'none';
      if (ui.revealRenderedKey !== revealKey) {
        ui.revealRenderedKey = revealKey;
        clear(revealSlot);
        if (revealed) {
          const bar = el('div', 'reveal-bar ' + (isSame ? 'is-same' : 'is-diff'));
          const msg = isSame
            ? '✨ 默契命中！你和 ' + partner.name + ' 选得一模一样！'
            : '⚡ 灵魂分歧！一个选了「' + q.options[myChoice].tag + '」，一个选了「' + q.options[partnerChoice].tag + '」';
          bar.appendChild(el('span', 'reveal-title', msg));

          const isLast = st.currentIndex === st.totalQuestions - 1;
          const nextBtn = el('button', 'btn ' + (isLast ? 'btn-primary' : 'btn-accent') + ' btn-sm', isLast ? '揭晓完整默契报告 🎉' : '下一题 →');
          nextBtn.type = 'button';
          nextBtn.id = 'btn-sync-next';
          nextBtn.dataset.action = 'sync-next';
          bar.appendChild(nextBtn);
          revealSlot.appendChild(bar);
        } else if (myChoice !== null) {
          const bar = el('div', 'reveal-bar is-waiting');
          bar.appendChild(el('span', '', '✓ 你已锁定选择，等待 ' + (partner ? partner.name : '好友') + ' 做出决定…（双方选完即刻揭晓）'));
          revealSlot.appendChild(bar);
        }
      }
    } else {
      if (ui.revealRenderedKey !== 'free') {
        ui.revealRenderedKey = 'free';
        clear(revealSlot);
      }
      $('quiz-free-footer').style.display = 'flex';
      $('btn-free-prev').disabled = qIdx === 0;
      const nextBtn = $('btn-free-next');
      if (myChoice !== null) {
        nextBtn.style.display = '';
        nextBtn.textContent = qIdx === st.totalQuestions - 1 ? '提交并查看进度 ✓' : '下一题 →';
      } else {
        nextBtn.style.display = 'none';
      }
    }
  }

  async function handleChoose(choice) {
    const st = ui.roomState;
    if (!st || st.status !== 'playing' || ui.submitting) return;
    const isSync = st.pace === 'sync';
    if (isSync && st.currentRevealed) return;
    const qIdx = isSync ? st.currentIndex : ui.freeCursor;
    if (qIdx < 0 || qIdx >= st.totalQuestions) return;

    const gen = ui.sessionGen;
    ui.submitting = true;
    try {
      const data = await api('POST', '/api/rooms/' + encodeURIComponent(ui.roomId) + '/answer', {
        questionIndex: qIdx,
        choice,
      });
      if (gen !== ui.sessionGen) return;
      if (!isSync) {
        clearTimeout(ui.freeAdvanceTimer);
        applyRoomState(data.state, gen);
        if (data.state.status === 'playing') {
          ui.freeAdvanceTimer = setTimeout(() => {
            if (gen === ui.sessionGen && ui.roomState && ui.roomState.status === 'playing' && ui.roomState.pace === 'free') {
              ui.freeCursor = Math.min(ui.roomState.totalQuestions, qIdx + 1);
              renderQuizRoom(ui.roomState);
            }
          }, 180);
        }
      } else {
        applyRoomState(data.state, gen);
      }
    } catch (err) {
      if (gen === ui.sessionGen) showToast(err.message || '提交失败');
    } finally {
      ui.submitting = false;
    }
  }

  async function handleSyncNext() {
    if (!ui.roomState || ui.submitting) return;
    const gen = ui.sessionGen;
    ui.submitting = true;
    try {
      const data = await api('POST', '/api/rooms/' + encodeURIComponent(ui.roomId) + '/next', {});
      applyRoomState(data.state, gen);
    } catch (err) {
      if (gen === ui.sessionGen) showToast(err.message || '推进失败');
    } finally {
      ui.submitting = false;
    }
  }

  // ---- Report View & SVG Radar ----
  function renderRadarSvg(dimensions) {
    const slot = $('report-radar-slot');
    clear(slot);

    if (dimensions.length < 3) {
      slot.appendChild(el('div', 'advice-pill', '测试维度少于 3 个，请查看右侧各维度一致率条 📊'));
      return;
    }

    const ns = 'http://www.w3.org/2000/svg';
    const size = 300;
    const cx = 150;
    const cy = 152;
    const radius = 90;
    const n = dimensions.length;

    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('class', 'radar-svg');

    const defs = document.createElementNS(ns, 'defs');
    const grad = document.createElementNS(ns, 'linearGradient');
    grad.setAttribute('id', 'radarFillGrad');
    grad.setAttribute('x1', '0%');
    grad.setAttribute('y1', '0%');
    grad.setAttribute('x2', '100%');
    grad.setAttribute('y2', '100%');
    const s1 = document.createElementNS(ns, 'stop');
    s1.setAttribute('offset', '0%');
    s1.setAttribute('stop-color', '#ff6b4a');
    s1.setAttribute('stop-opacity', '0.35');
    const s2 = document.createElementNS(ns, 'stop');
    s2.setAttribute('offset', '100%');
    s2.setAttribute('stop-color', '#7a5af8');
    s2.setAttribute('stop-opacity', '0.32');
    grad.appendChild(s1);
    grad.appendChild(s2);
    defs.appendChild(grad);
    svg.appendChild(defs);

    const pointAt = (idx, ratio) => {
      const angle = (Math.PI * 2 * idx) / n - Math.PI / 2;
      return [cx + Math.cos(angle) * radius * ratio, cy + Math.sin(angle) * radius * ratio];
    };

    [0.25, 0.5, 0.75, 1].forEach(level => {
      const poly = document.createElementNS(ns, 'polygon');
      poly.setAttribute('points', dimensions.map((_, i) => pointAt(i, level).map(v => v.toFixed(1)).join(',')).join(' '));
      poly.setAttribute('fill', level === 1 ? '#faf7f2' : 'none');
      poly.setAttribute('stroke', 'rgba(31, 27, 45, 0.11)');
      poly.setAttribute('stroke-width', '1');
      svg.appendChild(poly);
    });

    dimensions.forEach((d, i) => {
      const [x2, y2] = pointAt(i, 1);
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', cx);
      line.setAttribute('y1', cy);
      line.setAttribute('x2', x2.toFixed(1));
      line.setAttribute('y2', y2.toFixed(1));
      line.setAttribute('stroke', 'rgba(31, 27, 45, 0.11)');
      line.setAttribute('stroke-width', '1');
      svg.appendChild(line);

      const [lx, ly] = pointAt(i, 1.28);
      const t1 = document.createElementNS(ns, 'text');
      t1.setAttribute('x', lx.toFixed(1));
      t1.setAttribute('y', ly.toFixed(1));
      t1.setAttribute('text-anchor', 'middle');
      t1.setAttribute('dominant-baseline', 'middle');
      t1.setAttribute('font-size', '11.5');
      t1.setAttribute('font-weight', '700');
      t1.setAttribute('fill', '#1f1b2d');
      t1.textContent = d.icon + ' ' + d.name;
      svg.appendChild(t1);

      const t2 = document.createElementNS(ns, 'text');
      t2.setAttribute('x', lx.toFixed(1));
      t2.setAttribute('y', (ly + 14).toFixed(1));
      t2.setAttribute('text-anchor', 'middle');
      t2.setAttribute('dominant-baseline', 'middle');
      t2.setAttribute('font-size', '10.5');
      t2.setAttribute('font-weight', '800');
      t2.setAttribute('fill', d.color);
      t2.textContent = d.sameCount + '/' + d.totalCount + ' (' + d.score + '%)';
      svg.appendChild(t2);
    });

    const pts = dimensions.map((d, i) => pointAt(i, Math.max(0.08, d.score / 100)));
    const dataPoly = document.createElementNS(ns, 'polygon');
    dataPoly.setAttribute('points', pts.map(p => p.map(v => v.toFixed(1)).join(',')).join(' '));
    dataPoly.setAttribute('fill', 'url(#radarFillGrad)');
    dataPoly.setAttribute('stroke', '#ff6b4a');
    dataPoly.setAttribute('stroke-width', '2.5');
    dataPoly.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(dataPoly);

    pts.forEach(([px, py], i) => {
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', px.toFixed(1));
      dot.setAttribute('cy', py.toFixed(1));
      dot.setAttribute('r', '4.5');
      dot.setAttribute('fill', dimensions[i].color);
      dot.setAttribute('stroke', '#fff');
      dot.setAttribute('stroke-width', '2');
      svg.appendChild(dot);
    });

    slot.appendChild(svg);
  }

  function getHostGuestNames(st) {
    const hostName = st.me.role === 'host' ? st.me.name : (st.partner ? st.partner.name : '房主');
    const guestName = st.me.role === 'guest' ? st.me.name : (st.partner ? st.partner.name : '好友');
    return { hostName, guestName };
  }

  function renderHighlights(container, items, isDiff, hostName, guestName) {
    clear(container);
    if (!items.length) {
      container.appendChild(el('div', 'advice-pill', isDiff ? '竟然一道分歧都没有！你们是复制粘贴出来的吗 ✨' : '虽然选法不同，但反差搭子往往最能擦出火花！'));
      return;
    }
    items.forEach(item => {
      const box = el('div', 'highlight-item');
      box.appendChild(el('div', 'highlight-q', item.dimIcon + ' ' + item.prompt));
      if (!isDiff) {
        const row = el('div', 'compare-row');
        row.appendChild(el('span', 'compare-who', '双方同选：'));
        row.appendChild(el('span', '', item.hostOption.emoji + ' ' + item.hostOption.label + '（' + item.hostOption.tag + '）'));
        box.appendChild(row);
      } else {
        const r1 = el('div', 'compare-row');
        r1.appendChild(el('span', 'compare-who', hostName + '：'));
        r1.appendChild(el('span', '', item.hostOption.emoji + ' ' + item.hostOption.label + '（' + item.hostOption.tag + '）'));
        const r2 = el('div', 'compare-row');
        r2.appendChild(el('span', 'compare-who', guestName + '：'));
        r2.appendChild(el('span', '', item.guestOption.emoji + ' ' + item.guestOption.label + '（' + item.guestOption.tag + '）'));
        box.appendChild(r1);
        box.appendChild(r2);
      }
      container.appendChild(box);
    });
  }

  function renderDetails(st) {
    const r = st.report;
    const { hostName, guestName } = getHostGuestNames(st);
    const bar = $('details-filter-bar');
    clear(bar);

    const filters = [
      { id: 'all', label: '全部 (' + r.totalQuestions + ')' },
      { id: 'same', label: '选一样 (' + r.sameCount + ')' },
      { id: 'diff', label: '选不同 (' + (r.totalQuestions - r.sameCount) + ')' },
      ...r.dimensions.map(d => ({ id: 'dim:' + d.id, label: d.icon + ' ' + d.name })),
    ];

    filters.forEach(f => {
      const btn = el('button', 'filter-btn' + (ui.detailFilter === f.id ? ' is-active' : ''), f.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        ui.detailFilter = f.id;
        renderDetails(st);
      });
      bar.appendChild(btn);
    });

    const filtered = r.details.filter(d => {
      if (ui.detailFilter === 'all') return true;
      if (ui.detailFilter === 'same') return d.isSame;
      if (ui.detailFilter === 'diff') return !d.isSame;
      if (ui.detailFilter.startsWith('dim:')) return d.dim === ui.detailFilter.slice(4);
      return true;
    });

    $('details-count-label').textContent = '共显示 ' + filtered.length + ' / ' + r.totalQuestions + ' 题';

    const list = $('report-detail-list');
    clear(list);
    if (!filtered.length) {
      list.appendChild(el('div', 'advice-pill', '当前筛选条件下没有题目'));
      return;
    }

    filtered.forEach(item => {
      const row = el('div', 'detail-row');
      const head = el('div', 'detail-head');
      head.appendChild(el('span', '', item.dimIcon + ' ' + item.dimName));
      const tag = el('span', '', item.isSame ? '✅ 选得一样' : '⚡ 选了不同');
      tag.style.color = item.isSame ? '#1f9d8b' : '#e45334';
      head.appendChild(tag);
      row.appendChild(head);
      row.appendChild(el('div', 'highlight-q', item.prompt));

      if (item.isSame) {
        const c = el('div', 'compare-row');
        c.appendChild(el('span', 'compare-who', '两人同选：'));
        c.appendChild(el('span', '', item.hostOption.emoji + ' ' + item.hostOption.label + ' [' + item.hostOption.tag + ']'));
        row.appendChild(c);
      } else {
        const r1 = el('div', 'compare-row');
        r1.appendChild(el('span', 'compare-who', hostName + '：'));
        r1.appendChild(el('span', '', item.hostOption.emoji + ' ' + item.hostOption.label + ' [' + item.hostOption.tag + ']'));
        const r2 = el('div', 'compare-row');
        r2.appendChild(el('span', 'compare-who', guestName + '：'));
        r2.appendChild(el('span', '', item.guestOption.emoji + ' ' + item.guestOption.label + ' [' + item.guestOption.tag + ']'));
        row.appendChild(r1);
        row.appendChild(r2);
      }
      list.appendChild(row);
    });
  }

  function renderReportView(st) {
    const r = st.report;
    const { hostName, guestName } = getHostGuestNames(st);

    $('report-pair').textContent = hostName + '  ×  ' + guestName;
    $('report-tier-title').textContent = r.tier.badge + ' ' + r.tier.title;
    $('report-tier-sub').textContent = r.tier.subtitle;
    $('report-narrative').textContent = r.narrative;
    $('report-advice').textContent = '💡 默契建议：' + r.tier.advice;
    $('report-same-ratio').textContent = r.sameCount + ' / ' + r.totalQuestions + ' 题相同';

    // Ring animation
    const arc = $('score-ring-arc');
    const circ = 2 * Math.PI * 66;
    arc.style.transition = 'none';
    arc.style.strokeDashoffset = String(circ);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        arc.style.transition = 'stroke-dashoffset 0.85s cubic-bezier(0.22, 1, 0.36, 1)';
        arc.style.strokeDashoffset = String(circ * (1 - r.overallScore / 100));
      });
    });

    const scoreNode = $('report-score');
    const t0 = performance.now();
    function step(now) {
      const p = Math.min(1, (now - t0) / 680);
      scoreNode.textContent = Math.round(r.overallScore * (1 - Math.pow(1 - p, 3))) + '%';
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);

    // KPIs
    const kpiWrap = $('report-kpis');
    clear(kpiWrap);
    [
      { label: '选一样的题数', value: r.sameCount + ' / ' + r.totalQuestions + ' 题', color: '#1f9d8b' },
      { label: '最同频维度', value: r.strongestDim.icon + ' ' + r.strongestDim.name + ' ' + r.strongestDim.score + '%', color: r.strongestDim.color },
      { label: '最大反差维度', value: r.weakestDim.icon + ' ' + r.weakestDim.name + ' ' + r.weakestDim.score + '%', color: r.weakestDim.color },
      { label: '本次覆盖维度', value: r.dimensions.length + ' 大维度', color: '#7a5af8' },
    ].forEach(k => {
      const box = el('div', 'kpi-box');
      box.appendChild(el('div', 'kpi-label', k.label));
      const v = el('div', 'kpi-value', k.value);
      v.style.color = k.color;
      box.appendChild(v);
      kpiWrap.appendChild(box);
    });

    renderRadarSvg(r.dimensions);

    const barsWrap = $('report-dim-bars');
    clear(barsWrap);
    r.dimensions.forEach(d => {
      const item = el('div', 'dim-bar-item');
      const head = el('div', 'dim-bar-head');
      head.appendChild(el('span', '', d.icon + ' ' + d.name + '（选一样 ' + d.sameCount + '/' + d.totalCount + ' 题）'));
      const sc = el('span', '', d.score + '%');
      sc.style.color = d.color;
      head.appendChild(sc);

      const track = el('div', 'dim-bar-track');
      const barFill = el('div', 'dim-bar-fill');
      barFill.style.width = d.score + '%';
      barFill.style.background = d.color;
      track.appendChild(barFill);

      item.appendChild(head);
      item.appendChild(track);
      item.appendChild(el('div', 'dim-bar-insight', d.insight));
      barsWrap.appendChild(item);
    });

    renderHighlights($('report-same-highlights'), r.sameHighlights, false, hostName, guestName);
    renderHighlights($('report-diff-highlights'), r.diffHighlights, true, hostName, guestName);
    renderDetails(st);
  }

  // ---- 2x Canvas Report Poster Export ----
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function wrapText(ctx, text, x, y, maxW, lh, maxLines) {
    const chars = Array.from(String(text || ''));
    let line = '';
    let count = 0;
    for (let i = 0; i < chars.length; i++) {
      const t = line + chars[i];
      if (ctx.measureText(t).width > maxW && line) {
        count++;
        if (maxLines && count >= maxLines) {
          ctx.fillText(line.slice(0, -1) + '…', x, y);
          return y + lh;
        }
        ctx.fillText(line, x, y);
        line = chars[i];
        y += lh;
      } else {
        line = t;
      }
    }
    if (line) {
      ctx.fillText(line, x, y);
      y += lh;
    }
    return y;
  }

  function exportPoster() {
    const st = ui.roomState;
    if (!st || !st.report) return;
    const r = st.report;
    const { hostName, guestName } = getHostGuestNames(st);

    const W = 750;
    const H = 960 + r.dimensions.length * 46;
    const canvas = document.createElement('canvas');
    canvas.width = W * 2;
    canvas.height = H * 2;
    const ctx = canvas.getContext('2d');
    ctx.scale(2, 2);

    ctx.fillStyle = '#faf7f2';
    ctx.fillRect(0, 0, W, H);

    const font = '"PingFang SC", "Microsoft YaHei UI", sans-serif';
    ctx.fillStyle = '#665e77';
    ctx.font = '800 20px ' + font;
    ctx.fillText('VS 双人实时默契研究所 · 二选一同频战报', 44, 58);

    roundRect(ctx, 34, 82, W - 68, H - 134, 28);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = 'rgba(31, 27, 45, 0.08)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#665e77';
    ctx.font = '700 22px ' + font;
    ctx.fillText(hostName + '  ×  ' + guestName + '  ·  ' + r.sameCount + ' / ' + r.totalQuestions + ' 题选得一模一样', 66, 138);

    ctx.fillStyle = '#ff6b4a';
    ctx.font = '900 76px ' + font;
    ctx.fillText(r.overallScore + '%', 66, 228);

    ctx.fillStyle = '#1f1b2d';
    ctx.font = '900 32px ' + font;
    ctx.fillText(r.tier.badge + ' ' + r.tier.title, 278, 194);

    ctx.fillStyle = '#e45334';
    ctx.font = '700 18px ' + font;
    ctx.fillText(r.tier.subtitle, 278, 228);

    roundRect(ctx, 66, 260, W - 132, 126, 16);
    ctx.fillStyle = '#f5f1ea';
    ctx.fill();
    ctx.fillStyle = '#1f1b2d';
    ctx.font = '500 18px ' + font;
    wrapText(ctx, r.narrative, 86, 296, W - 172, 28, 4);

    let y = 434;
    ctx.fillStyle = '#1f1b2d';
    ctx.font = '800 22px ' + font;
    ctx.fillText('各维度选一样统计', 66, y);
    y += 34;

    r.dimensions.forEach(d => {
      ctx.fillStyle = '#1f1b2d';
      ctx.font = '700 18px ' + font;
      ctx.fillText(d.icon + ' ' + d.name + '（' + d.sameCount + '/' + d.totalCount + ' 题）', 66, y);
      ctx.fillStyle = d.color;
      ctx.textAlign = 'right';
      ctx.fillText(d.score + '%', W - 66, y);
      ctx.textAlign = 'left';

      roundRect(ctx, 66, y + 10, W - 132, 12, 6);
      ctx.fillStyle = '#f0ebe3';
      ctx.fill();
      roundRect(ctx, 66, y + 10, Math.max(12, ((W - 132) * d.score) / 100), 12, 6);
      ctx.fillStyle = d.color;
      ctx.fill();
      y += 48;
    });

    y += 14;
    roundRect(ctx, 66, y, W - 132, 114, 16);
    ctx.fillStyle = 'rgba(122, 90, 248, 0.08)';
    ctx.fill();
    ctx.fillStyle = '#5b42c6';
    ctx.font = '800 18px ' + font;
    ctx.fillText('💡 默契小建议', 86, y + 34);
    ctx.fillStyle = '#1f1b2d';
    ctx.font = '500 17px ' + font;
    wrapText(ctx, r.tier.advice, 86, y + 66, W - 172, 26, 2);

    ctx.fillStyle = '#938ba5';
    ctx.font = '600 15px ' + font;
    ctx.textAlign = 'center';
    ctx.fillText('双人实时默契研究所 · 邀请好友在线二选一测默契', W / 2, H - 20);
    ctx.textAlign = 'left';

    canvas.toBlob(blob => {
      if (!blob) return showToast('导出失败');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '双人默契战报-' + hostName + 'x' + guestName + '-' + r.sameCount + 'of' + r.totalQuestions + '.png';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast('已保存高清战报长图 (PNG)！');
    }, 'image/png');
  }

  // ---- Event Bindings ----
  function bindEvents() {
    $('btn-home').addEventListener('click', () => {
      if (ui.view !== 'home') leaveRoom(true);
    });

    $('btn-create-room').addEventListener('click', async () => {
      const name = $('create-name').value.trim();
      if (!name) {
        $('create-error').textContent = '请先输入你的昵称';
        $('create-name').focus();
        return;
      }
      $('create-error').textContent = '';
      const btn = $('btn-create-room');
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/rooms', {
          name,
          avatar: ui.createAvatar,
          pace: ui.pace,
          countMode: ui.countMode,
          dims: Array.from(ui.selectedDims),
        });
        ui.sessionGen += 1;
        ui.lastRevision = 0;
        ui.roomId = res.roomId;
        ui.token = res.token;
        saveSession();
        history.replaceState(null, '', '/?room=' + encodeURIComponent(res.roomId));
        applyRoomState(res.state, ui.sessionGen);
        connectStream();
      } catch (err) {
        $('create-error').textContent = err.message || '创建房间失败';
      } finally {
        btn.disabled = false;
      }
    });

    $('join-room-id').addEventListener('input', e => {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    });

    $('btn-join-room').addEventListener('click', async () => {
      const roomId = $('join-room-id').value.trim().toUpperCase();
      const name = $('join-name').value.trim();
      if (roomId.length !== 6) {
        $('join-error').textContent = '请输入 6 位房间号';
        $('join-room-id').focus();
        return;
      }
      if (!name) {
        $('join-error').textContent = '请输入你的昵称';
        $('join-name').focus();
        return;
      }
      $('join-error').textContent = '';
      const btn = $('btn-join-room');
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/rooms/' + encodeURIComponent(roomId) + '/join', {
          name,
          avatar: ui.joinAvatar,
        });
        ui.sessionGen += 1;
        ui.lastRevision = 0;
        ui.roomId = res.roomId;
        ui.token = res.token;
        saveSession();
        history.replaceState(null, '', '/?room=' + encodeURIComponent(res.roomId));
        applyRoomState(res.state, ui.sessionGen);
        connectStream();
      } catch (err) {
        $('join-error').textContent = err.message || '加入房间失败';
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-copy-invite').addEventListener('click', () => {
      const url = window.location.origin + '/?room=' + encodeURIComponent(ui.roomId);
      copyText(url, '已复制好友邀请链接，发给 TA 点开即可一起测！');
    });

    $('btn-copy-room-code').addEventListener('click', () => {
      copyText(ui.roomId, '已复制 6 位房间号：' + ui.roomId);
    });

    $('btn-add-bot').addEventListener('click', async () => {
      const btn = $('btn-add-bot');
      const gen = ui.sessionGen;
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/rooms/' + encodeURIComponent(ui.roomId) + '/add-bot', {});
        if (gen !== ui.sessionGen) return;
        applyRoomState(res.state, gen);
        showToast('陪测搭子「阿梨」已进房，开始二选一吧！');
      } catch (err) {
        if (gen === ui.sessionGen) showToast(err.message || '拉取陪测搭子失败');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-leave-waiting').addEventListener('click', () => leaveRoom(true));

    $('choice-0').addEventListener('click', () => handleChoose(0));
    $('choice-1').addEventListener('click', () => handleChoose(1));

    $('quiz-reveal-slot').addEventListener('click', e => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-action="sync-next"]') : null;
      if (btn) handleSyncNext();
    });

    $('btn-free-prev').addEventListener('click', () => {
      clearTimeout(ui.freeAdvanceTimer);
      if (ui.freeCursor > 0) {
        ui.freeCursor -= 1;
        renderQuizRoom(ui.roomState);
      }
    });

    $('btn-free-next').addEventListener('click', () => {
      clearTimeout(ui.freeAdvanceTimer);
      if (ui.roomState && ui.freeCursor < ui.roomState.totalQuestions) {
        ui.freeCursor += 1;
        renderQuizRoom(ui.roomState);
      }
    });

    // Keyboard shortcuts during quiz
    window.addEventListener('keydown', e => {
      if (ui.view !== 'quiz' || !ui.roomState) return;
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
      const k = e.key.toLowerCase();
      if (k === 'a' || k === '1' || e.key === 'ArrowLeft') {
        handleChoose(0);
      } else if (k === 'd' || k === 'b' || k === '2' || e.key === 'ArrowRight') {
        handleChoose(1);
      } else if ((e.key === 'Enter' || e.key === ' ') && ui.roomState.pace === 'sync' && ui.roomState.currentRevealed) {
        e.preventDefault();
        handleSyncNext();
      }
    });

    $('btn-export-poster').addEventListener('click', exportPoster);
    $('btn-copy-report').addEventListener('click', () => {
      if (ui.roomState && ui.roomState.report) {
        copyText(ui.roomState.report.shareText, '已复制文字战报！');
      }
    });
    $('btn-rematch').addEventListener('click', async () => {
      const gen = ui.sessionGen;
      try {
        const res = await api('POST', '/api/rooms/' + encodeURIComponent(ui.roomId) + '/rematch', {});
        if (gen !== ui.sessionGen) return;
        applyRoomState(res.state, gen);
        showToast('新一局已开启！');
      } catch (err) {
        if (gen === ui.sessionGen) showToast(err.message || '开启新一局失败');
      }
    });
    $('btn-back-lobby').addEventListener('click', () => leaveRoom(true));
  }

  // ---- Boot & Reconnect ----
  async function boot() {
    initLobby();
    bindEvents();

    const params = new URLSearchParams(window.location.search);
    const urlRoom = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

    // Try reconnecting saved session if matching URL room (or no URL room)
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      if (saved && saved.roomId && saved.token && (!urlRoom || urlRoom === saved.roomId)) {
        ui.roomId = saved.roomId;
        ui.token = saved.token;
        const res = await api('GET', '/api/rooms/' + encodeURIComponent(ui.roomId) + '/state');
        applyRoomState(res.state);
        connectStream();
        return;
      }
    } catch {
      clearSession();
      ui.roomId = '';
      ui.token = '';
    }

    if (urlRoom.length === 6) {
      $('join-room-id').value = urlRoom;
      $('join-name').focus();
      showToast('已自动填入好友房间号 ' + urlRoom + '，输入昵称即可加入！');
    }
    showView('home');
  }

  boot();
})();
