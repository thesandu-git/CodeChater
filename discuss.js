(function () {
  var session = JSON.parse(localStorage.getItem('bridge-session') || 'null');
  var auth = session && session.access_token ? session.access_token : '';
  var channels = [];
  var currentChannel = null;
  var currentPost = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>]/g, function (c) { return c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'; }); }

  function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (auth) headers.Authorization = 'Bearer ' + auth;
    return fetch(path, Object.assign({}, opts, { headers: headers })).then(function (r) {
      return r.json().then(function (body) {
        if (!r.ok) throw new Error(body && body.error ? body.error : ('HTTP ' + r.status));
        return body;
      });
    });
  }

  function err(e) {
    var box = $('discussError');
    box.textContent = e && e.message ? e.message : String(e);
    box.classList.remove('hidden');
  }
  function clearErr() { $('discussError').classList.add('hidden'); }

  function loadChannels() {
    return api('/api/studio/channels').then(function (d) {
      channels = d.channels || [];
      renderChannels();
      if (!currentChannel && channels.length) selectChannel(channels[0].id);
    });
  }

  function renderChannels() {
    var box = $('channelList');
    var html = channels.map(function (c) {
      var on = currentChannel && c.id === currentChannel.id;
      return `<button class='discuss-channel${on ? ' is-on' : ''}' data-id='${esc(c.id)}'><span class='hash'>#</span>${esc(c.name)}</button>`;
    }).join('');
    box.innerHTML = html || `<div class='empty'>没有频道</div>`;
    box.querySelectorAll('.discuss-channel').forEach(function (b) {
      b.addEventListener('click', function () { selectChannel(b.dataset.id); });
    });
  }

  function selectChannel(id) {
    currentChannel = channels.find(function (c) { return c.id === id; }) || null;
    currentPost = null;
    $('threadPane').classList.add('hidden');
    if (!currentChannel) return;
    $('channelTitle').textContent = '#' + currentChannel.name;
    renderChannels();
    loadPosts(id);
  }

  function loadPosts(channelId) {
    return api('/api/studio/posts?channel=' + channelId).then(function (d) {
      var list = d.posts || [];
      var html = list.map(function (p) {
        return `<article class='discuss-post' data-id='${esc(p.id)}'><header><b>${esc(p.author)}</b><time>${esc(p.created_at)}</time></header><p>${esc(p.body)}</p></article>`;
      }).join('');
      $('postList').innerHTML = html || `<div class='empty'>还没有帖子，发第一帖吧。</div>`;
      $('postList').querySelectorAll('.discuss-post').forEach(function (el) {
        el.addEventListener('click', function () { openThread(el.dataset.id); });
      });
    });
  }

  function openThread(postId) {
    currentPost = postId;
    $('threadPane').classList.remove('hidden');
    $('threadTitle').textContent = '帖子 ' + postId.slice(0, 8);
    loadReplies(postId);
  }

  function loadReplies(postId) {
    return api('/api/studio/replies?post=' + postId).then(function (d) {
      var list = d.replies || [];
      var html = list.map(function (r) {
        return `<div class='discuss-reply'><b>${esc(r.author)}</b><p>${esc(r.body)}</p></div>`;
      }).join('');
      $('replyList').innerHTML = html || `<div class='empty'>还没有回复。</div>`;
    });
  }

  function sendPost() {
    var input = $('postInput');
    var body = input.value.trim();
    if (!body) return;
    if (!currentChannel) { err(new Error('先选一个频道')); return; }
    clearErr();
    api('/api/studio/posts', { method: 'POST', body: JSON.stringify({ channel_id: currentChannel.id, body: body }) })
      .then(function () { input.value = ''; loadPosts(currentChannel.id); })
      .catch(err);
  }

  function sendReply() {
    var input = $('replyInput');
    var body = input.value.trim();
    if (!body || !currentPost) return;
    clearErr();
    api('/api/studio/replies', { method: 'POST', body: JSON.stringify({ post_id: currentPost, body: body }) })
      .then(function () { input.value = ''; loadReplies(currentPost); })
      .catch(err);
  }

  function newChannel() {
    var name = prompt('频道名');
    if (!name || !name.trim()) return;
    clearErr();
    api('/api/studio/channels', { method: 'POST', body: JSON.stringify({ name: name.trim() }) })
      .then(function (c) { channels.push(c); renderChannels(); selectChannel(c.id); })
      .catch(err);
  }

  function init() {
    $('meBox').textContent = auth ? '已登录' : '未登录 · 请先在 / 登录';
    $('postSend').addEventListener('click', sendPost);
    $('replySend').addEventListener('click', sendReply);
    $('newChannel').addEventListener('click', newChannel);
    $('closeThread').addEventListener('click', function () { $('threadPane').classList.add('hidden'); currentPost = null; });
    $('refresh').addEventListener('click', function () { loadChannels().catch(err); });
    if (!auth) { err(new Error('未登录：请先到 https://codechat-five.vercel.app 登录，再回这里。')); return; }
    loadChannels().catch(err);
  }

  init();
})();
