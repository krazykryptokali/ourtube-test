// OURTUBE Option B: Cloudflare Pages (this static page) + Supabase
// (auth, database row rules, video storage). Browser talks to Supabase
// directly with the anon key; schema.sql row rules enforce ownership.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cfg = window.OURTUBE_CONFIG || {};
const MAX_BYTES = (cfg.maxUploadMB || 50) * 1024 * 1024;
const TYPES = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v' };

let sb = null, me = null, myProfile = null;

if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
  $('setupCard').hidden = false;
  $('list').innerHTML = '<p class="muted">Waiting on setup.</p>';
} else {
  sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
  init();
}

async function init() {
  const { data } = await sb.auth.getSession();
  await setUser(data.session?.user || null);
  sb.auth.onAuthStateChange(async (_e, session) => { await setUser(session?.user || null); });
}

async function setUser(user) {
  me = user; myProfile = null;
  if (me) {
    const { data } = await sb.from('profiles').select('*').eq('id', me.id).maybeSingle();
    myProfile = data;
  }
  $('loggedOut').hidden = !!me;
  $('loggedIn').hidden = !me;
  if (me) {
    $('who').textContent = 'Logged in as ' + (myProfile?.display_name || me.email);
    refreshBlocks();
  }
  refresh();
}

$('signup').onclick = async () => {
  if (!sb) return;
  const name = $('name').value.trim().slice(0, 60);
  if (!name) return $('authMsg').textContent = 'Put your name first.';
  if (!$('adult').checked) return $('authMsg').textContent = 'Check the 18+ box first.';
  if ($('password').value.length < 8) return $('authMsg').textContent = 'Password must be 8+ characters.';
  const { data, error } = await sb.auth.signUp({ email: $('email').value.trim(), password: $('password').value });
  if (error) return $('authMsg').textContent = error.message;
  if (!data.user) return $('authMsg').textContent = 'Check your email to confirm, then log in.';
  // Profile row (adult_confirmed enforced by the database check too).
  const { error: pErr } = await sb.from('profiles')
    .upsert({ id: data.user.id, display_name: name, adult_confirmed: true });
  $('authMsg').textContent = pErr
    ? 'Account made. Confirm your email, log in, and your name will save.'
    : 'Account made.';
  if (data.session) await setUser(data.user);
};

$('login').onclick = async () => {
  if (!sb) return;
  const { data, error } = await sb.auth.signInWithPassword({
    email: $('email').value.trim(), password: $('password').value });
  if (error) return $('authMsg').textContent = error.message;
  // First login after email confirmation: create the profile if missing.
  const name = $('name').value.trim().slice(0, 60);
  const { data: existing } = await sb.from('profiles').select('id').eq('id', data.user.id).maybeSingle();
  if (!existing) {
    if (!name || !$('adult').checked) {
      $('authMsg').textContent = 'Logged in. Add your name + check 18+, tap Log in again to finish your profile.';
    } else {
      await sb.from('profiles').insert({ id: data.user.id, display_name: name, adult_confirmed: true });
    }
  }
  $('authMsg').textContent = 'Logged in.';
  await setUser(data.user);
};

$('logout').onclick = async () => { if (sb) await sb.auth.signOut(); };
$('deleteAccount').onclick = async () => {
  if (!sb || !me) return;
  if (!confirm('Delete your videos and profile? This cannot be undone.')) return;
  const { data: mine } = await sb.from('videos').select('storage_path').eq('owner_id', me.id);
  if (mine?.length) await sb.storage.from('videos').remove(mine.map(v => v.storage_path));
  await sb.from('profiles').delete().eq('id', me.id); // cascades videos/reports/blocks/comments/reactions
  await sb.auth.signOut();
  // Note: removing the login itself needs a server-side step (service role /
  // Edge Function) — not in this tiny test. Profile + videos are gone.
  alert('Your videos and profile are deleted.');
};

async function refreshBlocks() {
  if (!sb || !me) return;
  const { data } = await sb.from('blocks')
    .select('blocked_user_id, profiles!blocks_blocked_user_id_fkey(display_name)')
    .eq('user_id', me.id);
  $('blocks').innerHTML = data?.length
    ? '<p class="muted">Blocked creators:</p>' + data.map(b =>
        `<p>${esc(b.profiles?.display_name || 'Creator')} <button class="ghost" data-unblock="${b.blocked_user_id}">Unblock</button></p>`).join('')
    : '';
  $('blocks').querySelectorAll('[data-unblock]').forEach(btn =>
    btn.onclick = async () => {
      await sb.from('blocks').delete().eq('user_id', me.id).eq('blocked_user_id', btn.dataset.unblock);
      refreshBlocks(); refresh();
    });
}

async function refresh() {
  if (!sb) return;
  let blocked = new Set();
  if (me) {
    const { data } = await sb.from('blocks').select('blocked_user_id').eq('user_id', me.id);
    blocked = new Set((data || []).map(b => b.blocked_user_id));
  }
  const { data: vids, error } = await sb.from('videos')
    .select('*, profiles!videos_owner_id_fkey(display_name)')
    .order('created_at', { ascending: false }).limit(100);
  if (error) { $('list').innerHTML = '<p class="muted">Could not load videos.</p>'; return; }
  const list = (vids || []).filter(v => !blocked.has(v.owner_id));

  // Like/dislike counts + comment counts for the videos on screen.
  // If comments-reactions.sql has not run yet these come back as errors;
  // counts show 0 and tapping explains, instead of breaking the feed.
  let reactions = [], commentCounts = {}, socialReady = true;
  if (list.length) {
    const ids = list.map(v => v.id);
    const r = await sb.from('reactions').select('video_id,user_id,kind').in('video_id', ids);
    const c = await sb.from('comments').select('video_id').in('video_id', ids);
    if (r.error || c.error) socialReady = false;
    reactions = r.data || [];
    (c.data || []).forEach(x => { commentCounts[x.video_id] = (commentCounts[x.video_id] || 0) + 1; });
  }
  const countsFor = id => ({
    like: reactions.filter(x => x.video_id === id && x.kind === 'like').length,
    dislike: reactions.filter(x => x.video_id === id && x.kind === 'dislike').length,
    mine: me ? (reactions.find(x => x.video_id === id && x.user_id === me.id)?.kind || null) : null
  });

  $('list').innerHTML = list.length ? list.map(x => {
    const url = sb.storage.from('videos').getPublicUrl(x.storage_path).data.publicUrl;
    const mine = me && x.owner_id === me.id;
    const n = countsFor(x.id);
    return `<article class="card"><h3>${esc(x.title)}</h3>
    <p class="muted">by ${esc(x.profiles?.display_name || 'OURTUBE test')}</p>
    <video controls preload="metadata" src="${esc(url)}" data-view="${x.id}"></video>
    <p class="muted">${(x.bytes / 1048576).toFixed(2)} MB \u00b7 ${x.views} views \u00b7 ${new Date(x.created_at).toLocaleString()}</p>
    <p>
    <button class="ghost${n.mine === 'like' ? ' on' : ''}" data-like="${x.id}" aria-pressed="${n.mine === 'like'}">\u{1F449} Point at it \u00b7 <span data-like-count="${x.id}">${n.like}</span></button>
    <button class="ghost${n.mine === 'dislike' ? ' on' : ''}" data-dislike="${x.id}" aria-pressed="${n.mine === 'dislike'}">\u{1F44E} Dislike \u00b7 <span data-dislike-count="${x.id}">${n.dislike}</span></button>
    <button class="ghost" data-comments="${x.id}" aria-expanded="false">\u{1F4AC} Comments \u00b7 <span data-comment-count="${x.id}">${commentCounts[x.id] || 0}</span></button>
    </p>
    <div data-comment-box="${x.id}" hidden></div>
    ${mine ? `<button data-del="${x.id}" data-path="${esc(x.storage_path)}">Delete my video</button>` : ''}
    ${me && !mine ? `<button class="ghost" data-report="${x.id}">Report</button><button class="ghost" data-block="${x.owner_id}">Block creator</button>` : ''}
    </article>`;
  }).join('') : '<p class="muted">No videos yet.</p>';

  const paintReactions = id => {
    const n = countsFor(id);
    const likeBtn = $('list').querySelector(`[data-like="${id}"]`);
    const dislikeBtn = $('list').querySelector(`[data-dislike="${id}"]`);
    if (likeBtn) {
      likeBtn.classList.toggle('on', n.mine === 'like');
      likeBtn.setAttribute('aria-pressed', n.mine === 'like');
      likeBtn.querySelector(`[data-like-count="${id}"]`).textContent = n.like;
    }
    if (dislikeBtn) {
      dislikeBtn.classList.toggle('on', n.mine === 'dislike');
      dislikeBtn.setAttribute('aria-pressed', n.mine === 'dislike');
      dislikeBtn.querySelector(`[data-dislike-count="${id}"]`).textContent = n.dislike;
    }
  };

  // Tap like/dislike: same button again undoes it, other button switches.
  // One reaction per person per video — the database primary key enforces it.
  const react = async (id, kind) => {
    if (!me) return alert('Log in first to like or dislike.');
    if (!myProfile) return alert('Finish your profile first (name + 18+).');
    if (!socialReady) return alert('Likes are not set up yet. Database update still needed.');
    const existing = reactions.find(x => x.video_id === id && x.user_id === me.id);
    if (existing && existing.kind === kind) {
      const { error } = await sb.from('reactions').delete().eq('video_id', id).eq('user_id', me.id);
      if (error) return alert('Could not undo that. Try again.');
      reactions = reactions.filter(x => x !== existing);
    } else {
      const { error } = await sb.from('reactions')
        .upsert({ video_id: id, user_id: me.id, kind }, { onConflict: 'video_id,user_id' });
      if (error) return alert('Could not save that. Try again.');
      if (existing) existing.kind = kind;
      else reactions.push({ video_id: id, user_id: me.id, kind });
    }
    paintReactions(id);
  };
  $('list').querySelectorAll('[data-like]').forEach(btn =>
    btn.onclick = () => react(btn.dataset.like, 'like'));
  $('list').querySelectorAll('[data-dislike]').forEach(btn =>
    btn.onclick = () => react(btn.dataset.dislike, 'dislike'));

  const loadComments = async (video) => {
    const box = $('list').querySelector(`[data-comment-box="${video.id}"]`);
    if (!box) return;
    box.innerHTML = '<p class="muted">Loading comments\u2026</p>';
    const { data, error } = await sb.from('comments')
      .select('*, profiles!comments_author_id_fkey(display_name)')
      .eq('video_id', video.id).order('created_at', { ascending: true }).limit(200);
    if (error) {
      box.innerHTML = '<p class="muted">Comments are not set up yet. Database update still needed.</p>';
      return;
    }
    const shown = (data || []).filter(c => !blocked.has(c.author_id));
    const countEl = $('list').querySelector(`[data-comment-count="${video.id}"]`);
    if (countEl) countEl.textContent = shown.length;
    box.innerHTML =
      (shown.length ? shown.map(c => `<div class="comment">
        <p><strong>${esc(c.profiles?.display_name || 'OURTUBE test')}</strong>
        <span class="muted">${new Date(c.created_at).toLocaleString()}</span></p>
        <p>${esc(c.body)}</p>
        ${me && (c.author_id === me.id || video.owner_id === me.id)
          ? `<button class="ghost" data-comment-del="${c.id}">Delete comment</button>` : ''}
        </div>`).join('')
        : '<p class="muted">No comments yet. Be the first.</p>') +
      (me && myProfile
        ? `<label>Your comment <textarea data-comment-text="${video.id}" maxlength="500" placeholder="Say it plain\u2026"></textarea></label>
           <button data-comment-post="${video.id}">Post comment</button>`
        : '<p class="muted">Log in to comment.</p>');
    box.querySelectorAll('[data-comment-del]').forEach(btn => btn.onclick = async () => {
      if (!confirm('Delete this comment?')) return;
      const { error } = await sb.from('comments').delete().eq('id', btn.dataset.commentDel);
      if (error) return alert('Could not delete that comment.');
      loadComments(video);
    });
    const postBtn = box.querySelector('[data-comment-post]');
    if (postBtn) postBtn.onclick = async () => {
      const text = box.querySelector(`[data-comment-text="${video.id}"]`).value.trim().slice(0, 500);
      if (!text) return alert('Write a comment first.');
      const { error } = await sb.from('comments')
        .insert({ video_id: video.id, author_id: me.id, body: text });
      if (error) return alert('Comment failed: ' + error.message);
      loadComments(video);
    };
  };
  $('list').querySelectorAll('[data-comments]').forEach(btn => btn.onclick = () => {
    const video = list.find(v => v.id === btn.dataset.comments);
    const box = $('list').querySelector(`[data-comment-box="${btn.dataset.comments}"]`);
    const opening = box.hidden;
    box.hidden = !opening;
    btn.setAttribute('aria-expanded', opening);
    if (opening && video) loadComments(video);
  });

  $('list').querySelectorAll('video[data-view]').forEach(el => {
    let counted = false;
    el.addEventListener('play', () => {
      if (counted) return; counted = true;
      sb.rpc('increment_views', { video_id: el.dataset.view }).then(() => {});
    });
  });
  $('list').querySelectorAll('[data-del]').forEach(btn => btn.onclick = async () => {
    await sb.storage.from('videos').remove([btn.dataset.path]);
    await sb.from('videos').delete().eq('id', btn.dataset.del);
    refresh();
  });
  $('list').querySelectorAll('[data-report]').forEach(btn => btn.onclick = async () => {
    const reason = prompt('Why are you reporting this video?');
    if (!reason) return;
    const { error } = await sb.from('reports')
      .insert({ video_id: btn.dataset.report, reporter_id: me.id, reason: reason.slice(0, 500) });
    alert(error ? 'Report failed.' : 'Report sent. Thank you.');
  });
  $('list').querySelectorAll('[data-block]').forEach(btn => btn.onclick = async () => {
    if (!confirm('Block this creator? Their videos will be hidden from you.')) return;
    await sb.from('blocks').upsert({ user_id: me.id, blocked_user_id: btn.dataset.block });
    refreshBlocks(); refresh();
  });
}

$('up').onclick = async () => {
  if (!sb) return;
  const f = $('file').files[0];
  if (!me) return $('msg').textContent = 'Log in first.';
  if (!myProfile) return $('msg').textContent = 'Finish your profile first (name + 18+).';
  if (!f) return $('msg').textContent = 'Pick a video first.';
  if (!$('ok').checked) return $('msg').textContent = 'Check the own-rights box first.';
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  if (!TYPES[ext]) return $('msg').textContent = 'Only MP4, WebM, MOV, M4V in this tiny test.';
  if (f.size === 0 || f.size > MAX_BYTES) return $('msg').textContent = 'Too big or empty. Tiny test cap is 50 MB.';
  $('msg').textContent = 'Uploading…';
  const path = `${me.id}/${crypto.randomUUID()}.${ext}`;
  const { error: upErr } = await sb.storage.from('videos')
    .upload(path, f, { contentType: TYPES[ext], upsert: false });
  if (upErr) return $('msg').textContent = 'Upload failed: ' + upErr.message;
  const { error } = await sb.from('videos').insert({
    owner_id: me.id,
    title: ($('title').value.trim() || f.name).slice(0, 120),
    storage_path: path, bytes: f.size, mime_type: TYPES[ext]
  });
  if (error) {
    await sb.storage.from('videos').remove([path]);
    return $('msg').textContent = 'Save failed: ' + error.message;
  }
  $('msg').textContent = 'Uploaded. It plays below.';
  refresh();
};
