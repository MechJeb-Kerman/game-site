// src/views/appeal.js —— 内容申诉页（免登录可访问）与后台申诉处理页
//
// 三类判罚都收在这里：账号封禁 / 账号禁言 / 评论被隐藏。
// 被封禁的账号登录态是断的（src/auth.js 的 login 直接拒绝），所以申诉页**不能**挂在 /account 底下。
// 模板层不 import 任何 node: 模块，Express 与 Worker 两线共用这一份。
import { esc, fmtNum, layout } from './core.js';
import { authCard } from './account.js';
import { antispamFields } from './forum.js';
import { APPEAL_BODY_MAX, APPEAL_BODY_MIN, APPEAL_KINDS, APPEAL_KIND_LABEL, appealKindLabel, appealStatusLabel } from '../appeals.js';

const KIND_HINT = {
  ban: '被禁止登录时用这个。请写清用户名、封禁时提示的理由，以及你认为误判的原因。',
  mute: '还能登录但不能发帖、评论时用这个。请写清用户名与被禁言的截止时间。',
  comment: '评论被隐藏（别人看不到、你自己也看不到）时用这个。请填评论编号，并说明内容为什么没问题。'
};

const STATUS_PILL = { 0: 's2', 1: 's1', 2: 's0' };

function statusPill(status) {
  const s = Number(status) || 0;
  return '<span class="pill ' + (STATUS_PILL[s] || 's0') + '">' + esc(appealStatusLabel(s)) + '</span>';
}

function kindPill(kind) {
  return '<span class="pill">' + esc(appealKindLabel(kind)) + '</span>';
}

/**
 * 处理结果查询：填「申诉编号 + 用户名」就能看到结论。
 * 只要两样都对得上才回显，所以猜别人的编号也拿不到内容。被封禁的账号登不了录，这是他们唯一的查询入口。
 */
function checkBox(found, checked) {
  const v = String(checked || '');
  const box = found
    ? '<div class="ap-found">' +
        '<div class="ap-row"><b>#' + (Number(found.id) || 0) + ' ' + esc(appealKindLabel(found.kind)) + '</b>' + statusPill(found.status) +
        '<span class="dim">' + esc(String(found.created_at || '').slice(0, 16)) + '</span></div>' +
        (found.reply ? '<p class="ap-reply">📩 站长回复：' + esc(found.reply) + '</p>' : '<p class="dim">站长还没写处理意见</p>') +
      '</div>'
    : (v ? '<p class="auth-err">⚠️ 没查到这条申诉：编号和用户名要同时对得上</p>' : '');
  return '<section class="acct-sec"><h2>查询处理结果</h2>' +
    '<form class="auth-form" method="get" action="/appeal">' +
      '<label>申诉编号<input name="id" value="' + esc(v) + '" inputmode="numeric" maxlength="9" placeholder="提交成功后给你的那串数字"></label>' +
      '<label>用户名<input name="username" value="' + esc(found ? found.username : '') + '" maxlength="16"></label>' +
      '<button class="btn" type="submit">查一下</button>' +
    '</form>' + box +
    '<p class="dim">账号还能登录时，处理结果也会发一条站内通知。</p></section>';
}
/** 我提交过的申诉（只在页面里做展示，不做任何写操作） */
function mineBox(mine) {
  if (!mine.length) return '';
  const rows = mine.map((a) =>
    '<li><div class="ap-row">' +
      '<b>#' + Number(a.id || 0) + ' ' + esc(appealKindLabel(a.kind)) + '</b>' + statusPill(a.status) +
      '<span class="dim">' + esc(String(a.created_at || '').slice(0, 16)) + '</span>' +
    '</div>' +
    '<p class="dim">' + esc(String(a.body || '').slice(0, 80)) + (String(a.body || '').length > 80 ? '…' : '') + '</p>' +
    (a.reply ? '<p class="ap-reply">📩 站长回复：' + esc(a.reply) + '</p>' : '') +
    '</li>'
  ).join('');
  return '<section class="acct-sec"><h2>我提交过的申诉</h2><ul class="ap-list">' + rows + '</ul>' +
    '<p class="dim">同一类申诉在待处理期间不能重复提交；已经处理过的可以再提一次。</p></section>';
}

/**
 * 申诉页。form = { token, honeypot } 由调用方取（Express: data-forum.issueNonce(uid,'appeal')）。
 * values / error / done 与投稿页同口径：提交失败时把用户填过的内容回填。
 */
export function appealPage({ origin, user = null, form = {}, values = {}, error = '', done = '', mine = [], found = null, checked = '' }) {
  const v = (k, d = '') => esc(values[k] === undefined || values[k] === null ? d : values[k]);
  const kind = APPEAL_KINDS.includes(values.kind) ? values.kind : 'ban';
  const kindOpts = APPEAL_KINDS.map((k) =>
    '<option value="' + esc(k) + '"' + (k === kind ? ' selected' : '') + '>' + esc(APPEAL_KIND_LABEL[k]) + '</option>'
  ).join('');
  const guide = APPEAL_KINDS.map((k) =>
    '<li><b>' + esc(APPEAL_KIND_LABEL[k]) + '</b><span>' + esc(KIND_HINT[k]) + '</span></li>'
  ).join('');

  const body = `
    ${done ? '<p class="auth-ok">✅ 申诉已提交（编号 <b>#' + esc(done) + '</b>）。站长处理后会在这里看到结果，绑定了邮箱的账号也会收到一封通知邮件。</p>' : ''}
    ${error ? '<p class="auth-err">⚠️ ' + esc(error) + '</p>' : ''}
    <form class="auth-form wide" method="post" action="/appeal">
      <label>哪一类判罚<select name="kind">${kindOpts}</select><small>选错了也没关系，站长看到内容会自己判断</small></label>
      <label>用户名 <em>*</em><input name="username" value="${v('username', user ? user.username : '')}" required maxlength="16" placeholder="被封禁或被禁言的账号"></label>
      <label>评论编号<input name="target_id" value="${v('target_id')}" maxlength="9" inputmode="numeric" placeholder="选「评论被隐藏」时填写，形如 123"><small>评论页地址里 /comment/ 后面的那串数字</small></label>
      <label class="top">申诉说明 <em>*</em><textarea name="body" rows="6" required maxlength="${APPEAL_BODY_MAX}" placeholder="发生了什么、你认为哪里判错了、有需要补充的上下文">${v('body')}</textarea><small>${APPEAL_BODY_MIN}~${APPEAL_BODY_MAX} 字</small></label>
      <label>联系方式<input name="contact" value="${v('contact')}" maxlength="120" placeholder="邮箱或 QQ，方便站长联系你（可留空）"></label>
      ${antispamFields(form)}
      <button class="btn btn-primary" type="submit">提交申诉</button>
    </form>
    <section class="acct-sec">
      <h2>三类判罚分别是什么</h2>
      <ul class="ap-guide">${guide}</ul>
      <p class="dim">申诉是给人看的，不是自动审核：站长会重新看一遍原始记录。恶意刷申诉会被限制提交。</p>
    </section>
    ${mineBox(mine)}
    ${checkBox(found, checked)}`;

  return authCard({
    origin, user,
    title: '申诉',
    heading: '内容申诉',
    sub: '账号被封禁或禁言、评论被隐藏，都可以在这里申诉——不需要登录',
    body, path: '/appeal'
  });
}

export const APPEAL_ADMIN_NOTICE = {
  ok: '<p class="auth-ok">✅ 申诉已处理，账号仍在的话会收到站内通知</p>',
  bad: '<p class="auth-err">⚠️ 没处理成功：要么结论不是「通过 / 驳回」，要么这条申诉不存在</p>',
  missing: '<p class="auth-err">⚠️ 请先选一条申诉</p>',
  reply: '<p class="auth-err">⚠️ 驳回时要写一句理由，用户才知道下一步怎么办</p>'
};

const PENDING_HEAD = ["<th>#</th>","<th>类型</th>","<th>用户名</th>","<th>申诉说明</th>","<th>联系方式</th>","<th>提交时间</th>"] + '<th>处理</th>';
const HANDLED_HEAD = ["<th>#</th>","<th>类型</th>","<th>用户名</th>","<th>结论</th>","<th>回复</th>","<th>处理人</th>","<th>时间</th>"];

/** 待处理行：正文只给前 200 字，够判断是不是恶意刷；要全文就去库里的 body */
function pendingRow(a) {
  const id = Number(a.id) || 0;
  const body = String(a.body || '');
  const brief = body.length > 200 ? body.slice(0, 200) + '…' : body;
  const target = Number(a.target_id) ? '<span class="dim">评论 #' + Number(a.target_id) + '</span>' : '';
  return '<tr>' +
    '<td>' + id + '</td>' +
    '<td>' + kindPill(a.kind) + '</td>' +
    '<td><b>' + esc(a.username) + '</b>' + target + '</td>' +
    '<td class="ap-body">' + esc(brief) + '</td>' +
    '<td>' + (a.contact ? esc(a.contact) : '<span class="dim">—</span>') + '</td>' +
    '<td>' + esc(String(a.created_at || '').slice(0, 16)) + '</td>' +
    '<td class="act">' +
      '<form class="inline" method="post" action="/admin/appeals/' + id + '">' +
        '<input type="hidden" name="status" value="1">' +
        '<input name="reply" placeholder="回复（可留空）" maxlength="200" class="mini">' +
        '<button class="btn btn-sm ok" type="submit">通过</button>' +
      '</form>' +
      '<form class="inline" method="post" action="/admin/appeals/' + id + '">' +
        '<input type="hidden" name="status" value="2">' +
        '<input name="reply" placeholder="驳回理由（必填）" maxlength="200" class="mini" required>' +
        '<button class="btn btn-sm danger" type="submit">驳回</button>' +
      '</form>' +
    '</td>' +
  '</tr>';
}

function handledRow(a) {
  return '<tr>' +
    '<td>' + (Number(a.id) || 0) + '</td>' +
    '<td>' + kindPill(a.kind) + '</td>' +
    '<td>' + esc(a.username) + '</td>' +
    '<td>' + statusPill(a.status) + '</td>' +
    '<td>' + (a.reply ? esc(a.reply) : '<span class="dim">—</span>') + '</td>' +
    '<td>' + (a.handled_by ? esc(a.handled_by) : '<span class="dim">—</span>') + '</td>' +
    '<td>' + esc(String(a.handled_at || a.created_at || '').slice(0, 16)) + '</td>' +
  '</tr>';
}

const wrap = (head, rows, empty) => rows.length
  ? '<div class="table-wrap"><table class="tbl"><thead><tr>' + head + '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>'
  : '<p class="empty">' + empty + '</p>';

/** 后台申诉处理页：待处理在上、已处理在下，两线同形 */
export function appealAdminPage({ origin, user = null, pending = [], handled = [], notice = '', stats = null }) {
  const n = (v) => fmtNum(Number(v) || 0);
  const box = APPEAL_ADMIN_NOTICE[notice] || '';
  const s = stats || {};
  const content = `
    <div class="wrap page">
      <nav class="crumb"><a href="/">首页</a><span>›</span><a href="/admin">管理后台</a><span>›</span><b>内容申诉</b></nav>
      <div class="page-head"><h1>📮 内容申诉</h1><p class="page-sub">封禁、禁言、评论隐藏三类判罚的申诉都在这里。公共用户不需要登录也能提交，所以每条都要人工看。</p></div>
      ${box}
      <div class="panel"><div class="sec-head"><h2>待处理 <b>${n(pending.length)}</b></h2><span class="dim">通过 = 撤销判罚（要自己去用户/评论页动手）；驳回 = 维持原判，理由会发给用户</span></div>
        ${wrap(PENDING_HEAD, pending.map(pendingRow), '没有待处理的申诉 🎉')}
      </div>
      <div class="panel"><div class="sec-head"><h2>统计</h2><span class="dim">全部申诉的历史结案情况</span></div>
        <ul class="meta-list">
          <li><span>待处理</span><b>${n(s.pending)}</b></li>
          <li><span>已通过</span><b>${n(s.approved)}</b></li>
          <li><span>已驳回</span><b>${n(s.rejected)}</b></li>
          <li><span>全部</span><b>${n(s.total)}</b></li>
        </ul>
      </div>
      <div class="panel"><div class="sec-head"><h2>最近处理 <b>${n(handled.length)}</b></h2><span class="dim">处理人和回复都留痕</span></div>
        ${wrap(HANDLED_HEAD, handled.map(handledRow), '还没处理过任何申诉')}
      </div>
    </div>`;
  return layout({ origin, user, path: '/admin/appeals', noindex: true, title: '内容申诉', description: '站长后台：处理封禁、禁言与评论隐藏的申诉', content });
}
