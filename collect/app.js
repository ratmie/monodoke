'use strict';
// 写真は端末の IndexedDB に置く。外へ出るのは、本人が「送る」を押した時の zip だけ。
const CONTACT = 'monodoke.app@gmail.com';
// 送り先は index.html の CSP（connect-src）から読む。'none' なら送る機能はない。
const UPLOAD_URL = (() => {
  const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
  const source = (/connect-src\s+([^;]+)/.exec(policy) || [])[1];
  return source && source.trim() !== "'none'" ? source.trim() : '';
})();
// 送り先の有無で写真の扱いが変わるので、同意版も分ける。文面を変えたら上げる。
const CONSENT_VERSION = UPLOAD_URL ? 5 : 4;
const MAX_UPLOAD = 20_000_000; // Worker の MAX_BYTES と合わせる
const LONG_SIDE = 1280; // 長辺の画素数
const MASK_COLOR = '#171b3a'; // 隠した所の塗りつぶし（不透明の単色）
// again は、片付ける前に何も動かさず撮り直した1枚（変化なしの組）。
const PHASES = { before: '片付け前', again: 'もう1枚', middle: '途中', after: '片付けた後' };
const PHASE_ORDER = ['before', 'again', 'middle', 'after'];
const SLUG = { before: 'before', again: 'again', middle: 'middle', after: 'after' };

const app = document.getElementById('app');
let db = null;
let state = { consent: 0, id: '', nextPlace: 1, places: [] };
let urls = [];
let cleanup = null; // 今の画面の後片付け（カメラ停止など）

// ---- 表示の失敗とログ（写真は出さない） ----
function warn(where, error) { console.warn(`[collect] ${where}: ${error && error.name}`); }
/** 画面の流れの中に出す（ボタンに重ねない。docs/LAYOUT.md）。 */
function notice(text) {
  let box = app.querySelector('.hint');
  if (!box) {
    box = document.createElement('p');
    box.className = 'hint';
    app.prepend(box);
  }
  box.textContent = text;
  box.classList.add('error');
  box.setAttribute('role', 'alert');
  window.scrollTo(0, 0);
}
function storageMessage(error) {
  return error && error.name === 'QuotaExceededError'
    ? '端末の空き容量が足りず、保存できませんでした。不要な写真を消してから、もう一度試してください。'
    : '端末に保存できませんでした。プライベートブラウズを切って、SafariかChromeで開き直してください。';
}

// ---- 招待コード ----
/** 招待リンクの #k=… を返す（なければ ''）。リンクは別のブラウザで開き直せるよう、URLに残す。 */
function invitedCode() {
  const code = new URLSearchParams(location.hash.slice(1)).get('k') || '';
  return /^[A-Za-z0-9_-]{8,64}$/.test(code) ? code : '';
}
async function saveInvite() {
  const code = invitedCode();
  if (!code || code === state.invite) return;
  const next = copyState();
  next.invite = code;
  try { await commit(next); } catch (error) { warn('invite', error); }
}
window.addEventListener('hashchange', () => { if (db) saveInvite(); });

// ---- 保存 ----
function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('monodoke-collect', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('meta');
      request.result.createObjectStore('photos');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
/** meta（一覧）と写真を1回のトランザクションで書く。 */
function commit(nextState, puts = [], deletes = []) {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(['meta', 'photos'], 'readwrite');
      tx.objectStore('meta').put(nextState, 'state');
      for (const [key, value] of puts) tx.objectStore('photos').put(value, key);
      for (const key of deletes) tx.objectStore('photos').delete(key);
      tx.oncomplete = () => { state = nextState; resolve(); };
      tx.onabort = tx.onerror = () => reject(tx.error || new Error('abort'));
    } catch (error) { reject(error); }
  });
}
function read(store, key) {
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
const copyState = () => JSON.parse(JSON.stringify(state));

async function photoURL(key) {
  const data = await read('photos', key);
  if (!data) return '';
  const url = URL.createObjectURL(new Blob([data], { type: 'image/jpeg' }));
  urls.push(url);
  return url;
}
const shotsOf = (place) => [...place.shots].sort((a, b) =>
  PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase) || a.seq - b.seq);
const complete = (place) => ['before', 'after'].every((p) => place.shots.some((s) => s.phase === p));
/** 途中や後の写真があれば、部屋はもう前と同じではない。 */
const tidied = (place) => place.shots.some((s) => s.phase === 'middle' || s.phase === 'after');

// ---- 画面の切り替え ----
function show(name, html) {
  if (cleanup) { cleanup(); cleanup = null; }
  // 次の画面で使わない画像だけ捨てる
  urls = urls.filter((url) => html.includes(url) || URL.revokeObjectURL(url));
  app.className = name;
  app.innerHTML = html;
  window.scrollTo(0, 0);
}
const $ = (selector) => app.querySelector(selector);
function on(selector, handler) {
  for (const el of app.querySelectorAll(selector)) el.addEventListener('click', () => handler(el));
}

// ---- 撮り方の例の絵（実際の部屋の写真は使わない） ----
function scene(kind) {
  const ink = '#171c3a';
  const table = `<rect width="120" height="150" fill="#efe6d4"/><path d="M14 62H106L118 128H2Z" fill="#c99a6b" stroke="${ink}" stroke-width="2"/>`;
  const book = (x, y, turn) => `<rect x="${x}" y="${y}" width="30" height="20" rx="2" fill="#4f7cff" stroke="${ink}" stroke-width="2" transform="rotate(${turn} ${x + 15} ${y + 10})"/>`;
  const bottle = `<path d="M30 58h8v8l4 6v30H26V72l4-6z" fill="#bfe8ff" stroke="${ink}" stroke-width="2"/>`;
  const tissue = `<path d="M62 100l10-8 12 4 3 11-11 7-13-4z" fill="#fff" stroke="${ink}" stroke-width="2"/>`;
  const pen = `<path d="M40 116l34 6" stroke="#ff4f7b" stroke-width="5" stroke-linecap="round"/>`;
  const mess = table + bottle + book(66, 68, 18) + tissue + pen;
  const parts = {
    before: mess,
    after: table + book(78, 66, 0),
    person: mess + `<circle cx="88" cy="40" r="17" fill="#f2c29b" stroke="${ink}" stroke-width="2"/><path d="M60 110c0-34 14-50 28-50s28 16 28 50z" fill="#3aa876" stroke="${ink}" stroke-width="2"/>`,
    private: table + `<rect x="14" y="74" width="54" height="36" fill="#fff" stroke="${ink}" stroke-width="2"/><path d="M22 86h26M22 94h36M22 101h30" stroke="${ink}" stroke-width="3"/><rect x="76" y="66" width="30" height="52" rx="5" fill="${ink}"/><path d="M82 78h18M82 86h14M82 94h18M82 102h10" stroke="#fff" stroke-width="3"/>`,
    dark: `<g opacity=".5">${mess}</g><g opacity=".35" transform="translate(7 4)">${mess}</g><rect width="120" height="150" fill="#000" opacity=".55"/>`,
    moved: `<rect width="120" height="150" fill="#efe6d4"/><g transform="rotate(28 60 90) translate(-34 -30) scale(1.45)">${table}${book(78, 66, 0)}</g>`,
  };
  return `<svg viewBox="0 0 120 150" aria-hidden="true">${parts[kind]}</svg>`;
}

// ---- 同意 ----
/** review は、同意した後に説明を読み返す時（チェックと開始の代わりに「もどる」）。 */
function consentScreen(review = false) {
  show('page', `
    <h1 class="ask">AI学習用<br>片付け前後写真の募集</h1>
    <p>片付けで遊ぶアプリ「<a href="../" target="_blank" rel="noopener">モノドケ</a>」の開発のため、片付け前後の写真の提供にご協力ください。</p>
    <p><b>同じ場所の「前」と「後」の写真で1セット</b>です。</p>
    <p><b>どの部屋でもOKです。</b>リビング、寝室、台所、洗面所、玄関など。</p>
    <h2>たとえば、こんな片付け</h2>
    <ul class="kinds">
      <li><b>ゴミを捨てる</b>ティッシュ、ペットボトル</li>
      <li><b>元の場所にしまう</b>本、文房具、リモコン</li>
      <li><b>そろえる・並べ直す</b>椅子、スリッパ</li>
      <li><b>洗い物をさげる</b>コップ、お皿</li>
    </ul>
    <h2>とくに欲しい写真</h2>
    <ul class="wanted">
      <li>紙ごみ（丸めた紙、ティッシュ、レシート）</li>
      <li>たたんでいない服や洗濯物</li>
      <li>ケーブル、文房具</li>
      <li>床に置いた物</li>
    </ul>
    <p>全部片付けなくても大丈夫です。少し片付けるだけでもOKです。</p>
    <p class="small">レシートや書類は、文字が読めない距離で撮ってください。</p>
    <h2>OKの例</h2>
    <div class="examples pair">
      <figure>${scene('before')}<figcaption>片付ける前</figcaption></figure>
      <figure>${scene('after')}<figcaption>同じ位置から、後</figcaption></figure>
    </div>
    <h2>NGの例</h2>
    <div class="examples four">
      <figure>${scene('person')}<figcaption>人が写る</figcaption></figure>
      <figure>${scene('private')}<figcaption>宛名や画面の中身</figcaption></figure>
      <figure>${scene('dark')}<figcaption>暗い・ぶれる</figcaption></figure>
      <figure>${scene('moved')}<figcaption>後で向きが変わる</figcaption></figure>
    </div>
    <h2>写真の扱い</h2>
    <ul class="terms">
      <li>部屋の物を認識するAIの<b>学習・評価・改善</b>に使います（作り直しや別の方式も含みます）。</li>
      <li>学習したAIは、将来の<b>有料版を含むアプリなどの製品（商用を含む）</b>に使います。</li>
      <li><b>人・宛名・画面の中身</b>は写さないでください。写った所は、送る前に塗りつぶせます。</li>
      ${UPLOAD_URL
        ? `<li>写真は、<b>「送る」を押すまで端末の外に出ません</b>。押すと、開発者の保存先（Cloudflare）に送られます。「送る」が使えない時は、まとめて共有・保存して依頼者に渡してください。</li>`
        : `<li>写真は、自分で確認して送るまで<b>端末の外に出ません</b>。</li>`}
      <li>送った後の削除の依頼は、<b>番号 ${state.id}</b> を添えて <a href="mailto:${CONTACT}">${CONTACT}</a> へ。番号は、送る前の確認画面と送った後にも表示されます。学習を終えたモデルからは、取り除けないことがあります。</li>
    </ul>
    ${review
      ? '<button class="primary" id="back">もどる</button>'
      : `<label class="check"><input type="checkbox" id="agree"><span>上の内容に同意します</span></label>
    <button class="primary" id="start" disabled>はじめる</button>`}`);
  if (review) { on('#back', () => homeScreen()); return; }
  $('#agree').onchange = (e) => { $('#start').disabled = !e.target.checked; };
  on('#start', async () => {
    const next = copyState();
    next.consent = CONSENT_VERSION;
    try { await commit(next); } catch (error) { warn('consent', error); notice(storageMessage(error)); return; }
    // 消されにくくする。断られても撮影はできる。
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch((e) => warn('persist', e));
    homeScreen();
  });
}

// ---- 送った記録 ----
// 端末内の記録だけ（日時・セット数・枚数・方法）。写真は持たない。保存（download）は送信でないので残さない。
const SENT_LABEL = { upload: '送った', share: '共有に渡した' };
const historyOf = (from) => (Array.isArray(from.history) ? from.history : []);
/** extra は同じ保存で書き換える値。記録できなくても送信や共有は済んでいるので、ログだけ残す。 */
async function record(method, sets, photos, extra = {}) {
  const next = Object.assign(copyState(), extra);
  next.history = historyOf(next).concat({ at: new Date().toISOString(), sets, photos, method });
  try { await commit(next); } catch (error) { warn('history', error); }
}
function historySection() {
  const rows = historyOf(state).slice().reverse().map((item) => {
    const at = new Date(item.at).toLocaleString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return `<li><time>${at}</time> <b>${SENT_LABEL[item.method]}</b> ${item.sets}セット・${item.photos}枚</li>`;
  });
  return rows.length ? `<h2>送った記録</h2><ul class="history">${rows.join('')}</ul>` : '';
}

// ---- 一覧 ----
async function homeScreen() {
  const ready = state.places.filter(complete).length;
  const cards = [];
  show('page', '<p>よみこみ中…</p>');
  try {
    for (const [index, place] of state.places.entries()) {
      const tiles = [];
      for (const shot of shotsOf(place)) {
        tiles.push(`<button class="tile" data-place="${place.no}" data-shot="${shot.seq}">
          <img src="${await photoURL(shot.key)}" alt=""><span>${PHASES[shot.phase]}</span></button>`);
      }
      const has = (p) => place.shots.some((s) => s.phase === p);
      cards.push(`<section class="place" data-no="${place.no}">
        <header><h2>セット ${index + 1}</h2><span class="badge ${complete(place) ? 'ok' : ''}">${complete(place) ? '前後そろい' : '後が未撮影'}</span></header>
        <div class="tiles">${tiles.join('')}</div>
        <div class="row">
          ${has('after') ? '' : `<button class="primary" data-add="after" data-place="${place.no}">片付けた後を撮る</button>
          <button data-add="middle" data-place="${place.no}">途中を撮る</button>`}
          ${has('again') || tidied(place) ? '' : `<button data-add="again" data-place="${place.no}">片付ける前にもう1枚</button>`}
          <button class="quiet" data-remove="${place.no}">このセットを消す</button>
        </div></section>`);
    }
  } catch (error) { warn('list', error); notice('写真を読み込めませんでした。ページを開き直してください。'); }
  show('page', `
    <header class="brand"><span>モノドケの写真あつめ</span><button class="quiet" id="about">説明を見る</button></header>
    <h1>撮った写真</h1>
    <p class="mine">あなたの番号 <b id="myid">${state.id}</b></p>
    ${cards.join('') || '<p class="empty">まだ写真はありません。<br>片付けたい机や床を1つ選び、<b>片付ける前</b>に撮ってください。<br><b>同じ場所の「前」と「後」で1セット</b>です。</p>'}
    <div class="actions">
      <button class="${state.places.some((p) => !complete(p)) ? '' : 'primary'}" id="new">新しい場所を撮る</button>
      <button class="${ready ? 'primary' : ''}" id="send" ${ready ? '' : 'disabled'}>確認して送る（${ready}セット）</button>
    </div>
    ${historySection()}
    <p class="small">撮った写真、番号、送った記録は、このブラウザの中だけに保存されます。サイトのデータを削除すると消えます。</p>`);
  on('#about', () => consentScreen(true));
  on('#new', () => guideScreen());
  on('#send', () => sendScreen());
  on('[data-add]', (el) => cameraScreen(Number(el.dataset.place), el.dataset.add));
  on('[data-shot]', (el) => photoScreen(Number(el.dataset.place), Number(el.dataset.shot)));
  on('[data-remove]', async (el) => {
    if (!confirm('このセットの写真をすべて消しますか？')) return;
    await removePlace(Number(el.dataset.remove));
  });
}

async function removePlace(no) {
  const next = copyState();
  const place = next.places.find((p) => p.no === no);
  next.places = next.places.filter((p) => p.no !== no);
  try { await commit(next, [], place.shots.map((s) => s.key)); }
  catch (error) { warn('delete', error); notice('消せませんでした。ページを開き直してください。'); return; }
  homeScreen();
}

/** from が 'send' の時は、送る前の確認画面で隠した直後（結果の確認と、もう一度隠すことができる）。 */
async function photoScreen(no, seq, from) {
  const place = state.places.find((p) => p.no === no);
  const shot = place.shots.find((s) => s.seq === seq);
  let url = '';
  try { url = await photoURL(shot.key); } catch (error) { warn('photo', error); }
  show('viewer', `
    <div class="bar"><button id="back">もどる</button><h2>${PHASES[shot.phase]}</h2><span></span></div>
    <div class="stage"><img src="${url}" alt="${PHASES[shot.phase]}の写真"></div>
    <div class="row">
      <button id="mask">隠す</button>
      ${from === 'send' ? '' : `${shot.phase === 'again' && tidied(place) ? '' : '<button id="retake">撮り直す</button>'}
      <button class="danger" id="delete">消す</button>`}
    </div>`);
  on('#back', () => (from === 'send' ? sendScreen() : homeScreen()));
  on('#mask', () => maskScreen(no, seq, from));
  on('#retake', () => {
    if (shot.phase === 'before' && place.shots.length > 1) {
      const notes = [
        place.shots.some((s) => s.phase === 'again') ? '「もう1枚」の写真は消えます。' : '',
        tidied(place) ? '途中や後の写真と位置がずれることがあります。' : '',
      ].join('');
      if (!confirm(`前を撮り直すと、${notes}撮り直しますか？`)) return;
    }
    cameraScreen(no, shot.phase, seq);
  });
  on('#delete', async () => {
    if (shot.phase === 'before') {
      if (confirm('前の写真を消すと、このセットの写真がすべて消えます。消しますか？')) await removePlace(no);
      return;
    }
    if (!confirm('この写真を消しますか？')) return;
    const next = copyState();
    const target = next.places.find((p) => p.no === no);
    target.shots = target.shots.filter((s) => s.seq !== seq);
    try { await commit(next, [], [shot.key]); }
    catch (error) { warn('delete', error); notice('消せませんでした。ページを開き直してください。'); return; }
    homeScreen();
  });
}

// ---- 隠す ----
/** 正規化した矩形を塗る範囲（画素）。外側に丸めて、指定より狭くならないようにする。 */
function maskPixels(rect, width, height) {
  const x = Math.floor(rect.x * width), y = Math.floor(rect.y * height);
  return [x, y, Math.ceil((rect.x + rect.w) * width) - x, Math.ceil((rect.y + rect.h) * height) - y];
}

async function maskScreen(no, seq, from) {
  const shot = state.places.find((p) => p.no === no).shots.find((s) => s.seq === seq);
  const image = new Image();
  try {
    image.src = await photoURL(shot.key);
    await image.decode();
  } catch (error) {
    warn('mask-load', error);
    await photoScreen(no, seq, from);
    notice('写真を読み込めませんでした。ページを開き直してください。');
    return;
  }
  show('viewer', `
    <div class="bar"><button id="back">もどる</button><h2>隠す</h2><span></span></div>
    <p class="hint">指でなぞって、隠す所を囲んでください。<br><b class="irreversible">決定すると元に戻せません</b></p>
    <div class="stage"><canvas id="board" aria-label="隠す所を指で囲む写真"></canvas></div>
    <div class="row">
      <button id="undo" disabled>1つ取り消す</button>
      <button class="primary" id="apply" disabled>決定</button>
    </div>`);
  const board = $('#board');
  const context = board.getContext('2d');
  board.width = image.naturalWidth;
  board.height = image.naturalHeight;
  const rects = []; // 写真に対する 0〜1 の座標
  let drag = null;

  const paint = () => {
    context.drawImage(image, 0, 0);
    const line = 2 * board.width / (board.getBoundingClientRect().width || board.width);
    for (const rect of drag ? [...rects, drag.rect] : rects) {
      const pixels = maskPixels(rect, board.width, board.height);
      context.fillStyle = MASK_COLOR;
      context.fillRect(...pixels);
      context.strokeStyle = '#ffd23f'; // 決定前の目印。保存する写真には入れない
      context.lineWidth = line;
      context.strokeRect(...pixels);
    }
    $('#undo').disabled = $('#apply').disabled = rects.length === 0;
  };
  // 画面上の位置は、写真の表示そのもの（canvas）の枠を基準にする。
  const point = (event) => {
    const box = board.getBoundingClientRect();
    const clamp = (v) => Math.min(1, Math.max(0, v));
    return { x: clamp((event.clientX - box.left) / box.width), y: clamp((event.clientY - box.top) / box.height) };
  };
  const span = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });

  board.onpointerdown = (event) => {
    if (drag || event.button !== 0) return;
    event.preventDefault();
    board.setPointerCapture(event.pointerId);
    const start = point(event);
    drag = { id: event.pointerId, start, rect: span(start, start) };
  };
  board.onpointermove = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    drag.rect = span(drag.start, point(event));
    paint();
  };
  board.onpointerup = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const rect = span(drag.start, point(event));
    const box = board.getBoundingClientRect();
    drag = null;
    if (rect.w * box.width >= 8 && rect.h * box.height >= 8) rects.push(rect); // タップは無視
    paint();
  };
  board.onpointercancel = () => { drag = null; paint(); };

  on('#back', () => {
    if (rects.length && !confirm('まだ隠していません。やめて戻りますか？')) return;
    if (from === 'send') sendScreen(); else photoScreen(no, seq);
  });
  on('#undo', () => { rects.pop(); paint(); });
  on('#apply', async () => {
    const buttons = [$('#back'), $('#undo'), $('#apply')];
    for (const button of buttons) button.disabled = true;
    board.onpointerdown = null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const output = canvas.getContext('2d');
      output.drawImage(image, 0, 0);
      output.fillStyle = MASK_COLOR;
      const added = rects.map((rect) => {
        const [x, y, w, h] = maskPixels(rect, canvas.width, canvas.height);
        output.fillRect(x, y, w, h);
        return { x: x / canvas.width, y: y / canvas.height, w: w / canvas.width, h: h / canvas.height };
      });
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (!blob) throw new Error('encode');
      const next = copyState();
      const target = next.places.find((p) => p.no === no).shots.find((s) => s.seq === seq);
      target.masks = (target.masks || []).concat(added);
      // 同じキーに上書きする。元の写真は残さない。
      await commit(next, [[shot.key, await blob.arrayBuffer()]]);
    } catch (error) {
      warn('mask-save', error);
      await maskScreen(no, seq, from);
      notice(storageMessage(error));
      return;
    }
    photoScreen(no, seq, from);
  });
  paint();
}

// ---- 手本 ----
function guideFigure(floor) {
  const top = floor ? 112 : 84;
  return `<svg viewBox="0 0 200 130" role="img" aria-label="${floor ? '床は1〜2m離れて撮る' : '机は斜め上0.5〜1.5mから撮る'}">
    ${floor ? '<path class="line" d="M10 114H190"/>' : '<path class="line" d="M95 86H190M108 86V118M177 86V118M10 118H190"/>'}
    <rect class="thing" x="128" y="${top - 16}" width="14" height="16" rx="3"/>
    <circle class="thing" cx="157" cy="${top - 7}" r="7"/>
    <rect class="phone" x="24" y="14" width="20" height="36" rx="4" transform="rotate(${floor ? 36 : 24} 34 32)"/>
    <path class="sight" d="M47 42L130 ${top - 8}"/>
  </svg>`;
}
function guideScreen(back) {
  show('page guide', `
    <h1>撮り方</h1>
    <p><b>前と後は、同じ場所・同じ高さ・同じ向きで撮ってください。</b></p>
    <figure>${guideFigure(false)}<figcaption><b>机</b> 斜め上から 0.5〜1.5m</figcaption></figure>
    <figure>${guideFigure(true)}<figcaption><b>床</b> 1〜2m はなれた所から</figcaption></figure>
    <p class="warn">人・宛名・画面の中身は写さないでください。</p>
    <div class="actions">
      <button class="primary" id="go">${back ? '撮影にもどる' : '片付ける前を撮る'}</button>
      ${back ? '' : '<button class="quiet" id="back">もどる</button>'}
    </div>`);
  on('#go', () => (back ? back() : cameraScreen(null, 'before')));
  on('#back', () => homeScreen());
}

// ---- 同じ所をもう1枚 ----
async function againScreen(no) {
  const before = state.places.find((p) => p.no === no).shots.find((s) => s.phase === 'before');
  let url = '';
  try { url = await photoURL(before.key); } catch (error) { warn('again', error); }
  show('page', `
    <h1>同じ所をもう1枚</h1>
    <p><b>何も動かさず</b>、一度カメラを別の所へ向けるか少し動いてから、同じ所に合わせてもう1枚撮ってください。</p>
    <img class="preview" src="${url}" alt="今撮った片付け前の写真">
    <p class="small">片付ける前に撮ります。とばしても大丈夫です（片付ける前なら、一覧からも撮れます）。</p>
    <div class="actions">
      <button class="primary" id="go">もう1枚撮る</button>
      <button class="quiet" id="skip">とばす</button>
    </div>`);
  on('#go', () => cameraScreen(no, 'again'));
  on('#skip', () => homeScreen());
}

// ---- 撮影 ----
const MATCH_TEXT = { fit: '✓ ぴったり！', near: 'ちかい', '': '' };

/** 前の写真に合わせるヒント。映像と前の写真をくらべて box に出す。撮影ボタンには影響しない。 */
function watchMatch(video, ghost, orientation, box) {
  const portrait = orientation === 'portrait';
  const canvas = document.createElement('canvas');
  const track = Align.tracker();
  let reference = null;
  const tick = () => {
    if (document.hidden || !ghost.complete || !ghost.naturalWidth) return;
    if (!video.videoWidth || video.readyState < 2 || box.dataset.off) return;
    try {
      reference = reference || Align.prepare(Align.gray(ghost, 0, 0, ghost.naturalWidth, ghost.naturalHeight, portrait, canvas));
      const current = Align.gray(video, ...cropRect(video, orientation), portrait, canvas);
      const level = track(Align.estimate(reference, current));
      if (box.dataset.level === level) return;
      box.dataset.level = level;
      box.textContent = MATCH_TEXT[level];
    } catch (error) {
      warn('match', error);
      clearInterval(timer); // ヒントなしで撮れる
    }
  };
  const timer = setInterval(tick, 250);
  return () => clearInterval(timer);
}

async function cameraScreen(no, phase, retakeSeq) {
  const place = no === null ? null : state.places.find((p) => p.no === no);
  const retaking = place && place.shots.find((s) => s.seq === retakeSeq);
  const before = place && place.shots.find((s) => s.phase === 'before');
  // もう1枚・途中・後は前の写真と同じ向きに固定する。
  const locked = before && phase !== 'before' ? before.orientation : null;
  let ghostURL = '';
  if (locked) {
    try { ghostURL = await photoURL(before.key); } catch (error) { warn('ghost', error); }
  }
  show('camera', `
    <div class="bar"><button id="back">もどる</button><h2>${PHASES[phase]}</h2><button id="help">撮り方</button></div>
    <p class="hint" id="hint">カメラを用意しています…</p>
    <div class="stage"><div class="frame" id="frame">
      <video id="video" playsinline muted autoplay></video>
      ${ghostURL ? `<img id="ghost" class="faint" src="${ghostURL}" alt="">` : ''}
    </div></div>
    ${ghostURL ? '<p id="match" class="match" role="status" data-level=""></p>' : ''}
    <div class="controls">
      ${ghostURL ? '<button id="blend">下絵: うすく</button>' : '<span></span>'}
      <button id="shutter" aria-label="撮る" disabled></button>
      <span></span>
    </div>`);

  const video = $('#video'), frame = $('#frame'), shutter = $('#shutter'), hint = $('#hint');
  let stream = null, alive = true, starting = false;
  const deviceOrientation = () => (window.innerWidth > window.innerHeight ? 'landscape' : 'portrait');
  const target = () => locked || deviceOrientation();
  const stop = () => { if (stream) for (const t of stream.getTracks()) t.stop(); stream = null; };

  const update = () => {
    frame.classList.toggle('landscape', target() === 'landscape');
    const turned = locked && locked !== deviceOrientation();
    const ready = stream && video.videoWidth > 0 && !turned;
    shutter.disabled = !ready;
    const match = $('#match');
    if (match) {
      match.dataset.off = ready ? '' : '1';
      if (!ready) { match.dataset.level = ''; match.textContent = ''; }
    }
    if (!stream) return;
    hint.textContent = turned ? `スマホを${locked === 'portrait' ? '縦' : '横'}にしてください（前の写真と同じ向き）`
      : phase === 'again' ? '何も動かさず、下絵に合わせて撮ってください'
        : locked ? '下絵に輪郭を合わせて撮ってください' : '片付けたい所を全部入れてください';
  };
  const fail = (text) => {
    hint.textContent = text;
    hint.classList.add('error');
    shutter.disabled = true;
    frame.classList.add('off');
    const match = $('#match');
    if (match) { match.dataset.off = '1'; match.dataset.level = ''; match.textContent = ''; }
    if (!$('#retry')) {
      const retry = document.createElement('button');
      retry.id = 'retry';
      retry.textContent = 'もう一度カメラを開く';
      retry.onclick = start;
      hint.after(retry);
    }
  };
  async function start() {
    if (starting || !alive) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      fail('このブラウザではカメラを使えません。SafariかChromeで開いてください（アプリ内ブラウザでは使えないことがあります）。');
      return;
    }
    starting = true;
    stop();
    hint.classList.remove('error');
    frame.classList.remove('off');
    if ($('#retry')) $('#retry').remove();
    try {
      const next = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      if (!alive || document.hidden) { for (const t of next.getTracks()) t.stop(); return; }
      stream = next;
      next.getVideoTracks()[0].addEventListener('ended', () => {
        if (alive && stream === next) { stop(); fail('カメラが止まりました。'); }
      });
      video.srcObject = next;
      await video.play();
      update();
    } catch (error) {
      warn('camera', error);
      if (!alive) return;
      stop();
      fail(error.name === 'NotAllowedError'
        ? 'カメラが許可されていません。ブラウザの設定でこのページのカメラを許可してから、もう一度開いてください。'
        : error.name === 'NotFoundError' ? 'カメラが見つかりません。'
          : 'カメラを開けませんでした。ほかのアプリのカメラを閉じて、もう一度試してください。');
    } finally { starting = false; }
  }
  const visibility = () => { if (document.hidden) stop(); else start(); };
  video.addEventListener('loadedmetadata', update);
  video.addEventListener('resize', update);
  window.addEventListener('resize', update);
  document.addEventListener('visibilitychange', visibility);
  const unwatch = ghostURL ? watchMatch(video, $('#ghost'), locked, $('#match')) : null;
  cleanup = () => {
    alive = false;
    if (unwatch) unwatch();
    stop();
    window.removeEventListener('resize', update);
    document.removeEventListener('visibilitychange', visibility);
  };
  on('#back', () => homeScreen());
  on('#help', () => guideScreen(() => cameraScreen(no, phase, retakeSeq)));
  const levels = [['faint', 'うすく'], ['strong', 'こく'], ['hidden', 'なし']];
  let level = 0;
  on('#blend', (el) => {
    level = (level + 1) % levels.length;
    $('#ghost').className = levels[level][0];
    el.textContent = `下絵: ${levels[level][1]}`;
  });
  on('#shutter', async () => {
    if (shutter.disabled) return;
    shutter.disabled = true;
    const orientation = target();
    const canvas = cropFrame(video, orientation);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (!alive) return;
    if (!blob) { notice('撮れませんでした。もう一度試してください。'); update(); return; }
    reviewScreen({ blob, orientation, width: canvas.width, height: canvas.height }, no, phase, retaking ? retakeSeq : null);
  });
  start();
}

/** 画面の枠（object-fit: cover の中央切り抜き）と同じ範囲 [sx, sy, sw, sh]。 */
function cropRect(video, orientation) {
  const ratio = orientation === 'portrait' ? 9 / 16 : 16 / 9;
  const vw = video.videoWidth, vh = video.videoHeight;
  const sw = Math.min(vw, vh * ratio), sh = Math.min(vh, vw / ratio);
  return [(vw - sw) / 2, (vh - sh) / 2, sw, sh];
}

function cropFrame(video, orientation) {
  const [sx, sy, sw, sh] = cropRect(video, orientation);
  const scale = Math.min(1, LONG_SIDE / Math.max(sw, sh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  canvas.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function reviewScreen(photo, no, phase, retakeSeq) {
  const url = URL.createObjectURL(photo.blob);
  show('viewer', `
    <div class="bar"><span></span><h2>${PHASES[phase]}</h2><span></span></div>
    <p class="hint">写り方を確認してください。</p>
    <div class="stage"><img src="${url}" alt="今撮った写真"></div>
    <div class="row">
      <button id="retake">撮り直す</button>
      <button class="primary" id="use">これを使う</button>
    </div>`);
  urls.push(url);
  on('#retake', () => cameraScreen(no, phase, retakeSeq === null ? undefined : retakeSeq));
  on('#use', async (button) => {
    button.disabled = true;
    const next = copyState();
    let place = next.places.find((p) => p.no === no);
    if (!place) {
      place = { no: next.nextPlace++, nextSeq: 1, shots: [] };
      next.places.push(place);
    }
    const old = place.shots.find((s) => s.seq === retakeSeq);
    const shot = {
      seq: old ? old.seq : place.nextSeq++, phase,
      orientation: photo.orientation, width: photo.width, height: photo.height,
    };
    shot.key = `p${place.no}-s${shot.seq}`;
    place.shots = place.shots.filter((s) => s.seq !== shot.seq).concat(shot);
    // 前を撮り直すと「もう1枚」は前と合わなくなるので、同じ保存で消す。
    const stale = phase === 'before' ? place.shots.filter((s) => s.phase === 'again') : [];
    place.shots = place.shots.filter((s) => !stale.includes(s));
    try {
      await commit(next, [[shot.key, await photo.blob.arrayBuffer()]], stale.map((s) => s.key));
    } catch (error) {
      warn('save', error);
      notice(storageMessage(error));
      button.disabled = false;
      return;
    }
    if (phase === 'before' && !tidied(place)) againScreen(place.no); else homeScreen();
  });
}

// ---- 送る ----
async function buildZip() {
  const places = state.places.filter(complete);
  const files = [];
  const manifest = { format: 1, consentVersion: CONSENT_VERSION, setId: state.id, places: [] };
  for (const [index, place] of places.entries()) {
    const entry = { place: index + 1, photos: [] };
    for (const [order, shot] of shotsOf(place).entries()) {
      const file = `place${String(index + 1).padStart(2, '0')}_${String(order + 1).padStart(2, '0')}_${SLUG[shot.phase]}.jpg`;
      const data = await read('photos', shot.key);
      if (!data) throw new Error('missing photo');
      files.push({ name: file, data: new Uint8Array(data) });
      entry.photos.push({ file, phase: shot.phase, order: order + 1, orientation: shot.orientation, width: shot.width, height: shot.height, masks: shot.masks || [] });
    }
    manifest.places.push(entry);
  }
  files.unshift({ name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) });
  return new File([makeZip(files)], `monodoke-photos-${state.id}.zip`, { type: 'application/zip' });
}

async function sendScreen() {
  const places = state.places.filter(complete);
  const skipped = state.places.length - places.length;
  show('page', '<p>まとめています…</p>');
  let file, grid = '', count = 0;
  try {
    for (const place of places) {
      for (const shot of shotsOf(place)) {
        grid += `<button class="tile" data-place="${place.no}" data-shot="${shot.seq}">
          <img src="${await photoURL(shot.key)}" alt=""><span>${PHASES[shot.phase]}</span></button>`;
        count++;
      }
    }
    file = await buildZip(); // 共有はタップの直後に呼ぶ必要があるため、先に作る
  } catch (error) {
    warn('zip', error);
    await homeScreen();
    notice('写真をまとめられませんでした。空き容量を確かめて、ページを開き直してください。');
    return;
  }
  const canShare = !!(navigator.share && navigator.canShare && navigator.canShare({ files: [file] }));
  const canUpload = !!(UPLOAD_URL && state.invite) && file.size <= MAX_UPLOAD;
  let digest = '', sent = false;
  if (canUpload) {
    // zip は日時が固定なので、中身が同じなら同じ値になる
    try {
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      digest = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
      sent = state.sent === digest;
    } catch (error) { warn('digest', error); }
  }
  const fallback = `
      ${canShare ? `<button class="${canUpload ? '' : 'primary'}" id="share">まとめて共有する（zip）</button>` : ''}
      <button class="${canShare || canUpload ? '' : 'primary'}" id="download">まとめて保存する（zip）</button>`;
  const why = !UPLOAD_URL ? '' : file.size > MAX_UPLOAD
    ? '大きすぎて「送る」が使えません。zipを依頼者に渡すか、セットを減らしてください。'
    : state.invite ? '' : '「送る」は招待リンクから開いた時に使えます。';
  show('page', `
    <h1>送る前に確認</h1>
    <p><b>人・宛名・画面の中身</b>が写っていないか、1枚ずつ確認してください。<b>写真をタップすると、塗りつぶせます。</b>撮り直しや削除は、戻ってからできます。</p>
    ${skipped ? `<p class="small">「片付けた後」がない${skipped}セットは送りません。</p>` : ''}
    <div class="grid">${grid}</div>
    <p class="small">${places.length}セット・${count}枚 / ${(file.size / 1e6).toFixed(1)}MB<br>番号 ${state.id}（削除の依頼に使います。送った後にも表示されます）</p>
    ${canUpload ? '<p>「送る」を押すと、開発者の保存先（Cloudflare）に送られます。押すまで端末の外に出ません。</p>' : ''}
    ${why ? `<p class="small">${why}</p>` : ''}
    <progress id="progress" max="1" value="0" aria-label="送信の進み具合" hidden></progress>
    <p id="result" class="result" role="status" hidden></p>
    <div class="actions">
      ${canUpload ? `<button class="primary" id="upload" ${sent ? 'disabled' : ''}>${sent ? '送信済み' : '確認したので送る'}</button>
      <div class="actions" id="fallback" hidden>${fallback}</div>` : fallback}
      <button class="quiet" id="back">もどる</button>
    </div>`);
  const result = (text) => { $('#result').textContent = text; $('#result').hidden = false; $('#result').scrollIntoView({ block: 'nearest' }); };
  on('#back', () => homeScreen());
  on('[data-shot]', (el) => maskScreen(Number(el.dataset.place), Number(el.dataset.shot), 'send'));
  const done = () => result(`送りました。ありがとうございます。番号 ${state.id}`);
  if (sent) done();
  on('#upload', (button) => {
    const bar = $('#progress');
    button.disabled = true;
    button.textContent = '送っています…';
    bar.hidden = false;
    bar.value = 0;
    result('送っています。この画面のままお待ちください。');
    const request = uploadZip(file, (ratio) => { bar.value = ratio; }, async (status) => {
      cleanup = null;
      bar.hidden = true;
      if (status === 200) {
        button.textContent = '送信済み';
        done();
        await record('upload', places.length, count, { sent: digest });
        return;
      }
      console.warn(`[collect] upload: status ${status}`);
      button.disabled = false;
      button.textContent = 'もう一度送る';
      $('#fallback').hidden = false;
      result(`${uploadFailure(status)}下のボタンでzipを共有・保存して、依頼者に渡すこともできます。`);
    });
    cleanup = () => request.abort(); // 画面を離れたら中止する
  });
  on('#share', async () => {
    try {
      await navigator.share({ files: [file] });
      result(`共有に渡しました。依頼者に届いたか確認してください。番号 ${state.id}`);
      await record('share', places.length, count);
    } catch (error) {
      if (error.name === 'AbortError') return;
      warn('share', error);
      result('共有できませんでした。「まとめて保存する（zip）」で保存して、送ってください。');
    }
  });
  on('#download', () => {
    const url = URL.createObjectURL(file);
    urls.push(url);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    result(`まだ送られていません。保存した ${file.name} を ${CONTACT} へのメールに添付するか、依頼者に渡してください。番号 ${state.id}`);
  });
}

/** 成否は done(HTTPの状態。つながらない時は0)。中止した時は呼ばない。 */
function uploadZip(file, progress, done) {
  const request = new XMLHttpRequest(); // fetch は送信の進み具合が取れない
  request.open('POST', UPLOAD_URL);
  request.setRequestHeader('Content-Type', 'application/zip');
  request.setRequestHeader('X-Invite-Code', state.invite);
  request.setRequestHeader('X-Set-Id', state.id);
  request.timeout = 5 * 60 * 1000;
  request.upload.onprogress = (event) => { if (event.lengthComputable) progress(event.loaded / event.total); };
  request.onload = () => done(request.status);
  request.onerror = request.ontimeout = () => done(0);
  request.send(file);
  return request;
}
function uploadFailure(status) {
  if (status === 401) return '招待コードが違います。招待リンクから開き直してください。';
  if (status === 429) return '回数が多すぎます。1分ほど待ってから、もう一度試してください。';
  if (status === 507) return '今日の受け付けはいっぱいです。明日もう一度試してください。';
  return '送れませんでした。電波のよい所で、もう一度試してください。';
}

// ---- 起動 ----
(async () => {
  try {
    db = await openDB();
    const saved = await read('meta', 'state');
    if (saved) state = saved;
    else {
      const random = crypto.getRandomValues(new Uint8Array(4));
      state.id = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
      await commit(copyState());
    }
    await saveInvite();
  } catch (error) {
    warn('open', error);
    show('page', '<h1>開けませんでした</h1>');
    notice(storageMessage(error));
    return;
  }
  if (state.consent === CONSENT_VERSION) homeScreen(); else consentScreen();
})();
