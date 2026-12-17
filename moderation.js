// OURTUBE moderation screen (Luis only). Same Supabase project + anon key as
// the app; the row rules in supabase/moderation.sql are the lock — a normal
// account can read only its own reports here and change nothing.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[<>&"]/g, '');
const cfg = window.OURTUBE_CONFIG || {};
let sb = null, me = null;

if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
  $('setupCard').hidden = false;
  $('list').innerHTML = '<p class="muted">Waiting on setup.</p>';
} else {
  sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
  sb.auth.getSession().then(({ data }) => { me = data.session?.user || null; load(); });
  sb.auth.onAuthStateChange((_e, session) => { me = session?.user || null; load(); });
}

$('login').onclick = async () => {
  if (!sb) return;
  const { error } = await sb.auth.signInWithPassword({
    email: $('email').value.trim(), password: $('password').value });
  $('msg').textContent = error ? error.message : 'Logged in.';
};
$('logout').onclick = async () => { if (sb) await sb.auth.signOut(); };
$('reload').onclick = () => load();

async function markHandled(reportId, status, note) {
  const { error } = await sb.from('reports')
    .update({ status, moderator_note: note || null, handled_at: new Date().toISOString() })
    .eq('id', reportId);
  if (error) alert('Could not save: ' + error.message);
}

async function load() {
  if (!sb) return;
  if (!me) { $('list').innerHTML = '<p class="muted">Log in first.</p>'; return; }
  const { data: profile } = await sb.from('profiles')
    .select('display_name,is_moderator').eq('id', me.id).maybeSingle();
  if (!profile?.is_moderator) {
    $('list').innerHTML = '<p class="muted">This account is not a moderator, ' +
      'so there is nothing to show. If this is Luis, run the one-time step at ' +
      'the bottom of supabase/moderation.sql in the Supabase dashboard.</p>';
    return;
  }
  const { data: reports, error } = await sb.from('reports')
    .select('*, videos(id,title,storage_path,owner_id,hidden, profiles!videos_owner_id_fkey(display_name)), reporter:profiles!reports_reporter_id_fkey(display_name)')
    .eq('status', 'open').order('created_at', { ascending: true }).limit(100);
  if (error) { $('list').innerHTML = '<p class="muted">Could not load reports: ' + esc(error.message) + '</p>'; return; }
  if (!reports?.length) { $('list').innerHTML = '<p class="muted">No open reports. All clear.</p>'; return; }

  $('list').innerHTML = reports.map(r => {
    const v = r.videos;
    const url = v ? sb.storage.from('videos').getPublicUrl(v.storage_path).data.publicUrl : '';
    return `<article class="card">
    <p><strong>Report:</strong> ${esc(r.reason)}</p>
    <p class="muted">Reported by ${esc(r.reporter?.display_name || 'a user')} ·
      ${new Date(r.created_at).toLocaleString()}</p>
    ${v ? `<h3>${esc(v.title)}${v.hidden ? ' (hidden)' : ''}</h3>
    <p class="muted">by ${esc(v.profiles?.display_name || 'creator')}</p>
    <video controls preload="metadata" src="${esc(url)}"></video>` :
    '<p class="muted">Video already gone.</p>'}
    <p>
    ${v && !v.hidden ? `<button class="ghost" data-hide="${r.id}" data-video="${v.id}">Hide video</button>` : ''}
    ${v ? `<button data-remove="${r.id}" data-video="${v.id}" data-path="${esc(v.storage_path)}">Remove video + file</button>` : ''}
    <button class="ghost" data-dismiss="${r.id}">Dismiss report (video stays)</button>
    </p></article>`;
  }).join('');

  const note = () => prompt('Short note for the record (optional):') || '';
  $('list').querySelectorAll('[data-hide]').forEach(b => b.onclick = async () => {
    if (!confirm('Hide this video from everyone except its owner?')) return;
    const { error } = await sb.from('videos').update({ hidden: true }).eq('id', b.dataset.video);
    if (error) return alert('Hide failed: ' + error.message);
    await markHandled(b.dataset.hide, 'reviewed', note()); load();
  });
  $('list').querySelectorAll('[data-remove]').forEach(b => b.onclick = async () => {
    if (!confirm('Remove this video AND its file for good?')) return;
    // File first, then the row: if the row went first, a failed file delete
    // would leave a playable file with nothing pointing at it.
    const { error: fErr } = await sb.storage.from('videos').remove([b.dataset.path]);
    if (fErr) return alert('File delete failed, video kept: ' + fErr.message);
    const { error } = await sb.from('videos').delete().eq('id', b.dataset.video);
    if (error) return alert('Row delete failed: ' + error.message);
    await markHandled(b.dataset.remove, 'removed', note()); load();
  });
  $('list').querySelectorAll('[data-dismiss]').forEach(b => b.onclick = async () => {
    await markHandled(b.dataset.dismiss, 'dismissed', note()); load();
  });
}
