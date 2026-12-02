/* 活 — 風呂のページ（風呂釜で沸かす時間を計り、記録し、次の分数を提案する）
 *
 * app.js の小物（$・el・pad2・hhmm・dayKey・dateLabel・lsGet・lsSet・freeId・shareJson・page・TEST_SEC・PREFIX）を使う。
 * 記録は「活」と別の IndexedDB（`${PREFIX}-bath`）に置く。
 * 知らせはショートカット（既定「風呂タイマー」）に秒数を渡して、時計のタイマーで鳴らす。アプリは音を出さない。
 * ?test=10 の試験モードでは 1分＝1秒で進み、ショートカットは呼ばない。
 */
"use strict";

const B_UNIT = TEST_SEC > 0 ? 1 : 60; // 1分を何秒として数えるか
const B_STORE = "records";
const DAY_MS = 86400000;

/* ---------- 小物 ---------- */
const round05 = v => Math.round(v * 2) / 2;
const fmtMin = v => `${Number(v.toFixed(1))}分`;
const signed = v => `${v >= 0 ? "+" : "−"}${Number(Math.abs(v).toFixed(1))}`;
const numOrNull = s => (s === "" || s == null || Number.isNaN(Number(s)) ? null : Number(s));

/* ---------- 設定 ---------- */
let bathSc = lsGet("bath.shortcut", "風呂タイマー");
let bathRate = lsGet("bath.rate", 0.5);

/* ---------- 記録（IndexedDB） ---------- */
// 記録 = { id, start（点火ミリ秒）, min（本体の分）, extra（追い焚きの分）, temp（気温・null可）,
//          fresh（水を換えたか）, luke（ぬるかった）, hot（熱かった。どちらもなし＝ちょうど）, noTime（時刻なし） }
let bdb;
let bathRecs = []; // 点火時刻の昇順

function bathOpenDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${PREFIX}-bath`, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(B_STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function bathDo(mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = bdb.transaction(B_STORE, mode);
    const req = fn(tx.objectStore(B_STORE));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}

async function bathLoad() {
  bathRecs = (await bathDo("readonly", s => s.getAll())) || [];
  bathRecs.sort((a, b) => a.start - b.start);
}
const bathPut = list => bathDo("readwrite", s => list.forEach(r => s.put(r)));
const bathDelete = id => bathDo("readwrite", s => s.delete(id));

const bathNewId = start => freeId(bathRecs, start);

/* ---------- 提案 ---------- */
/** 通しで沸かせば足りた分数（追い焚きは割り引いて足す） */
const effMin = r => r.min + bathRate * (r.extra || 0);

/** t の n年前の前後10日の平均（記録がなければ null） */
function levelAround(t, yearsAgo) {
  const d = new Date(t);
  d.setFullYear(d.getFullYear() - yearsAgo);
  const c = d.getTime();
  const near = bathRecs.filter(r => Math.abs(r.start - c) <= 10 * DAY_MS);
  return near.length ? near.reduce((s, r) => s + effMin(r), 0) / near.length : null;
}

/** 過去の年で、from の時期から to の時期までに何分変わったか（年ごとの差の平均） */
function seasonalDelta(from, to) {
  const ds = [];
  for (let k = 1; k <= 5; k++) {
    const a = levelAround(from, k), b = levelAround(to, k);
    if (a != null && b != null) ds.push(b - a);
  }
  return ds.length ? { d: ds.reduce((s, v) => s + v, 0) / ds.length, years: ds.length } : null;
}

/** 気温1℃あたりの変化（直近1年で気温つきが8回以上、かつ寒いほど長い向きのときだけ） */
function tempSlope() {
  const list = bathRecs.filter(r => r.temp != null && Date.now() - r.start < 365 * DAY_MS);
  if (list.length < 8) return null;
  const mx = list.reduce((s, r) => s + r.temp, 0) / list.length;
  const my = list.reduce((s, r) => s + effMin(r), 0) / list.length;
  let sxy = 0, sxx = 0;
  for (const r of list) { sxy += (r.temp - mx) * (effMin(r) - my); sxx += (r.temp - mx) ** 2; }
  if (sxx === 0) return null;
  const b = sxy / sxx;
  return b < 0 ? b : null;
}

/** 今日の提案 { min, why[] }。記録がなければ min は null */
function bathSuggest(temp, fresh) {
  if (!bathRecs.length) return { min: null, why: ["記録がまだありません。分数を ＋ で決めてください。"] };
  const now = Date.now();
  // 1. 基準は前回。水換えの有無が同じ回（30日以内）を優先する
  const same = bathRecs.filter(r => (r.fresh == null || r.fresh === fresh) && now - r.start < 30 * DAY_MS);
  const base = (same.length ? same : bathRecs)[(same.length ? same : bathRecs).length - 1];
  let v = effMin(base);
  const why = [`前回 ${fmtMin(v)}（${dateLabel(base.start)}${base.extra ? `・追い焚き${base.extra}分×${bathRate}込み` : ""}）`];

  // 2. 気温で補正できるときは気温、できないときは去年の同じ時期の変化
  const slope = tempSlope();
  if (slope != null && temp != null && base.temp != null) {
    const d = slope * (temp - base.temp);
    v += d;
    why.push(`気温 ${base.temp}℃→${temp}℃ で ${signed(d)}分`);
  } else {
    const s = seasonalDelta(base.start, now);
    if (s && Math.abs(s.d) >= 0.05) {
      v += s.d;
      why.push(`過去${s.years}年のこの間の変化 ${signed(s.d)}分`);
    }
  }
  // 3. 前回ぬるくて追い焚きの記録がなければ少し延ばす。熱ければ少し縮める
  if (base.luke && !base.extra) { v += 0.5; why.push("前回ぬるい +0.5分"); }
  if (base.hot && !base.extra) { v -= 0.5; why.push("前回熱い −0.5分"); }
  return { min: Math.max(0.5, round05(v)), why };
}

/* ---------- タイマー ---------- */
// bathSession = { start, min, temp, fresh }
let bathSession = lsGet("bath.session", null);
let bathMin = null;        // 画面で選んでいる分数
let bathTouched = false;   // ＋−で手で直したか（直したら提案で上書きしない）
let bathFeel = "";         // 湯加減 "luke" | "hot" | ""（ちょうど）
const bathDur = () => bathSession.min * B_UNIT; // 秒
const bathEnd = () => bathSession.start + bathDur() * 1000;
const bathUseSc = () => !TEST_SEC && bathSc !== "";

function showBathPart(part) {
  for (const p of ["idle", "running", "done"]) $(`bath-${p}`).hidden = p !== part;
}

function idleInputs() {
  return { temp: numOrNull($("b-temp").value), fresh: $("b-fresh").checked };
}

function renderSuggest() {
  const { temp, fresh } = idleInputs();
  const s = bathSuggest(temp, fresh);
  if (!bathTouched) bathMin = s.min;
  $("b-min").textContent = bathMin == null ? "--" : Number(bathMin.toFixed(1));
  const why = bathTouched && bathMin !== s.min ? [...s.why, `→ 提案 ${s.min == null ? "--" : fmtMin(s.min)} を手で ${fmtMin(bathMin)} に`] : s.why;
  $("b-why").replaceChildren(...why.map(w => el("li", null, w)));
  $("b-start").disabled = bathMin == null;
}

function nudgeMin(step) {
  bathMin = Math.max(0.5, (bathMin == null ? 20 : bathMin) + step);
  bathTouched = true;
  renderSuggest();
}

function bathStart() {
  const { temp, fresh } = idleInputs();
  bathSession = { start: Date.now(), min: bathMin, temp, fresh };
  lsSet("bath.session", bathSession);
  renderBath();
  if (bathUseSc()) {
    const sec = Math.round(bathMin * 60);
    location.href = `shortcuts://run-shortcut?name=${encodeURIComponent(bathSc)}&input=text&text=${sec}`;
  }
}

function bathEndSession() {
  bathSession = null;
  lsSet("bath.session", null);
  bathTouched = false;
  bathFeel = "";
  $("b-extra").value = "";
  $("b-fresh").checked = false; // 水換えはその回だけ（気温は次も近いので残す）
  renderBath();
}

async function bathSave() {
  const s = bathSession;
  await bathPut([{
    id: bathNewId(s.start), start: s.start, min: s.min,
    extra: numOrNull($("b-extra").value) || 0, temp: s.temp, fresh: s.fresh,
    luke: bathFeel === "luke", hot: bathFeel === "hot",
  }]);
  await bathLoad();
  bathEndSession();
}

/** 湯加減のチップ（ぬるい／熱いはどちらか一方。押し直すと外れる） */
function renderFeel() {
  for (const b of document.querySelectorAll("#bath-done [data-feel]")) b.classList.toggle("on", b.dataset.feel === bathFeel);
}

const B_RING = 2 * Math.PI * 88;
$("b-ring-fg").style.strokeDasharray = B_RING;

function renderBathTimer() {
  if (!bathSession) {
    showBathPart("idle");
    renderSuggest();
    $("b-hint").textContent = TEST_SEC ? "試験モード：1分＝1秒で進み、ショートカットは呼びません。"
      : bathUseSc() ? `スタートすると、ショートカット「${bathSc}」で沸く時刻に知らせます。`
      : "ショートカットが未設定です。沸いたときの知らせはありません。";
    return;
  }
  const secs = (Date.now() - bathSession.start) / 1000;
  if (secs >= bathDur()) {
    if ($("bath-done").hidden) {
      showBathPart("done");
      $("b-done-range").textContent = `${dateLabel(bathSession.start)} ${hhmm(bathSession.start)} 点火・${fmtMin(bathSession.min)}`;
      renderFeel();
    }
    return;
  }
  showBathPart("running");
  const remain = Math.ceil(bathDur() - secs);
  $("b-remain").textContent = `${Math.floor(remain / 60)}:${pad2(remain % 60)}`;
  $("b-range").textContent = `${hhmm(bathSession.start)}〜${hhmm(bathEnd())}（${fmtMin(bathSession.min)}）`;
  $("b-ring-fg").style.strokeDashoffset = B_RING * (secs / bathDur());
}

/* ---------- 記録の一覧 ---------- */
let bathShowAll = false;
const B_LIST_N = 20;

function bathRecLine(r) {
  const parts = [fmtMin(r.min)];
  if (r.extra) parts.push(`＋追い焚き${r.extra}分`);
  const tags = [];
  if (r.luke) tags.push("ぬるい");
  if (r.hot) tags.push("熱い");
  if (r.temp != null) tags.push(`${r.temp}℃`);
  if (r.fresh) tags.push("水換え");
  return { head: `${dateLabel(r.start)}${r.noTime ? "" : ` ${hhmm(r.start)}`}`, body: parts.join(""), tags };
}

function renderBathList() {
  const desc = [...bathRecs].reverse();
  const shown = bathShowAll ? desc : desc.slice(0, B_LIST_N);
  const box = $("b-list");
  if (!shown.length) { box.replaceChildren(el("p", "hint", "まだ記録がありません。")); $("b-more").hidden = true; return; }
  const ul = el("ul", "rec-list");
  for (const r of shown) {
    const { head, body, tags } = bathRecLine(r);
    const li = el("li", "bath-rec");
    li.append(el("span", "b-date", head), el("span", "b-val", body));
    if (tags.length) li.append(el("span", "b-tags" + (r.luke ? " luke" : r.hot ? " hot" : ""), tags.join("・")));
    li.onclick = () => openBathEditor(r);
    ul.append(li);
  }
  box.replaceChildren(ul);
  $("b-more").hidden = bathShowAll || desc.length <= B_LIST_N;
  $("b-more").textContent = `もっと見る（全${desc.length}件）`;
}

/* ---------- 記録の追加・編集 ---------- */
function openBathEditor(rec) {
  const dlg = $("dlg-bath");
  const base = rec ? rec.start : Date.now();
  $("be-title").textContent = rec ? "風呂の記録を編集" : "風呂の記録を追加";
  $("be-date").value = dayKey(base);
  $("be-time").value = rec && rec.noTime ? "" : `${pad2(new Date(base).getHours())}:${pad2(new Date(base).getMinutes())}`;
  $("be-min").value = rec ? rec.min : "";
  $("be-extra").value = rec && rec.extra ? rec.extra : "";
  $("be-temp").value = rec && rec.temp != null ? rec.temp : "";
  $("be-fresh").checked = !!(rec && rec.fresh);
  $("be-luke").checked = !!(rec && rec.luke);
  $("be-hot").checked = !!(rec && rec.hot);
  $("be-delete").hidden = !rec;

  dlg.onclose = async () => {
    if (dlg.returnValue === "save") {
      const [y, mo, d] = $("be-date").value.split("-").map(Number);
      const time = $("be-time").value;
      const [h, mi] = time ? time.split(":").map(Number) : [0, 0];
      const start = new Date(y, mo - 1, d, h, mi).getTime();
      const min = numOrNull($("be-min").value);
      if (!min || min <= 0) { alert("本体の分数を入れてください。"); return; }
      const r = {
        id: rec ? rec.id : bathNewId(start), start, min,
        extra: numOrNull($("be-extra").value) || 0, temp: numOrNull($("be-temp").value),
        fresh: $("be-fresh").checked, luke: $("be-luke").checked, hot: $("be-hot").checked,
      };
      if (!time) r.noTime = true;
      await bathPut([r]);
    } else if (dlg.returnValue === "delete") {
      if (!confirm("この記録を削除しますか？")) return;
      await bathDelete(rec.id);
    } else return;
    await bathLoad();
    renderBath();
  };
  dlg.returnValue = "";
  dlg.showModal();
}

/* ---------- 貼り付けの取り込み ---------- */
// 日付: 2026/12/02・2026/11/8・2024-04-17・24/11/23・20240313（日付と分数の間の空白はなくてもよい）
const DATE_RES = [/^(\d{4}|\d{2})[/.-](\d{1,2})[/.-](\d{1,2})/, /^(\d{4})(\d{2})(\d{2})/];
const NUM = String.raw`(\d+(?:\.\d+)?)`;
const TEMP_RE = new RegExp(`${NUM}\\s*[°℃]`);              // 10.1°
const EXTRA_RE = new RegExp(`\\+\\s*${NUM}\\s*分?`);         // +2分（追い焚き）
const MINSEC_RE = new RegExp(`${NUM}\\s*分\\s*(\\d+)\\s*秒`); // 38分30秒
const MIN_RE = new RegExp(NUM);

/** 全角の数字・記号を半角に、全角空白を半角に */
const toHalf = s => s.replace(/[０-９．／＋－]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/　/g, " ");

/** 1行を読む。読めなければ null。印にならない字（水少など）は捨てる */
function parseLine(raw) {
  const line = toHalf(raw).trim();
  let m = null;
  for (const re of DATE_RES) if ((m = line.match(re))) break;
  if (!m) return null;
  const y = m[1].length === 2 ? 2000 + Number(m[1]) : Number(m[1]);
  const start = new Date(y, Number(m[2]) - 1, Number(m[3])).getTime();
  let rest = line.slice(m[0].length);

  let temp = null, extra = 0, min;
  const t = rest.match(TEMP_RE);
  if (t) { temp = Number(t[1]); rest = rest.replace(t[0], " "); }
  const e = rest.match(EXTRA_RE);
  if (e) { extra = Number(e[1]); rest = rest.replace(e[0], " "); }
  const ms = rest.match(MINSEC_RE);
  if (ms) min = Number(ms[1]) + Number(ms[2]) / 60;
  else { const mm = rest.match(MIN_RE); if (!mm) return null; min = Number(mm[1]); }
  if (!(min > 0)) return null;

  const hot = /熱/.test(rest);
  return {
    start, min: Math.round(min * 100) / 100, extra, temp,
    fresh: /新/.test(rest), luke: !hot && /温|ぬる/.test(rest), hot, noTime: true,
  };
}

/** 文字列を読んで { add[], skipped（同じ日付）, bad[]（読めない行） } を返す。保存はしない */
function parsePaste(text) {
  const have = new Set(bathRecs.map(r => dayKey(r.start)));
  const add = [], bad = [];
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const r = parseLine(raw);
    if (!r) { bad.push(raw.trim()); continue; }
    const key = dayKey(r.start);
    if (have.has(key)) { skipped++; continue; }
    have.add(key);
    add.push({ id: r.start, ...r });
  }
  return { add, skipped, bad };
}

async function importPaste() {
  const { add, skipped, bad } = parsePaste($("b-paste").value);
  for (const r of add) r.id = bathNewId(r.start);
  if (add.length) await bathPut(add);
  await bathLoad();
  const lines = [`${add.length}件を取り込みました。同じ日付で飛ばした行 ${skipped}件。`];
  if (bad.length) lines.push(`読めなかった行 ${bad.length}件:`, ...bad.map(b => `  ${b}`));
  $("b-paste-result").hidden = false;
  $("b-paste-result").textContent = lines.join("\n");
  if (!bad.length) $("b-paste").value = "";
  renderBath();
}

/* ---------- 控え（JSON） ---------- */
const bathExport = () => shareJson({ app: "katsu-bath", version: 1, records: bathRecs }, `katsu_bath_${dayKey(Date.now())}.json`);

async function bathImportJson(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== "katsu-bath" || !Array.isArray(data.records)) throw new Error("形式が違います（風呂の控えではありません）");
    const have = new Set(bathRecs.map(r => r.id));
    const add = data.records.filter(r => !have.has(r.id));
    await bathPut(add);
    await bathLoad();
    alert(`${add.length}件を読み込みました（重複 ${data.records.length - add.length}件は飛ばしました）。`);
    renderBath();
  } catch (e) {
    alert(`読み込めませんでした：${e.message}`);
  }
}

/* ---------- 画面 ---------- */
function renderBath() {
  if (page !== "bath") return;
  renderBathTimer();
  renderBathList();
}

function bindBath() {
  $("b-minus").onclick = () => nudgeMin(-0.5);
  $("b-plus").onclick = () => nudgeMin(0.5);
  $("b-temp").oninput = renderSuggest;
  $("b-fresh").onchange = renderSuggest;
  $("b-start").onclick = bathStart;
  $("b-abort").onclick = () => {
    const note = bathUseSc() ? "\n時計のタイマーは自分で止めてください。" : "";
    if (confirm(`中止しますか？ 記録はされません。${note}`)) bathEndSession();
  };
  for (const b of document.querySelectorAll("#bath-done [data-feel]")) {
    b.onclick = () => { bathFeel = bathFeel === b.dataset.feel ? "" : b.dataset.feel; renderFeel(); };
  }
  // 編集画面のぬるい／熱いはどちらか一方
  $("be-luke").onchange = () => { if ($("be-luke").checked) $("be-hot").checked = false; };
  $("be-hot").onchange = () => { if ($("be-hot").checked) $("be-luke").checked = false; };
  $("b-save").onclick = bathSave;
  $("b-discard").onclick = () => { if (confirm("記録せずに捨てますか？")) bathEndSession(); };
  $("b-more").onclick = () => { bathShowAll = true; renderBathList(); };
  $("b-add").onclick = () => openBathEditor(null);
  $("b-sc-name").value = bathSc;
  $("b-sc-save").onclick = () => { bathSc = $("b-sc-name").value.trim(); lsSet("bath.shortcut", bathSc); alert("保存しました。"); renderBath(); };
  $("b-rate").value = bathRate;
  $("b-rate-save").onclick = () => {
    const v = numOrNull($("b-rate").value);
    if (v == null || v < 0 || v > 1) { alert("0〜1 の数を入れてください。"); return; }
    bathRate = v;
    lsSet("bath.rate", v);
    alert("保存しました。");
    renderBath();
  };
  $("b-paste-go").onclick = importPaste;
  $("b-export").onclick = bathExport;
  $("b-import").onchange = e => { if (e.target.files[0]) bathImportJson(e.target.files[0]); e.target.value = ""; };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") renderBath(); });
  setInterval(() => { if (page === "bath" && bathSession) renderBathTimer(); }, 250);
}

async function bathMain() {
  if (TEST_SEC) {
    $("bath-banner").hidden = false;
    $("bath-banner").textContent = "試験モード：1分＝1秒で進みます。記録は本番とは別の場所に保存されます。";
  }
  bindBath();
  bdb = await bathOpenDb();
  await bathLoad();
  renderBath();
}

bathMain();
