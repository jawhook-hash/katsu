/* 活 — 珈琲焙煎のページ（経過時間・2.5分ごとの温度・ハゼ・煎り止め・豆の量を記録する）
 *
 * app.js の小物（$・el・pad2・hhmm・dayKey・dateLabel・lsGet・lsSet・freeId・shareJson・page・TEST_SEC・PREFIX）と
 * bath.js の numOrNull を使う。記録は「活」「風呂」と別の IndexedDB（`${PREFIX}-roast`）に置く。
 *
 * このページだけはアプリ自身が音を出す（利用者の希望。活の「音を出さない」は活動中に音声を流すための決まり）。
 *   時報は NHK と同じ「ピッ・ピッ・ピッ・ポーン」。スタートの時点で 17.5分までの分を Web Audio に予約する
 *   （画面の処理が遅れても音の時刻はずれない）。開き直したときや画面に戻ったときは予約し直す。
 *   iPhone は画面が消えるとアプリが止まるので、焙煎中は画面を消さない（Wake Lock）。
 * ?test=10 の試験モードでは 2.5分の刻みを 10秒に縮める（記録は本番と別の保存場所）。
 */
"use strict";

const R_MARKS = 8;                          // 0・2.5・…・17.5分
const R_STEP = TEST_SEC > 0 ? 10 : 150;     // 刻みの秒数（本番 2.5分）
const R_HAZE_LAG = 3;                       // ハゼは押した時刻の3秒前を記録
const R_LABELS = [...Array(R_MARKS)].map((_, k) => `${k * 2.5}分`);
const R_STORE = "records";

/* ---------- 小物 ---------- */
/** 秒 → 「9:05」 */
const mmss = sec => (sec == null ? "—" : `${Math.floor(sec / 60)}:${pad2(Math.floor(sec % 60))}`);
/** 「9:05」または「9.5」（分）→ 秒。空なら null、読めなければ NaN */
function parseMmss(s) {
  s = (s || "").trim();
  if (!s) return null;
  const m = s.match(/^(\d+):(\d{1,2})$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return /^\d+(\.\d+)?$/.test(s) ? Math.round(Number(s) * 60) : NaN;
}
const yieldPct = r => (r.final && r.init && r.init - (r.defect || 0) > 0 ? (r.final / (r.init - (r.defect || 0))) * 100 : null);
const devInfo = r => (r.hz1 != null && r.end ? { sec: r.end - r.hz1, pct: ((r.end - r.hz1) / r.end) * 100 } : null);

/* ---------- 記録（IndexedDB） ---------- */
// 記録 = { id, start（ミリ秒）, init・defect・final（g）, temps[8]（℃・null可）, hz1・hz2・end（開始からの秒）, memo }
let rdb;
let rRecs = []; // 開始時刻の昇順

function rOpenDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${PREFIX}-roast`, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(R_STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function rDo(mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = rdb.transaction(R_STORE, mode);
    const req = fn(tx.objectStore(R_STORE));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}

async function rLoad() {
  rRecs = (await rDo("readonly", s => s.getAll())) || [];
  rRecs.sort((a, b) => a.start - b.start);
}
const rPut = list => rDo("readwrite", s => list.forEach(r => s.put(r)));
const rDelete = id => rDo("readwrite", s => s.delete(id));
/** start より前の直近の記録（なければ null） */
const rPrevOf = start => [...rRecs].reverse().find(r => r.start < start) || null;

/* ---------- 焙煎中の状態（入れるたびに保存し、開き直しても続ける） ---------- */
// rSession = { start, init, defect, temps[8], hz1, hz2, end, final, memo }。end が null なら焙煎中
let rSession = lsGet("roast.session", null);
const rSave = () => lsSet("roast.session", rSession);
const rElapsed = () => (Date.now() - rSession.start) / 1000;
const rRunning = () => rSession && rSession.end == null;

/* ---------- 音（Web Audio） ---------- */
let actx = null;
// 予約した音はすべてこの通り道を通す。取り消しは通り道ごと外す
// （iPhone の Safari では、stop を2回呼ぶ取り消しが効かず、中止しても時報が鳴り続けた）
let rBus = null;

function ensureAudio() {
  if (!actx) {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    // マナーモードでも鳴らす（対応している Safari だけ）
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch { /* 未対応 */ }
  }
  if (actx.state === "suspended") actx.resume();
}
const audioReady = () => actx && actx.state === "running";

function tone(at, freq, dur) {
  const o = actx.createOscillator(), g = actx.createGain();
  o.type = "sine";
  o.frequency.value = freq;
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(0.6, at + 0.01);
  g.gain.setValueAtTime(0.6, at + dur - 0.05);
  g.gain.linearRampToValueAtTime(0, at + dur);
  if (!rBus) {
    rBus = actx.createGain();
    rBus.connect(actx.destination);
  }
  o.connect(g).connect(rBus);
  o.start(at);
  o.stop(at + dur);
}

/** 「ピッ・ピッ・ピッ・ポーン」。ポーンが lead 秒後に来るように鳴らす（その時刻を過ぎた音は飛ばす） */
function timeSignal(lead) {
  const now = actx.currentTime;
  for (const i of [3, 2, 1]) if (lead - i > 0.05) tone(now + lead - i, 440, 0.12);
  if (lead > 0.05) tone(now + lead, 880, 1.2);
}

function cancelBeeps() {
  if (!rBus) return;
  rBus.disconnect();
  rBus = null;
}

/** 残りの時報（2.5分〜17.5分）をまとめて予約し直す */
function scheduleBeeps() {
  cancelBeeps();
  if (!rRunning() || !audioReady()) return;
  const el = rElapsed();
  for (let k = 1; k < R_MARKS; k++) timeSignal(k * R_STEP - el);
}

/* ---------- 画面を消さない（Wake Lock） ---------- */
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* 未対応・拒否 */ }
}

/** 焙煎中に画面に戻った・触れたとき：画面の固定と時報を立て直す */
function resumeRunning() {
  if (!rRunning()) return;
  keepAwake(true);
  if (!audioReady()) ensureAudio();
  // resume は非同期なので、少し待ってから予約し直す
  setTimeout(() => { scheduleBeeps(); $("r-audio-warn").hidden = audioReady(); }, 150);
}

/* ---------- 温度の表 ---------- */
/**
 * 温度の表を作り直す。temps は書き換えてよい配列（入力のたびに onChange を呼ぶ）。
 * prev は比べる記録（なければ null）。返り値の update() で上昇幅だけを描き直す
 */
function buildTempTable(tbl, temps, prev, onChange) {
  tbl.textContent = "";
  const head = el("tr");
  for (const h of ["時刻", "温度℃", "上昇", "前回"]) head.append(el("th", null, h));
  tbl.append(head);
  const rises = [];
  for (let k = 0; k < R_MARKS; k++) {
    const tr = el("tr");
    tr.dataset.k = k;
    const inp = el("input");
    inp.type = "number";
    inp.inputMode = "decimal";
    inp.step = "1";
    inp.value = temps[k] ?? "";
    inp.oninput = () => { temps[k] = numOrNull(inp.value); update(); onChange(); };
    const tdIn = el("td");
    tdIn.append(inp);
    const rise = el("td", "rise");
    rises.push(rise);
    const p = prev && prev.temps[k] != null ? String(prev.temps[k]) : "—";
    tr.append(el("td", "t", R_LABELS[k]), tdIn, rise, el("td", "prev", p));
    tbl.append(tr);
  }
  function update() {
    rises.forEach((td, k) => {
      const d = k > 0 && temps[k] != null && temps[k - 1] != null ? temps[k] - temps[k - 1] : null;
      td.textContent = d == null ? "" : `${d >= 0 ? "+" : ""}${Number(d.toFixed(1))}`;
    });
  }
  update();
  return update;
}

/** 今入れる行を目立たせる（いまの刻みが空ならその行、埋まっていれば次の行） */
function markNowRow() {
  const el0 = rElapsed();
  let k = Math.min(R_MARKS - 1, Math.floor(el0 / R_STEP));
  if (rSession.temps[k] != null && k < R_MARKS - 1 && el0 >= k * R_STEP) k++;
  for (const tr of $("r-table-run").querySelectorAll("tr[data-k]")) tr.classList.toggle("now", Number(tr.dataset.k) === k);
}

/* ---------- 曲線（SVG） ---------- */
const SVG_NS = "http://www.w3.org/2000/svg";
function svg(tag, attrs, text) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}

/** rec（と prev）の温度の折れ線。ハゼと煎り止めは縦線 */
function drawChart(box, rec, prev) {
  box.textContent = "";
  const all = [rec, prev].filter(Boolean);
  const vals = all.flatMap(r => r.temps.filter(v => v != null));
  if (!vals.length) { box.append(el("p", "hint", "温度の記録がありません。")); return; }
  const W = 320, H = 180, L = 34, R = 8, T = 10, B = 22;
  const tMax = Math.max((R_MARKS - 1) * R_STEP, ...all.map(r => r.end || 0)) * 1.03;
  let yMin = Math.min(...vals), yMax = Math.max(...vals);
  if (yMax - yMin < 20) { yMin -= 10; yMax += 10; }
  const x = s => L + (s / tMax) * (W - L - R);
  const y = v => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "r-svg" });
  s.append(svg("line", { x1: L, y1: H - B, x2: W - R, y2: H - B, class: "axis" }));
  s.append(svg("text", { x: L - 4, y: y(yMax) + 4, class: "lbl", "text-anchor": "end" }, String(Math.round(yMax))));
  s.append(svg("text", { x: L - 4, y: y(yMin) + 4, class: "lbl", "text-anchor": "end" }, String(Math.round(yMin))));
  for (let k = 0; k < R_MARKS; k += 2) {
    s.append(svg("text", { x: x(k * R_STEP), y: H - 6, class: "lbl", "text-anchor": "middle" }, R_LABELS[k]));
  }
  const line = (r, cls) => {
    const pts = r.temps.map((v, k) => (v == null ? null : `${x(k * R_STEP)},${y(v)}`)).filter(Boolean);
    if (pts.length) s.append(svg("polyline", { points: pts.join(" "), class: cls }));
    r.temps.forEach((v, k) => { if (v != null && cls === "cur") s.append(svg("circle", { cx: x(k * R_STEP), cy: y(v), r: 3, class: cls })); });
  };
  if (prev) line(prev, "prev");
  line(rec, "cur");
  // 縦線の名前は上・中・下にずらして、近くても重ならないようにする
  for (const [key, cls, name, ly] of [["hz1", "hz1", "1ハゼ", T + 9], ["hz2", "hz2", "2ハゼ", T + 21], ["end", "end", "止", H - B - 4]]) {
    if (rec[key] == null) continue;
    s.append(svg("line", { x1: x(rec[key]), y1: T, x2: x(rec[key]), y2: H - B, class: `vline ${cls}` }));
    s.append(svg("text", { x: x(rec[key]) + 2, y: ly, class: `lbl ${cls}` }, name));
  }
  box.append(s);
  if (prev) box.append(el("p", "hint", `点線は前回（${dateLabel(prev.start)}）`));
}

/** ハゼ・煎り止め・1ハゼ後の時間の要約（文字の配列） */
function summaryLines(r) {
  const lines = [`1ハゼ ${mmss(r.hz1)}　2ハゼ ${mmss(r.hz2)}　煎り止め ${mmss(r.end)}`];
  const d = devInfo(r);
  if (d) lines.push(`1ハゼから煎り止めまで ${mmss(d.sec)}（全体の ${d.pct.toFixed(1)}%）`);
  return lines;
}

/* ---------- 焙煎の流れ ---------- */
function showRoastPart(part) {
  for (const p of ["idle", "running", "done"]) $(`roast-${p}`).hidden = p !== part;
}

function rStart() {
  ensureAudio(); // スタートのタップで音を使えるようにする
  rSession = {
    start: Date.now(), init: numOrNull($("r-init").value), defect: numOrNull($("r-defect").value),
    temps: Array(R_MARKS).fill(null), hz1: null, hz2: null, end: null, final: null, memo: "",
  };
  rSave();
  keepAwake(true);
  setTimeout(scheduleBeeps, 150);
  renderRoast();
}

function rHaze(key) {
  const name = key === "hz1" ? "1ハゼ" : "2ハゼ";
  if (rSession[key] != null && !confirm(`${name}（${mmss(rSession[key])}）を記録し直しますか？`)) return;
  rSession[key] = Math.max(0, Math.round(rElapsed() - R_HAZE_LAG));
  rSave();
  renderHazeInfo();
}

function renderHazeInfo() {
  const box = $("r-haze-info");
  box.textContent = "";
  for (const [key, name] of [["hz1", "1ハゼ"], ["hz2", "2ハゼ"]]) {
    $(`r-${key}`).classList.toggle("on", rSession[key] != null);
    if (rSession[key] == null) continue;
    const x = el("button", "chip", `${name} ${mmss(rSession[key])} ✕`);
    x.type = "button";
    x.onclick = () => { if (confirm(`${name}の記録を取り消しますか？`)) { rSession[key] = null; rSave(); renderHazeInfo(); } };
    box.append(x);
  }
}

function rEnd() {
  if (!confirm("煎り止めにしますか？")) return;
  rSession.end = Math.round(rElapsed());
  rSave();
  cancelBeeps();
  keepAwake(false);
  renderRoast();
}

function rStop() {
  cancelBeeps();
  keepAwake(false);
  rSession = null;
  rSave();
  $("r-init").value = $("r-defect").value = "";
  renderRoast();
}

/** 焙煎おわりの画面の入力を rSession に写す */
function readDone() {
  rSession.init = numOrNull($("r-d-init").value);
  rSession.defect = numOrNull($("r-d-defect").value);
  rSession.final = numOrNull($("r-d-final").value);
  rSession.memo = $("r-memo").value;
  rSave();
}

function renderYield() {
  const y = yieldPct(rSession);
  $("r-yield").textContent = y == null ? "歩留まり：当初と仕上を入れると出ます" : `歩留まり ${y.toFixed(1)}%（仕上 ÷（当初 − 不良））`;
}

async function rSaveRecord() {
  readDone();
  const s = rSession;
  await rPut([{
    id: freeId(rRecs, s.start), start: s.start, init: s.init, defect: s.defect, final: s.final,
    temps: s.temps, hz1: s.hz1, hz2: s.hz2, end: s.end, memo: s.memo.trim(),
  }]);
  await rLoad();
  rStop();
}

function renderRunningTick() {
  const e = rElapsed();
  $("r-elapsed").textContent = mmss(e);
  const k = Math.floor(e / R_STEP) + 1;
  const hasNext = k < R_MARKS;
  $("r-left").textContent = hasNext ? `あと ${mmss(Math.ceil(k * R_STEP - e))}` : "";
  $("r-next").textContent = hasNext
    ? `次は ${R_LABELS[k]}`
    : `${R_LABELS[R_MARKS - 1]}を過ぎました（時報なし）`;
  markNowRow();
}

/* ---------- 記録の一覧 ---------- */
let rShowAll = false;
const R_LIST_N = 20;

function renderRoastList() {
  const desc = [...rRecs].reverse();
  const shown = rShowAll ? desc : desc.slice(0, R_LIST_N);
  const box = $("r-list");
  if (!shown.length) { box.replaceChildren(el("p", "hint", "まだ記録がありません。")); $("r-more").hidden = true; return; }
  const ul = el("ul", "rec-list");
  for (const r of shown) {
    const li = el("li", "roast-rec");
    const y = yieldPct(r), d = devInfo(r);
    const beans = r.init ? `${r.init}g${r.final ? `→${r.final}g` : ""}${y != null ? `（${y.toFixed(1)}%）` : ""}` : "";
    li.append(el("div", "rec-top", `${dateLabel(r.start)} ${hhmm(r.start)}　${beans}`));
    li.append(el("div", "rec-text", `1ハゼ ${mmss(r.hz1)}・煎り止め ${mmss(r.end)}${d ? `（1ハゼ後 ${d.pct.toFixed(0)}%）` : ""}`));
    if (r.memo) li.append(el("div", "rec-text memo", r.memo));
    li.onclick = () => openRoastEditor(r);
    ul.append(li);
  }
  box.replaceChildren(ul);
  $("r-more").hidden = rShowAll || desc.length <= R_LIST_N;
  $("r-more").textContent = `もっと見る（全${desc.length}件）`;
}

/* ---------- 記録の編集 ---------- */
function openRoastEditor(rec) {
  const dlg = $("dlg-roast");
  const temps = [...rec.temps];
  $("re-date").value = dayKey(rec.start);
  $("re-time").value = `${pad2(new Date(rec.start).getHours())}:${pad2(new Date(rec.start).getMinutes())}`;
  for (const k of ["init", "defect", "final"]) $(`re-${k}`).value = rec[k] ?? "";
  for (const k of ["hz1", "hz2", "end"]) $(`re-${k}`).value = rec[k] == null ? "" : mmss(rec[k]);
  $("re-memo").value = rec.memo || "";
  const grid = $("re-temps");
  grid.textContent = "";
  temps.forEach((v, k) => {
    const inp = el("input");
    inp.type = "number";
    inp.inputMode = "decimal";
    inp.value = v ?? "";
    inp.oninput = () => { temps[k] = numOrNull(inp.value); };
    const lab = el("label", null, R_LABELS[k]);
    lab.append(inp);
    grid.append(lab);
  });

  dlg.onclose = async () => {
    if (dlg.returnValue === "save") {
      const times = {};
      for (const k of ["hz1", "hz2", "end"]) {
        times[k] = parseMmss($(`re-${k}`).value);
        if (Number.isNaN(times[k])) { alert(`時刻の書き方が読めません：${$(`re-${k}`).value}（例 9:30）`); return; }
      }
      const [y, mo, d] = $("re-date").value.split("-").map(Number);
      const [h, mi] = $("re-time").value.split(":").map(Number);
      const start = new Date(y, mo - 1, d, h, mi).getTime();
      await rPut([{
        ...rec, start, temps, ...times, memo: $("re-memo").value.trim(),
        init: numOrNull($("re-init").value), defect: numOrNull($("re-defect").value), final: numOrNull($("re-final").value),
      }]);
    } else if (dlg.returnValue === "delete") {
      if (!confirm("この記録を削除しますか？")) return;
      await rDelete(rec.id);
    } else return;
    await rLoad();
    renderRoast();
  };
  dlg.returnValue = "";
  dlg.showModal();
}

/* ---------- 控え（JSON） ---------- */
const rExport = () => shareJson({ app: "katsu-roast", version: 1, records: rRecs }, `katsu_roast_${dayKey(Date.now())}.json`);

async function rImportJson(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== "katsu-roast" || !Array.isArray(data.records)) throw new Error("形式が違います（焙煎の控えではありません）");
    const have = new Set(rRecs.map(r => r.id));
    const add = data.records.filter(r => !have.has(r.id));
    await rPut(add);
    await rLoad();
    alert(`${add.length}件を読み込みました（重複 ${data.records.length - add.length}件は飛ばしました）。`);
    renderRoast();
  } catch (e) {
    alert(`読み込めませんでした：${e.message}`);
  }
}

/* ---------- 画面 ---------- */
let rBuiltFor = null; // 表を作った rSession.start（同じ焙煎の間は作り直さない。入力中の欄を壊さないため）

function renderRoast() {
  if (page !== "roast") return;
  renderRoastList();
  if (!rSession) { rBuiltFor = null; showRoastPart("idle"); return; }
  const prev = rPrevOf(rSession.start);
  if (rRunning()) {
    showRoastPart("running");
    if (rBuiltFor !== `run${rSession.start}`) {
      buildTempTable($("r-table-run"), rSession.temps, prev, () => { rSave(); markNowRow(); });
      rBuiltFor = `run${rSession.start}`;
    }
    renderHazeInfo();
    renderRunningTick();
    $("r-audio-warn").hidden = audioReady();
    return;
  }
  showRoastPart("done");
  if (rBuiltFor !== `done${rSession.start}`) {
    const redraw = () => drawChart($("r-chart"), rSession, prev);
    buildTempTable($("r-table-done"), rSession.temps, prev, () => { rSave(); redraw(); });
    $("r-d-init").value = rSession.init ?? "";
    $("r-d-defect").value = rSession.defect ?? "";
    $("r-d-final").value = rSession.final ?? "";
    $("r-memo").value = rSession.memo || "";
    redraw();
    rBuiltFor = `done${rSession.start}`;
  }
  const lines = summaryLines(rSession);
  if (prev) lines.push(`前回 ${summaryLines(prev)[0]}`);
  $("r-done-sum").replaceChildren(...lines.map(l => el("p", "sub", l)));
  renderYield();
}

function bindRoast() {
  $("r-start").onclick = rStart;
  $("r-test-sound").onclick = () => { ensureAudio(); setTimeout(() => timeSignal(3.2), 150); };
  for (const b of document.querySelectorAll(".haze-btn")) b.onclick = () => rHaze(b.dataset.hz);
  $("r-end").onclick = rEnd;
  $("r-abort").onclick = () => { if (confirm("焙煎の計測を中止しますか？ 記録はされません。")) rStop(); };
  for (const id of ["r-d-init", "r-d-defect", "r-d-final"]) $(id).oninput = () => { readDone(); renderYield(); };
  $("r-memo").oninput = readDone;
  $("r-save").onclick = rSaveRecord;
  $("r-discard").onclick = () => { if (confirm("この焙煎を記録せずに捨てますか？")) rStop(); };
  $("r-more").onclick = () => { rShowAll = true; renderRoastList(); };
  $("r-export").onclick = rExport;
  $("r-import").onchange = e => { if (e.target.files[0]) rImportJson(e.target.files[0]); e.target.value = ""; };
  // 画面に戻ったとき・触れたときに、画面の固定と時報を立て直す（開き直した直後は、触れるまで音を出せない）
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") resumeRunning(); });
  document.addEventListener("pointerdown", () => { if (rRunning() && !audioReady()) resumeRunning(); });
  setInterval(() => { if (page === "roast" && rRunning()) renderRunningTick(); }, 250);
}

async function roastMain() {
  if (TEST_SEC) {
    $("roast-banner").hidden = false;
    $("roast-banner").textContent = `試験モード：2.5分の刻みを ${R_STEP}秒に縮めます。記録は本番とは別の場所に保存されます。`;
  }
  bindRoast();
  rdb = await rOpenDb();
  await rLoad();
  if (rRunning()) keepAwake(true);
  renderRoast();
}

roastMain();
