/* ============================================================
H&Kグループ 給与アプリ（管理者専用・会社全体）
- 株式会社H&Kグループの給与計算専用アプリ。スタッフ用アプリとは
  完全に別のアプリとして独立している。
- データ連携：勤怠・シフト・スタッフ・月売上はスタッフ用アプリと
  同じ Supabase プロジェクトを読み書きする（同じアカウントで
  ログイン）。給与計算（computePayroll）はスタッフ用アプリと
  同一方式。計算方式を変えるときは両方のアプリをそろえて直すこと。
- 使えるのは role='admin'（神坂春貴）だけ。
接続情報は config.js。Supabase 未設定 or デモ指定時はデモモード。
============================================================ */
(function () {
"use strict";
const CFG = window.APP_CONFIG;
// config.js の読み込みに失敗すると APP_CONFIG が無く、このままでは
// 真っ白な画面になるだけなので、理由が分かるエラー文を表示して止める。
if (!CFG || !CFG.PAYROLL) {
document.body.innerHTML = `<div style="max-width:560px;margin:60px auto;padding:24px;font-family:sans-serif;line-height:1.8">
<h1 style="font-size:1.2rem">設定ファイルを読み込めませんでした</h1>
<p>アプリの設定（config.js）の読み込みに失敗しました。通信状態を確認して、ページを再読み込みしてください。再読み込みしても直らない場合は、アプリの再インストールが必要です。</p>
</div>`;
throw new Error("APP_CONFIG (config.js) が読み込めませんでした");
}
const PR = CFG.PAYROLL;
const DOW = ["日", "月", "火", "水", "木", "金", "土"];
const BAND = {
lunch: { label: "ランチ", time: "11:00–15:00", start: "11:00", end: "15:00"},
dinner: { label: "ディナー", time: "18:00–22:00", start: "18:00", end: "22:00"},
late: { label: "深夜", time: "22:00–27:00", start: "22:00", end: "27:00"}
};

// ---------- モード判定 ----------
// デモ用フラグ・デモDB・デモセッションの保存キーはスタッフ用アプリと
// 共通（同じ端末・同じドメインではデモデータもそのまま共有される）。
const forceDemo = localStorage.getItem("hk_payroll_force_demo") === "1";
const hasSupabase =!!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
const DEMO = forceDemo ||!hasSupabase;
// supabase-js（CDN）の読み込みに失敗すると window.supabase が無く、
// createClient で落ちて真っ白な画面になるだけなので、config.js 失敗時と
// 同様に理由が分かるエラー文を表示して止める。
if (!DEMO && (!window.supabase || typeof window.supabase.createClient!== "function")) {
document.body.innerHTML = `<div style="max-width:560px;margin:60px auto;padding:24px;font-family:sans-serif;line-height:1.8">
<h1 style="font-size:1.2rem">通信用ライブラリを読み込めませんでした</h1>
<p>アプリの通信用ライブラリ（supabase-js）の読み込みに失敗しました。通信状態を確認して、ページを再読み込みしてください。再読み込みしても直らない場合は、アプリの再インストールが必要です。</p>
</div>`;
throw new Error("supabase-js (window.supabase) が読み込めませんでした");
}
// supabase-js の標準ストレージキーを使うため、createClient に
// 独自の storageKey は指定しない。これによりスタッフ用アプリと
// 同じドメインではログインセッションがそのまま引き継がれる。
const sb =!DEMO? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY): null;

// ---------- ユーティリティ ----------
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtYen = (n) => "¥" + Math.round(n).toLocaleString("ja-JP");
const fmtHM = (min) => { const t = Math.round(min); return `${Math.floor(t / 60)}時間${pad(t % 60)}分`; };
// 保険料の端数処理（50銭以下は切り捨て、50銭超は切り上げ。所得税には使わない）
const insRound = (x) => { const f = Math.floor(x); return (x - f) > 0.5 ? f + 1 : f; };
const esc = (s) => String(s?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
function toast(msg) {
const t = $("toast"); t.textContent = msg; t.classList.add("show");
setTimeout(() => t.classList.remove("show"), 2600);
}
const uid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

// ============================================================
// デモデータ（スタッフ用アプリの app.js からそのまま移植）
// ============================================================
const ROSTER = [
// name, short(苗字), role, canCook, wage, その他手当まわりのサンプル値
["神坂春貴", "神坂", "admin", true, 0],
["柳村奎弥", "柳村", "subadmin", true, 1300],
["沼口健太郎", "沼口", "staff", true, 1085],
["山口直也", "山口", "staff", true, 1085],
["黒木一真", "黒木", "staff", true, 1100],
["妹尾里佳", "妹尾", "staff", false, 1085],
["神坂凛", "神坂", "staff", false, 1085],
["島本蒼", "島本", "staff", false, 1085],
["阿久井真奈美", "阿久井", "staff", false, 1400],
["吉村汐織", "吉村", "staff", false, 1085],
["矢野恵", "矢野", "staff", false, 1085],
["福島妙子", "福島", "staff", false, 1085],
["打刻用iPad", "iPad", "kiosk", false, 0]
];
// 社員（月給制）の固定給サンプル。柳村奎弥（マネージャー）・島本蒼（BAR OK ROCK店長）。
// ★ここの金額はデモ用のダミー値。本番計算のデフォルトとしては使われておらず
// （参照は seedDemo のみ）、本番の金額は staff テーブルの値を使う。
// 実額をここに書かないこと。drink はドリンクバックのサンプル値。
const SALARY = {
"柳村奎弥": { base: 200000, position: 20000, night: 30000, deemed: 20000, transport: 0, drink: 10000, si: false},
"島本蒼": { base: 200000, position: 20000, night: 30000, deemed: 20000, transport: 10000, drink: 5000, si: true}
};
function seedDemo() {
const staff = ROSTER.map((r, i) => ({
id: "demo-" + (i + 1), name: r[0], short: r[1], role: r[2], can_cook: r[3],
hourly_wage: r[4] || PR.defaultHourlyWage,
night_included: r[0] === "阿久井真奈美", // 阿久井は時給に深夜手当込み
quota_wage: (r[0] === "山口直也" || r[0] === "沼口健太郎")? 1600: null, // ノルマ達成時の時給（ダミー値）
quota_threshold: (r[0] === "山口直也" || r[0] === "沼口健太郎")? 3000000: null,
cross_allowance: (r[0] === "柳村奎弥" || r[0] === "島本蒼")? 3000: null, // 辛麺屋出勤手当（1日あたり、所定時間外賃金として支給）
pay_type: SALARY[r[0]]? "salary": "hourly", // 給与形態（社員は月給制）
base_salary: SALARY[r[0]]? SALARY[r[0]].base: 0, // 月給制の基本給
fixed_night_allowance: SALARY[r[0]]? SALARY[r[0]].night: 0, // 月給制の深夜手当（固定額）
social_insurance: SALARY[r[0]]? SALARY[r[0]].si: null, // 月給制の社保加入（柳村=false / 島本=true）
position_allowance: SALARY[r[0]]? SALARY[r[0]].position: (r[2] === "subadmin"? 10000: 0), // 役職手当
deemed_overtime: SALARY[r[0]]? SALARY[r[0]].deemed: 0, // みなし残業
transport_allowance: SALARY[r[0]]? SALARY[r[0]].transport: 0, // 交通費
drink_back: SALARY[r[0]]? SALARY[r[0]].drink: 0, // ドリンクバック（月次入力のサンプル値）
other_allowances: [], social_insurance_enrolled: r[2]!== "staff",
dependents: 0, resident_tax: 0, advance_payment: 0,
shop_name: "辛麺屋 物語 中町本店", active: true, sort_order: i + 1
}));
const db = { staff, attendance: [], shift_requests: [], shifts: [], work_requests: [], notifications: [], monthly_sales: []};
// 今月の確定シフト（サンプルパターン）
const now = new Date();
// 月売上のサンプル（ノルマ判定用）：今月はノルマ未達ペース、先月は達成
db.monthly_sales = [
{ month: fmtDate(new Date(now.getFullYear(), now.getMonth(), 1)), sales: 2860000 },
{ month: fmtDate(new Date(now.getFullYear(), now.getMonth() - 1, 1)), sales: 3120000 }
];
const gen = (y, m) => {
const days = new Date(y, m + 1, 0).getDate();
const byName = (n) => staff.find((s) => s.name === n).id;
for (let d = 1; d <= days; d++) {
const date = new Date(y, m, d), dow = date.getDay(), ds = fmtDate(date);
if (dow === 2) continue;
const add = (n, band, s, e) => db.shifts.push({ id: uid(), staff_id: byName(n), date: ds, band, start_time: s || null, end_time: e || null});
if (dow!== 0) { add(dow === 6? "神坂春貴": "黒木一真", "lunch"); add("妹尾里佳", "lunch");}
if (dow === 3) add("神坂春貴", "dinner", "18:00", "21:30"); else add("柳村奎弥", "dinner");
add("神坂凛", "dinner");
add(dow === 5 || dow === 6? "山口直也": "沼口健太郎", "late");
if (dow === 1 || dow === 3) add("福島妙子", "late");
if (dow >= 4 || dow === 0) add("矢野恵", "late");
if (dow === 5 || dow === 6) add("吉村汐織", "late");
}
};
gen(now.getFullYear(), now.getMonth());
gen(now.getFullYear(), now.getMonth() + 1 > 11? 0: now.getMonth() + 1);
// シフト希望のサンプル（管理者の「提出状況」画面の確認用）：
const reqGen = (y, m) => {
const days = new Date(y, m + 1, 0).getDate();
const byName = (n) => staff.find((s) => s.name === n).id;
const addR = (n, d, band) => db.shift_requests.push({
id: uid(), staff_id: byName(n), date: fmtDate(new Date(y, m, d)), band,
status: "pending", created_at: new Date().toISOString()});
for (let d = 1; d <= days; d++) {
const dow = new Date(y, m, d).getDay();
if (dow === 2) continue; // 火曜定休
if (dow!== 0) addR("妹尾里佳", d, "lunch");
if (dow === 1 || dow === 3 || dow === 5) addR("黒木一真", d, "lunch");
if (dow === 5 || dow === 6) { addR("山口直也", d, "late"); addR("吉村汐織", d, "dinner"); addR("吉村汐織", d, "late");}
if (dow === 4 || dow === 5 || dow === 6 || dow === 0) addR("矢野恵", d, "late");
if (dow === 1 || dow === 3) addR("福島妙子", d, "late");
}
};
reqGen(now.getFullYear(), now.getMonth());
const nextM = new Date(now.getFullYear(), now.getMonth() + 1, 1);
reqGen(nextM.getFullYear(), nextM.getMonth());
// 先月分も生成する：辛麺屋出勤手当は確定シフトの日数で数えるため、
// 先月の給与明細プレビューでも手当が付くように（打刻からは数えない）
const prevGen = new Date(now.getFullYear(), now.getMonth() - 1, 1);
gen(prevGen.getFullYear(), prevGen.getMonth());
// 先月の勤怠サンプル（給与明細の見え方確認用）：数名分だけ軽く生成
const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
staff.forEach((s) => {
if (s.role === "kiosk") return; // 打刻用iPadは勤怠サンプルを作らない
for (let d = 1; d <= 20; d++) {
const date = new Date(prev.getFullYear(), prev.getMonth(), d);
if (date.getDay() === 2 || (d + s.sort_order) % 3 === 0) continue;
const inn = new Date(date); inn.setHours(18, 0, 0, 0);
const out = new Date(date); out.setHours(23, 30, 0, 0);
db.attendance.push({
id: uid(), staff_id: s.id, date: fmtDate(date),
clock_in: inn.toISOString(), clock_out: out.toISOString(),
breaks: [{ start: new Date(date.setHours(20, 0)).toISOString(), end: new Date(date.setHours(20, 30)).toISOString()}]
});
}
});
localStorage.setItem("hk_payroll_demo_db", JSON.stringify(db));
return db;
}
function loadDemo() {
try {
const raw = localStorage.getItem("hk_payroll_demo_db");
if (raw) return JSON.parse(raw);
} catch (e) { /* ignore */}
return seedDemo();
}
let demoDB = DEMO? loadDemo(): null;
const saveDemo = () => { if (DEMO) localStorage.setItem("hk_payroll_demo_db", JSON.stringify(demoDB));};

// ============================================================
// データ層（demo / supabase の2実装）
// 給与計算に必要な読み取りと、月売上・調整項目の書き込みだけを持つ。
// 読み取り系はスタッフ用アプリの DB と同じ実装。
// ============================================================
const DB = {
lastReadError: null, // 読み取り失敗の記録（描画側で一度だけ知らせてクリアする）
async listStaff() {
if (DEMO) return demoDB.staff.filter((s) => s.active);
const { data, error } = await sb.from("staff").select("*").eq("active", true).order("sort_order");
if (error) DB.lastReadError = error;
return data || [];
},
async staffByAuthUser(userId) {
const { data, error } = await sb.from("staff").select("*").eq("auth_user_id", userId).single();
// 「行がない」(PGRST116) は未登録ユーザーの通常経路なので読み取り失敗に数えない
if (error && error.code!== "PGRST116") DB.lastReadError = error;
return data;
},
async myAttendanceMonth(staffId, y, m) {
const from = fmtDate(new Date(y, m, 1)), to = fmtDate(new Date(y, m + 1, 0));
if (DEMO) return demoDB.attendance.filter((a) => a.staff_id === staffId && a.date >= from && a.date <= to);
const { data, error } = await sb.from("attendance").select("*").eq("staff_id", staffId).gte("date", from).lte("date", to);
if (error) DB.lastReadError = error;
return data || [];
},
async listShifts(y, m) {
const from = fmtDate(new Date(y, m, 1)), to = fmtDate(new Date(y, m + 1, 0));
if (DEMO) return demoDB.shifts.filter((s) => s.date >= from && s.date <= to);
const { data, error } = await sb.from("shifts").select("*").gte("date", from).lte("date", to);
if (error) DB.lastReadError = error;
return data || [];
},
async myRequests(staffId, y, m) {
// シフト希望（概算表示で確定シフトが無い月の暫定計算に使う。スタッフ用アプリの DB と同じ実装）
const from = fmtDate(new Date(y, m, 1)), to = fmtDate(new Date(y, m + 1, 0));
if (DEMO) return (demoDB.shift_requests || []).filter((r) => r.staff_id === staffId && r.date >= from && r.date <= to);
const { data, error } = await sb.from("shift_requests").select("*").eq("staff_id", staffId).gte("date", from).lte("date", to);
if (error) DB.lastReadError = error;
return data || [];
},
async getMonthlySales(y, m) {
// 月売上（ノルマ判定用）。未登録の月は null を返す
const monthStr = `${y}-${pad(m + 1)}-01`;
if (DEMO) {
const r = (demoDB.monthly_sales || []).find((x) => x.month === monthStr);
return r? r.sales: null;
}
const { data, error } = await sb.from("monthly_sales").select("sales").eq("month", monthStr).maybeSingle();
if (error) DB.lastReadError = error;
return data? data.sales: null;
},
async listPendingImports() {
const { data, error } = await sb.from("profile_imports").select("*").eq("used", false).order("created_at", { ascending: false });
if (error) DB.lastReadError = error;
return data || [];
},
async markImportUsed(id) {
const { error } = await sb.from("profile_imports").update({ used: true }).eq("id", id);
return error || null;
},
async getStaffPrivate(staffId) {
// 失敗時は { data: null, error } を返す（呼び出し側で null 上書きによる消去を防ぐため）
const { data, error } = await sb.from("staff_private").select("*").eq("staff_id", staffId).maybeSingle();
if (error) { DB.lastReadError = error; return { data: null, error }; }
return { data: data || null, error: null };
},
async upsertStaffPrivate(staffId, myNumber) {
const { error } = await sb.from("staff_private").upsert({ staff_id: staffId, my_number: myNumber, updated_at: new Date().toISOString() }, { onConflict: "staff_id" });
return error || null;
},
async listAllStaff() {
if (DEMO) return demoDB.staff.slice();
const { data, error } = await sb.from("staff").select("*").order("sort_order");
if (error) DB.lastReadError = error;
return data || [];
},
async updateStaff(id, fields) {
if (DEMO) { const s = demoDB.staff.find((x) => x.id === id); if (s) Object.assign(s, fields); saveDemo(); return null; }
const { error } = await sb.from("staff").update(fields).eq("id", id);
return error || null;
},
async insertPayrollHistory(row) {
const { error } = await sb.from("payroll_history").insert(row);
return error || null;
},
async updatePayrollHistory(id, row) {
const { error } = await sb.from("payroll_history").update(row).eq("id", id);
return error || null;
},
async listPayrollHistoryAll() {
const { data, error } = await sb.from("payroll_history").select("*").order("month", { ascending: false }).order("name");
if (error) DB.lastReadError = error;
return data || [];
},
async deletePayrollHistory(id) {
const { error } = await sb.from("payroll_history").delete().eq("id", id);
return error || null;
},
async listPayrollHistory(y, m) {
// 過去の給与実績（以前の給料アプリから取り込んだ確定値）。payroll_history テーブル
if (DEMO) return [];
const monthStr = `${y}-${pad(m + 1)}-01`;
const { data, error } = await sb.from("payroll_history").select("*").eq("month", monthStr).order("net", { ascending: false });
if (error) DB.lastReadError = error;
return data || [];
},
async setMonthlySales(y, m, sales) {
// 月売上の登録・更新（ノルマ判定の元データ）
const monthStr = `${y}-${pad(m + 1)}-01`;
if (DEMO) {
demoDB.monthly_sales = demoDB.monthly_sales || [];
const r = demoDB.monthly_sales.find((x) => x.month === monthStr);
if (r) r.sales = sales; else demoDB.monthly_sales.push({ month: monthStr, sales });
saveDemo(); return null;
}
const { error } = await sb.from("monthly_sales").upsert(
{ month: monthStr, sales, updated_at: new Date().toISOString() },
{ onConflict: "month" });
return error;
},
async updateStaffFields(staffId, fields) {
// 手入力の調整項目の保存先は、スタッフ用アプリと同じ staff テーブル。
// ドリンクバック等の月次で変わる入力も、現行方式では staff の現在値
// （drink_back / other_allowances / resident_tax / advance_payment）を
// 書き換える。本番は RLS の staff_write_admin（管理者のみ）で許可される。
if (DEMO) {
const s = demoDB.staff.find((x) => x.id === staffId);
if (s) Object.assign(s, fields);
saveDemo(); return null;
}
const { error } = await sb.from("staff").update(fields).eq("id", staffId);
return error;
}
};

// 読み取り失敗が記録されていたら一度だけ知らせてクリアする
function notifyReadError() {
if (!DB.lastReadError) return;
DB.lastReadError = null;
toast("データの読み取りに失敗しました。表示が不完全な可能性があります");
}

// ============================================================
// 給与計算（スタッフ用アプリの app.js からそのまま移植）
// ============================================================
function segmentsOf(rec) {
if (!rec.clock_in ||!rec.clock_out) return [];
let segs = [[new Date(rec.clock_in), new Date(rec.clock_out)]];
(rec.breaks || []).forEach((b) => {
if (!b.start) return;
const bs = new Date(b.start), be = b.end? new Date(b.end): new Date(rec.clock_out);
const next = [];
segs.forEach(([s, e]) => {
if (be <= s || bs >= e) { next.push([s, e]); return;}
if (bs > s) next.push([s, bs]);
if (be < e) next.push([be, e]);
});
segs = next;
});
return segs;
}
function overlapMin(s, e, ws, we) {
const a = Math.max(s.getTime(), ws.getTime()), b = Math.min(e.getTime(), we.getTime());
return Math.max(0, (b - a) / 60000);
}
function nightMinutes(segs) {
let total = 0;
segs.forEach(([s, e]) => {
for (let d = -1; d <= 1; d++) {
const base = new Date(s.getFullYear(), s.getMonth(), s.getDate() + d);
const w1s = new Date(base); w1s.setHours(22, 0, 0, 0);
const w1e = new Date(base); w1e.setDate(w1e.getDate() + 1); w1e.setHours(5, 0, 0, 0);
total += overlapMin(s, e, w1s, w1e);
}
});
return total;
}
// 週40時間超の週帰属は「暦日の0時で分割」する（2026-12-04 神坂さん決定、
// スタッフ用アプリと同仕様）：労働区間を暦日の0時で割り、0時前の分は
// その暦日、0時後の分は翌暦日の属する週に数える。月の帰属は従来どおり
// レコードの date（営業日）基準、日次OT（1日8時間超）も営業日単位のまま、
// 深夜割増の計算には影響しない。
// portionsOfSegments：労働区間（segmentsOf の結果）を暦日ごとに分割した
// 区間リスト { biz: 営業日, date: 暦日, mins, ord: 並び順キー } を返す。
function portionsOfSegments(segs, bizDate) {
const out = [];
segs.forEach(([s, e]) => {
let cur = new Date(s.getTime());
while (cur < e) {
const midnight = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
const end = e < midnight? e: midnight;
out.push({ biz: bizDate, date: fmtDate(cur), mins: (end - cur) / 60000, ord: cur.getTime() });
cur = end;
}
});
return out;
}
// buildWeekEntries：暦日分割済みの区間リストから、週集計用の日別エントリ
// { date: 暦日, work, dayOt, inMonth } を作る。日次OTは営業日単位で確定して
// いるため、週集計での二重取りを防ぐ目的で、営業日の時系列の最後の
// dayOt 分に日次OTを割り当てて各暦日のエントリに持たせる（週集計は
// 従来どおり (work - dayOt) の累計が 2400分を超えた分を週OTとする）。
function buildWeekEntries(portions, dayOtByBiz, inMonth) {
const byBiz = new Map();
portions.forEach((p) => {
if (!byBiz.has(p.biz)) byBiz.set(p.biz, []);
byBiz.get(p.biz).push(p);
});
const out = [];
byBiz.forEach((arr, biz) => {
arr.sort((a, b) => (a.date < b.date? -1: a.date > b.date? 1: a.ord - b.ord));
let otLeft = dayOtByBiz.get(biz) || 0;
for (let i = arr.length - 1; i >= 0 && otLeft > 0; i--) {
const take = Math.min(arr[i].mins, otLeft);
arr[i].ot = take;
otLeft -= take;
}
const byDate = new Map();
arr.forEach((p) => {
let ent = byDate.get(p.date);
if (!ent) { ent = { date: p.date, work: 0, dayOt: 0, inMonth, _ord: p.ord }; byDate.set(p.date, ent); }
ent.work += p.mins;
ent.dayOt += p.ot || 0;
});
out.push(...byDate.values());
});
return out;
}
// portionsOfShift：概算用。シフトの開始・終了（営業日の0時からの分、
// 終了は27:00=1620のような24時超表記あり）を暦日の0時で分割した
// 区間リストを返す（portionsOfSegments と同じ形式）。
function portionsOfShift(date, st, en) {
if (en <= 1440) return [{ biz: date, date, mins: en - st, ord: st }];
const out = [];
if (st < 1440) out.push({ biz: date, date, mins: 1440 - st, ord: st });
const nx = new Date(date + "T00:00:00"); nx.setDate(nx.getDate() + 1);
out.push({ biz: date, date: fmtDate(nx), mins: en - Math.max(st, 1440), ord: 0 });
return out;
}
// 対象月（y, m は m=0始まり）分の給与の支給日（翌月15日）の年月を返す。
// 所得税の税制改正は「支給日」ベースで切り替わるため、計算にはこちらを使う。
function payDateOf(y, m) {
return m === 11? [y + 1, 0]: [y, m + 1];
}
// 所得税の計算（国税庁「月額表の甲欄を適用する給与等に対する税額の
// 電算機計算の特例」・財務省告示の月額換算表そのまま）
// その月の社会保険料等控除後の給与等の金額Aから、給与所得控除（第1表）・
// 扶養控除等（第2表：31,667円×人数）・基礎控除（第3表）を引いた
// 課税給与所得金額Bに、第4表の税率（復興特別所得税込み：5.105%等）を
// 適用し、10円未満を四捨五入する。課税所得が0以下なら所得税は0。
// 出典：国税庁「令和8年分 源泉徴収税額表」電算機計算の特例
//   https://www.nta.go.jp/publication/pamph/gensen/zeigakuhyo2026/data/denshi_01.pdf
//   令和8年分（支給2026年1月〜12月）：給与所得控除 最低54,167円/月
//     （A≦158,333円）、基礎控除 48,334円/月
//   令和9年分（支給2027年1月以降）：給与所得控除 最低57,500円/月
//     （A≦169,444円）、基礎控除 51,667円/月
//   令和7年分まで（支給2025年12月まで）：給与所得控除 最低45,834円/月
//     （A≦135,416円、40%帯あり）、基礎控除 40,000円/月
// 税額表（月額表）とは区分の中間値で計算する分だけ数十円ずれることが
// あり、差は年末調整で精算される（国税庁の注記どおり）。
// payYear/payMonth は支給日の年・月（0始まり）。未指定時は令和7年分で計算する。
function estimateIncomeTax(gross, socialAndEmp, dependents, payYear, payMonth) {
const A = Math.max(0, gross - socialAndEmp);
const payKey = payYear == null? 0: payYear * 100 + (payMonth + 1);
let salaryDeduction, basicDeduction;
if (payKey >= 202701) {
// 令和9年分
if (A <= 169444) salaryDeduction = 57500;
else if (A <= 299999) salaryDeduction = Math.ceil(A * 0.3 + 6667);
else if (A <= 549999) salaryDeduction = Math.ceil(A * 0.2 + 36667);
else if (A <= 708330) salaryDeduction = Math.ceil(A * 0.1 + 91667);
else salaryDeduction = 162500;
basicDeduction = A <= 2120833? 51667: A <= 2162499? 40000: A <= 2204166? 26667: A <= 2245833? 13334: 0;
} else if (payKey >= 202601) {
// 令和8年分
if (A <= 158333) salaryDeduction = 54167;
else if (A <= 299999) salaryDeduction = Math.ceil(A * 0.3 + 6667);
else if (A <= 549999) salaryDeduction = Math.ceil(A * 0.2 + 36667);
else if (A <= 708330) salaryDeduction = Math.ceil(A * 0.1 + 91667);
else salaryDeduction = 162500;
basicDeduction = A <= 2120833? 48334: A <= 2162499? 40000: A <= 2204166? 26667: A <= 2245833? 13334: 0;
} else {
// 令和7年分まで
if (A <= 135416) salaryDeduction = 45834;
else if (A <= 149999) salaryDeduction = Math.ceil(A * 0.4 - 8333);
else if (A <= 299999) salaryDeduction = Math.ceil(A * 0.3 + 6667);
else if (A <= 549999) salaryDeduction = Math.ceil(A * 0.2 + 36667);
else if (A <= 708330) salaryDeduction = Math.ceil(A * 0.1 + 91667);
else salaryDeduction = 162500;
basicDeduction = A <= 2162499? 40000: A <= 2204166? 26667: A <= 2245833? 13334: 0;
}
const B = A - salaryDeduction - basicDeduction - 31667 * (dependents || 0);
if (B <= 0) return 0;
const brackets = [
[162500, 0.05105, 0], [275000, 0.10210, 8296], [579166, 0.20420, 36374],
[750000, 0.23483, 54113], [1500000, 0.33693, 130688], [3333333, 0.40840, 237893],
[Infinity, 0.45945, 408061]
];
const b = brackets.find(([lim]) => B <= lim);
return Math.round((B * b[1] - b[2]) / 10) * 10;
}
async function computePayroll(staff, y, m) {
const records = await DB.myAttendanceMonth(staff.id, y, m);
// 退勤打刻がない日は給与計算に入らないため、警告表示用に日付を集める（時給制のみ）。
const openRecords = staff.pay_type === "salary"? []:
records.filter((r) => r.clock_in &&!r.clock_out).map((r) => r.date);
let workMin = 0, nightMin = 0, otMin = 0, days = 0;
const invalidRecords = []; // 退勤が出勤より前など、労働時間が負になる異常レコードの日付
const dayList = []; // 週40時間超の判定用 { date: 暦日, work, dayOt }（当月分・暦日分割済み）
records.forEach((rec) => {
const segs = segmentsOf(rec);
if (!segs.length) return;
days++;
let w = segs.reduce((a, [s, e]) => a + (e - s) / 60000, 0);
if (w < 0) { invalidRecords.push(rec.date); w = 0; } // 異常な時刻は0分に clamp し、警告用に日付を残す
workMin += w;
nightMin += nightMinutes(segs);
const dayOt = Math.max(0, w - 480);
otMin += dayOt;
// 週帰属だけは暦日の0時で分割する（月の帰属・日次OTは営業日のまま）
buildWeekEntries(portionsOfSegments(segs, rec.date), new Map([[rec.date, dayOt]]), true)
.forEach((e) => dayList.push(e));
});
// 週40時間超の割増（月またぎ対応・スタッフ用アプリと同仕様）：
// 月初の週は前月末（最大6日）分も取得して週集計に含める。週内を日付順に
// 処理し、（労働分 − 日次OT分）の累計が 2400分（40時間）を超えた分を、
// 超過が発生した日の週OTとして帰属させる。週OTとして数えるのは当月の
// レコードに帰属する分だけ（前月分は前月の給与で数える）。日次OTとの
// 二重取りは、累計の対象を（労働分 − 日次OT分）にすることで防ぐ（従来方式）。
// 週帰属は暦日の0時で分割する（buildWeekEntries）：前月分は、週初日の
// 前日の営業日レコードが0時を跨いで週初日に溢れる分も取りこぼさないよう、
// 取得範囲を週初日の前日まで広げる（溢れた分だけが境界週に入り、
// 0時前の分は前週側に振り分けられる）。
const weekDays = dayList.map((d) => ({ ...d, inMonth: true }));
const firstDay = new Date(y, m, 1);
if (firstDay.getDay() > 0) {
const prevRecords = await DB.myAttendanceMonth(staff.id, m === 0? y - 1: y, m === 0? 11: m - 1);
const wsStr = fmtDate(new Date(y, m, 1 - firstDay.getDay()));
const spillStr = fmtDate(new Date(y, m, -firstDay.getDay())); // 週初日の前日
const msStr = fmtDate(firstDay);
prevRecords.filter((r) => r.date >= spillStr && r.date < msStr).forEach((rec) => {
const segs = segmentsOf(rec);
if (!segs.length) return;
let w = segs.reduce((a, [s, e]) => a + (e - s) / 60000, 0);
if (w < 0) w = 0; // 前月分の時刻異常は前月側の警告対象なので、ここでは静かに clamp する
const dayOt = Math.max(0, w - 480);
buildWeekEntries(portionsOfSegments(segs, rec.date), new Map([[rec.date, dayOt]]), false)
.forEach((e) => weekDays.push(e));
});
}
let weekOtMin = 0;
const weekMap = new Map(); // 日曜始まりの週ごとの日別リスト
weekDays.forEach((d) => {
const dObj = new Date(d.date + "T00:00:00");
const wkKey = fmtDate(new Date(dObj.getFullYear(), dObj.getMonth(), dObj.getDate() - dObj.getDay()));
if (!weekMap.has(wkKey)) weekMap.set(wkKey, []);
weekMap.get(wkKey).push(d);
});
weekMap.forEach((arr) => {
arr.sort((a, b) => (a.date < b.date? -1: a.date > b.date? 1: (a._ord || 0) - (b._ord || 0)));
let cum = 0;
arr.forEach((d) => {
const before = cum;
cum += d.work - d.dayOt;
if (d.inMonth) weekOtMin += Math.max(0, cum - 2400) - Math.max(0, before - 2400);
});
});
// 辛麺屋出勤手当（cross_allowance が設定されたスタッフのみ：柳村・島本）：
// 基本BAR勤務のため、辛麺屋に出勤した日は1日あたり cross_allowance 円を
// 所定時間外賃金として支給する。日数は「その月に打刻（出勤タップ）の記録が
// ある distinct な日」で数える（2026-11-28変更：シフト通りでない出勤がある
// ため実績連動にした。出勤タップのみ・退勤は不要・時刻は給与に影響しない）。
const crossRate = staff.cross_allowance || 0;
let crossDays = 0;
if (crossRate > 0) {
// 2026年11月分までは打刻データが無いため確定シフトの日数で数え、
// 2026年12月分から打刻（出勤タップ）のあった日数で数える。
if (y * 100 + (m + 1) >= 202612) {
crossDays = new Set(records.filter((r) => r.clock_in).map((r) => r.date)).size;
} else {
const monthShifts = await DB.listShifts(y, m);
crossDays = new Set(monthShifts.filter((s) => s.staff_id === staff.id).map((s) => s.date)).size;
}
}
const crossPay = crossRate * crossDays;
// 社会保険（健康保険・厚生年金・子ども子育て支援金）の加入判定。
// 月給制は staff.social_insurance、時給制は従来の staff.social_insurance_enrolled を使う
// （social_insurance が未設定のスタッフは従来フラグにフォールバックする）。
const siEnrolled = staff.social_insurance != null? !!staff.social_insurance: !!staff.social_insurance_enrolled;
const isSalary = staff.pay_type === "salary";
let wage = staff.hourly_wage || PR.defaultHourlyWage;
let nightIncluded =!!staff.night_included;
let quotaState = null; // 'achieved' | 'missed' | 'unknown'（ノルマ対象者のみ）
let monthSales = null;
let earnings;
if (isSalary) {
// 社員（月給制）：打刻からの時給計算はせず、固定給＋手当で組み立てる。
//   基本給（base_salary）＋役職手当＋深夜手当（固定額 fixed_night_allowance）
//   ＋みなし残業＋交通費＋ドリンクバック
//   ＋所定時間外賃金（辛麺屋出勤手当 = cross_allowance × 打刻した日数）
// ドリンクバックは月ごとに変わるため、対象月の金額を staff.drink_back に
// 入力しておく運用（従来の月次手当入力と同じ仕組み）。
earnings = [
{ label: "基本給", amount: staff.base_salary || 0},
{ label: "役職手当", amount: staff.position_allowance || 0},
{ label: "深夜手当", amount: staff.fixed_night_allowance || 0},
{ label: "みなし残業", amount: staff.deemed_overtime || 0},
{ label: "交通費", amount: staff.transport_allowance || 0},
{ label: "ドリンクバック", amount: staff.drink_back || 0},
...(staff.other_allowances || []).map((o) => ({ label: o.label, amount: o.amount}))
];
if (crossPay > 0) earnings.push({ label: "所定時間外賃金", amount: crossPay});
} else {
// 時給の決定：ノルマ対象者は対象月の売上（monthly_sales）で判定する。
//   売上 > ノルマ → quota_wage（深夜手当込み＝深夜割増を上乗せしない）
//   売上 ≦ ノルマ → 通常時給 ＋ 深夜25%割増
//   売上未登録   → 判定できないため通常時給で仮計算（quotaState = "unknown"）
// night_included のスタッフは常時、深夜割増を上乗せしない。
monthSales = await DB.getMonthlySales(y, m);
if (staff.quota_wage) {
if (monthSales == null) quotaState = "unknown";
else if (monthSales > (staff.quota_threshold || 3000000)) {
wage = staff.quota_wage; nightIncluded = true; quotaState = "achieved";
} else quotaState = "missed";
}
const basePay = Math.round((workMin / 60) * wage);
const nightPay = nightIncluded? 0: Math.round((nightMin / 60) * wage * PR.nightPremiumRate);
const otPremium = Math.round(((otMin + weekOtMin) / 60) * wage * PR.overtimePremiumRate); // 日次OT＋週40時間超を合算
const otherItems = [...(staff.other_allowances || [])];
if (otPremium > 0) otherItems.push({ label: "所定時間外割増", amount: otPremium});
if (crossPay > 0) otherItems.push({ label: "所定時間外賃金", amount: crossPay});
earnings = [
{ label: "基本給", amount: basePay},
{ label: "役職手当", amount: staff.position_allowance || 0},
{ label: "深夜手当", amount: nightPay},
{ label: "みなし残業", amount: staff.deemed_overtime || 0},
{ label: "交通費", amount: staff.transport_allowance || 0},
{ label: "ドリンクバック", amount: staff.drink_back || 0},
...otherItems.map((o) => ({ label: o.label, amount: o.amount}))
];
}
const gross = earnings.reduce((a, e) => a + e.amount, 0);
let health = 0, pension = 0, child = 0;
if (siEnrolled) {
health = insRound(gross * PR.healthInsuranceRate);
pension = insRound(gross * PR.pensionRate);
child = insRound(gross * PR.childSupportRate);
}
const emp = staff.employment_insurance_enrolled? insRound(gross * PR.employmentInsuranceRate): 0;
const [payY, payM] = payDateOf(y, m); // 支給日（翌月15日）ベースで税制改正を切り替える
const tax = estimateIncomeTax(gross - (staff.transport_allowance || 0), health + pension + child + emp, staff.dependents || 0, payY, payM);
const deductions = [
{ label: "健康保険料", amount: health},
{ label: "厚生年金", amount: pension},
{ label: "雇用保険料", amount: emp},
{ label: "所得税", amount: tax},
{ label: "子ども・子育て支援金", amount: child},
{ label: "前払金", amount: staff.advance_payment || 0},
{ label: "住民税", amount: staff.resident_tax || 0}
];
const dedTotal = deductions.reduce((a, d) => a + d.amount, 0);
return {
// 社員（月給制）は打刻が「出勤タップのみ」で労働日数が数えられないため、
// 労働日数には辛麺屋出勤手当の日数（crossDays）を使う（スタッフ用アプリと同仕様）。
days: isSalary? crossDays: days, workMin, otMin, weekOtMin, invalidRecords, earnings, gross, deductions, dedTotal, openRecords,
attCount: records.length, // 打刻レコードの有無（概算表示の判定に使う）
wage, nightIncluded, quotaState, monthSales,
crossDays, crossRate, crossPay, payType: isSalary? "salary": "hourly",
net: gross - dedTotal,
period: `${y}年${m + 1}月1日〜${m + 1}月${new Date(y, m + 1, 0).getDate()}日`
};
}

// ---------- シフトからの給与概算（スタッフ用アプリの computeShiftEstimate を移植） ----------
// 打刻がまだ無い月は、確定シフトの時間から給与を概算する。時給・ノルマ判定・
// 控除のルールは computePayroll（打刻ベースの本計算）およびスタッフ用アプリの
// 概算と同一にしてあり、計算結果（支給合計・差引支給額）が一致する。
// 週40時間超OTも本計算と同じく、月初の週は前月末分を含めて集計し、
// 当月の日付に帰属する分だけを当月分として数える。
async function computeShiftEstimate(staff, y, m) {
const t2m = (t) => { const [h, mm] = t.split(":").map(Number); return h * 60 + mm; };
let shifts = (await DB.listShifts(y, m)).filter((s) => s.staff_id === staff.id);
let provisional = false;
if (!shifts.length) {
// 確定シフトがまだ無い月は、希望（却下以外）から暫定の概算を出す
const reqs = (await DB.myRequests(staff.id, y, m)).filter((r) => r.status!== "rejected");
if (reqs.length) {
provisional = true;
shifts = reqs.map((r) => ({ staff_id: staff.id, date: r.date, band: r.band, start_time: BAND[r.band].start, end_time: BAND[r.band].end }));
}
}
if (!shifts.length) return null;
let workMin = 0, nightMin = 0, otMin = 0;
const perDay = new Map();
const estPortions = []; // 週帰属用（暦日の0時で分割した区間）
shifts.forEach((s) => {
const st = t2m(s.start_time || BAND[s.band].start);
const en = t2m(s.end_time || BAND[s.band].end);
if (en <= st) return;
workMin += en - st;
// 深夜帯は 22:00〜29:00（翌5:00）との重なりで数える
nightMin += Math.max(0, Math.min(en, 1740) - Math.max(st, 1320));
perDay.set(s.date, (perDay.get(s.date) || 0) + (en - st));
portionsOfShift(s.date, st, en).forEach((p) => estPortions.push(p));
});
perDay.forEach((mins) => { otMin += Math.max(0, mins - 480); });
// 週40時間超OT（本計算と同じ月またぎ方式：前月末分を含めて日付順に累計し、
// 当月のレコードに帰属する超過分だけを数える。週帰属は暦日の0時で分割し、
// 前月分は週初日の前日の営業日シフトが0時を跨いで溢れる分まで含める）
const estDayOt = new Map([...perDay.entries()].map(([date, mins]) => [date, Math.max(0, mins - 480)]));
const estDays = buildWeekEntries(estPortions, estDayOt, true);
const firstDay = new Date(y, m, 1);
if (firstDay.getDay() > 0) {
const prevShifts = (await DB.listShifts(m === 0? y - 1: y, m === 0? 11: m - 1))
.filter((s) => s.staff_id === staff.id);
const wsStr = fmtDate(new Date(y, m, 1 - firstDay.getDay()));
const spillStr = fmtDate(new Date(y, m, -firstDay.getDay())); // 週初日の前日
const msStr = fmtDate(firstDay);
const prevPerDay = new Map();
const prevPortions = [];
prevShifts.filter((s) => s.date >= spillStr && s.date < msStr).forEach((s) => {
const st = t2m(s.start_time || BAND[s.band].start);
const en = t2m(s.end_time || BAND[s.band].end);
if (en <= st) return;
prevPerDay.set(s.date, (prevPerDay.get(s.date) || 0) + (en - st));
portionsOfShift(s.date, st, en).forEach((p) => prevPortions.push(p));
});
const prevDayOt = new Map([...prevPerDay.entries()].map(([date, mins]) => [date, Math.max(0, mins - 480)]));
buildWeekEntries(prevPortions, prevDayOt, false).forEach((e) => estDays.push(e));
}
let weekOtMin = 0;
const estWeekMap = new Map();
estDays.forEach((d) => {
const dObj = new Date(d.date + "T00:00:00");
const wkKey = fmtDate(new Date(dObj.getFullYear(), dObj.getMonth(), dObj.getDate() - dObj.getDay()));
if (!estWeekMap.has(wkKey)) estWeekMap.set(wkKey, []);
estWeekMap.get(wkKey).push(d);
});
estWeekMap.forEach((arr) => {
arr.sort((a, b) => (a.date < b.date? -1: a.date > b.date? 1: (a._ord || 0) - (b._ord || 0)));
let cum = 0;
arr.forEach((d) => {
const before = cum;
cum += d.work - d.dayOt;
if (d.inMonth) weekOtMin += Math.max(0, cum - 2400) - Math.max(0, before - 2400);
});
});
const days = perDay.size;
let wage = staff.hourly_wage || PR.defaultHourlyWage;
let nightIncluded =!!staff.night_included;
let quotaState = null;
const monthSales = await DB.getMonthlySales(y, m);
if (staff.quota_wage) {
if (monthSales == null) quotaState = "unknown";
else if (monthSales > (staff.quota_threshold || 3000000)) {
wage = staff.quota_wage; nightIncluded = true; quotaState = "achieved";
} else quotaState = "missed";
}
const siEnrolled = staff.social_insurance != null? !!staff.social_insurance: !!staff.social_insurance_enrolled;
const basePay = Math.round((workMin / 60) * wage);
const nightPay = nightIncluded? 0: Math.round((nightMin / 60) * wage * PR.nightPremiumRate);
const otPremium = Math.round(((otMin + weekOtMin) / 60) * wage * PR.overtimePremiumRate);
const earnings = [
{ label: "基本給", amount: basePay},
{ label: "役職手当", amount: staff.position_allowance || 0},
{ label: "深夜手当", amount: nightPay},
{ label: "みなし残業", amount: staff.deemed_overtime || 0},
{ label: "交通費", amount: staff.transport_allowance || 0},
{ label: "ドリンクバック", amount: staff.drink_back || 0},
...(otPremium > 0? [{ label: "所定時間外割増", amount: otPremium}]: []),
...(staff.other_allowances || []).map((o) => ({ label: o.label, amount: o.amount}))
];
const gross = earnings.reduce((a, e) => a + e.amount, 0);
let health = 0, pension = 0, child = 0;
if (siEnrolled) {
health = insRound(gross * PR.healthInsuranceRate);
pension = insRound(gross * PR.pensionRate);
child = insRound(gross * PR.childSupportRate);
}
const emp = staff.employment_insurance_enrolled? insRound(gross * PR.employmentInsuranceRate): 0;
const [payY, payM] = payDateOf(y, m);
const tax = estimateIncomeTax(gross - (staff.transport_allowance || 0), health + pension + child + emp, staff.dependents || 0, payY, payM);
const deductions = [
{ label: "健康保険料", amount: health},
{ label: "厚生年金", amount: pension},
{ label: "雇用保険料", amount: emp},
{ label: "所得税", amount: tax},
{ label: "子ども・子育て支援金", amount: child},
{ label: "前払金", amount: staff.advance_payment || 0},
{ label: "住民税", amount: staff.resident_tax || 0}
];
const dedTotal = deductions.reduce((a, d) => a + d.amount, 0);
return {
isEstimate: true, provisional, shiftCount: shifts.length,
days, workMin, nightMin, otMin, weekOtMin, earnings, gross, deductions, dedTotal,
wage, nightIncluded, quotaState, monthSales,
crossDays: 0, crossRate: staff.cross_allowance || 0, crossPay: 0, payType: "hourly",
openRecords: [], invalidRecords: [],
net: gross - dedTotal,
period: `${y}年${m + 1}月1日〜${m + 1}月${new Date(y, m + 1, 0).getDate()}日`
};
}

// ============================================================
// セッション（管理者だけが中身を見られる）
// ============================================================
let ME = null; // 自分の staff レコード
let STAFF = []; // 全スタッフ（kiosk行は除く）
// 神坂さん本人（代表）は給与アプリの従業員としては扱わない（本人の指示 2026-11-28）
const isOwnerRow = (s) => !DEMO && ME && s.id === ME.id;

// ---------- 画面切り替え（戻るボタンは前の画面へ） ----------
let curView = "home";
const navStack = [];
function activateView(name) {
curView = name;
document.querySelectorAll("#app-shell .view").forEach((v) =>
v.classList.toggle("active", v.id === "view-" + name));
window.scrollTo(0, 0);
}
function showMainView(name) {
if (name !== curView) navStack.push(curView);
activateView(name);
}
function goBack() {
activateView(navStack.pop() || "home");
}
document.querySelectorAll("[data-go]").forEach((b) =>
b.addEventListener("click", () => { navStack.length = 0; activateView("home"); if (b.dataset.go !== "home") showMainView(b.dataset.go); }));
document.querySelectorAll(".back-btn").forEach((b) =>
b.addEventListener("click", goBack));
document.querySelectorAll("[data-nav]").forEach((b) =>
b.addEventListener("click", () => showMainView(b.dataset.nav)));

async function enterApp() {
STAFF = (await DB.listStaff()).filter((s) => s.role!== "kiosk" && !isOwnerRow(s));
if (!ME || ME.role!== "admin") { showBlocked(); return; }
$("view-login").classList.remove("active");
$("view-login").style.display = "none";
$("view-blocked").classList.remove("active");
$("view-blocked").style.display = "none";
$("app-shell").style.display = "block";
if (DEMO) $("demo-banner").style.display = "block";
const now = new Date();
const greet = now.getHours() < 11? "おはようございます": now.getHours() < 17? "こんにちは": "こんばんは";
$("hello-name").textContent = `${greet}、${ME.name}さん`;
$("hello-date").textContent = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日（${DOW[now.getDay()]}）`;
await renderAll();
await renderHistory();
await renderSettings();
await refreshHistSide();
notifyReadError();
navStack.length = 0;
activateView("home");
}
function showBlocked() {
// 管理者以外には中身を一切出さない
$("view-login").classList.remove("active");
$("view-login").style.display = "none";
$("app-shell").style.display = "none";
$("view-blocked").style.display = "block";
$("view-blocked").classList.add("active");
if (ME) $("blocked-msg").textContent =
`${ME.name}さんのアカウントでは使えません。このアプリは管理者（神坂さん）専用です。`;
}

// ---------- ログイン ----------
function setupLogin() {
const sel = $("login-staff");
if (DEMO) {
$("demo-badge").style.display = "inline-block";
$("field-email").style.display = "none";
$("field-demo-staff").style.display = "block";
sel.innerHTML = ROSTER.map((r, i) => `<option value="demo-${i + 1}">${esc(r[0])}</option>`).join("");
} else {
$("field-email").style.display = "block";
$("field-demo-staff").style.display = "none";
}
$("login-form").addEventListener("submit", async (e) => {
e.preventDefault();
try {
if (DEMO) {
ME = demoDB.staff.find((s) => s.id === sel.value);
localStorage.setItem("hk_payroll_demo_session", ME.id);
} else {
const { data, error} = await sb.auth.signInWithPassword({
email: $("login-email").value.trim(),
password: $("login-password").value
});
if (error) throw error;
ME = await DB.staffByAuthUser(data.user.id);
if (!ME) { toast("スタッフ登録が見つかりません。神坂さんに連絡してね"); return;}
}
await enterApp();
if (ME && ME.role === "admin") toast("ログインしました");
} catch (err) {
toast("ログインできませんでした。入力を確認してね");
}
});
$("btn-demo-mode").addEventListener("click", () => {
localStorage.setItem("hk_payroll_force_demo", "1");
location.reload();
});
}

async function restoreSession() {
if (DEMO) {
const id = localStorage.getItem("hk_payroll_demo_session");
if (id) { ME = demoDB.staff.find((s) => s.id === id); if (ME) { await enterApp(); return true;}}
return false;
}
// スタッフ用アプリと同じドメイン・同じ Supabase プロジェクトのため、
// 標準ストレージキーのセッションがそのまま見つかる（ログイン引き継ぎ）。
const { data} = await sb.auth.getSession();
if (data.session) {
ME = await DB.staffByAuthUser(data.session.user.id);
if (ME) { await enterApp(); return true;}
}
return false;
}

async function doLogout() {
if (DEMO) localStorage.removeItem("hk_payroll_demo_session");
else await sb.auth.signOut();
location.reload();
}
$("btn-logout").addEventListener("click", doLogout);
$("btn-blocked-logout").addEventListener("click", doLogout);

// ============================================================
// 画面描画
// ============================================================
const view = { y: new Date().getFullYear(), m: new Date().getMonth()};
let payrolls = []; // [{ staff, p }] 表示中の月の全員分
let detailId = null; // 明細を表示中の staff.id

function shiftMonth(delta) {
view.m += delta;
if (view.m < 0) { view.m = 11; view.y--;}
if (view.m > 11) { view.m = 0; view.y++;}
}
$("pay-prev").addEventListener("click", async () => { shiftMonth(-1); await renderAll();});
$("pay-next").addEventListener("click", async () => { shiftMonth(1); await renderAll();});
// 給与一覧の月移動は 2026年11月〜翌月 の範囲に制限する（範囲端ではボタンを無効化）
function updatePayNav() {
const nowD = new Date();
const minIdx = 2026 * 12 + 10; // 2026年11月
const maxIdx = nowD.getFullYear() * 12 + nowD.getMonth() + 1; // 翌月
const cur = view.y * 12 + view.m;
const prev = $("pay-prev"), next = $("pay-next");
prev.disabled = cur <= minIdx;
next.disabled = cur >= maxIdx;
prev.style.opacity = prev.disabled? "0.35": "";
next.style.opacity = next.disabled? "0.35": "";
}

let renderAllSeq = 0;
async function renderAll() {
const seq = ++renderAllSeq;
$("pay-month-title").textContent = `${view.y}年${view.m + 1}月分`;
await renderQuota();
if (seq !== renderAllSeq) return; // 古い描画はここで止める
await renderPayrolls();
if (seq !== renderAllSeq) return;
await renderSales();
if (seq !== renderAllSeq) return;
updatePayNav();
}

// ---------- ノルマ状況（山口・沼口） ----------
async function renderQuota() {
const card = $("quota-card");
const q = STAFF.find((s) => s.quota_wage);
if (!q) { card.style.display = "none"; return;}
const threshold = q.quota_threshold || 3000000;
const sales = await DB.getMonthlySales(view.y, view.m);
card.style.display = "block";
if (sales == null) {
$("quota-body").innerHTML =
`<div class="quota-sales">${view.m + 1}月の売上はまだ登録されていません</div>` +
`<div class="hint">ノルマは ${fmtYen(threshold)} です。下の「月の売上」で登録すると判定が出ます。</div>`;
return;
}
const achieved = sales > threshold;
const pct = Math.min(100, Math.floor((sales / threshold) * 100));
$("quota-body").innerHTML = achieved
? `<div class="quota-done">ノルマ達成！${view.m + 1}月は時給 ${fmtYen(q.quota_wage)}（深夜手当込み）</div>
<div class="quota-sales">${view.m + 1}月の売上 ${fmtYen(sales)}</div>
<div class="quota-bar"><div class="quota-fill done" style="width:100%"></div></div>`
: `<div class="quota-sales">${view.m + 1}月の売上 ${fmtYen(sales)}</div>
<div class="quota-rest">ノルマ ${fmtYen(threshold)} まで あと ${fmtYen(threshold - sales)}</div>
<div class="quota-bar"><div class="quota-fill" style="width:${pct}%"></div></div>
<div class="hint">${fmtYen(threshold)} を超えたら、${view.m + 1}月は時給 ${fmtYen(q.quota_wage)}（深夜手当込み）になります</div>`;
}

// ---------- 給与一覧 ----------
// 再描画が重なると（月移動の連打・保存後の再計算など）非同期計算が
// インターリーブし、共有配列 payrolls へ後半のスタッフが二重に積まれて
// 一覧・合計・税理士用出力が重複する（2026-12-16 実機で発生）。
// 対策: 計算結果はローカル配列に積み、世代番号が最新の場合だけ
// payrolls と画面へ反映する。古い世代の結果は捨てる。
let payRenderSeq = 0;
async function renderPayrolls() {
const seq = ++payRenderSeq;
const y = view.y, m = view.m; // 計算中に月が変わっても対象月を固定する
// 計算には人数分の非同期処理が要るため、処理中は「読み込み中…」を出し、
// 前の月の表示が固まったまま残って見えないようにする。
$("pay-list").innerHTML = `<p class="hint" style="padding:14px 4px">読み込み中…</p>`;
$("pay-totals").innerHTML = "";
const rows = [];
const seenStaff = new Set();
for (const s of STAFF) {
if (seenStaff.has(s.id)) continue; // STAFF 側に重複があっても1人1行
seenStaff.add(s.id);
const p = await computePayroll(s, y, m);
// 打刻がまだ無い月は、時給制スタッフについて確定シフトから概算を計算して
// 「概算」と明示して表示する（社員・神坂さん本人は対象外。本人は STAFF に含まれない）。
// 概算は画面表示専用で、税理士用CSV・コピー・印刷には混ぜない。
let est = null;
if (s.pay_type!== "salary" && p.attCount === 0) {
est = await computeShiftEstimate(s, y, m);
}
if (seq !== payRenderSeq) return; // 新しい再描画が始まっていたら結果を捨てる
rows.push({ staff: s, p, est });
}
if (seq !== payRenderSeq) return;
payrolls = rows;
$("pay-list").innerHTML = payrolls.map(({ staff: s, p, est}, i) => {
const d = est || p; // 概算がある月は概算の数字を表示する
return `<button type="button" class="adm-pay-row" data-pay-idx="${i}">
<span><span class="pname">${esc(s.name)}${est? "（概算）": ""}</span><br>
<span class="adm-pay-sub">${est? "概算：": ""}${d.days}日／${fmtHM(d.workMin)}／支給 ${fmtYen(d.gross)}／控除 ${fmtYen(d.dedTotal)}${p.openRecords && p.openRecords.length? `／⚠退勤なし${p.openRecords.length}日`: ""}${p.invalidRecords && p.invalidRecords.length? `／⚠時刻異常${p.invalidRecords.length}日`: ""}</span></span>
<span class="pnet">${fmtYen(d.net)}</span>
</button>`;
}).join("");
$("pay-list").querySelectorAll("[data-pay-idx]").forEach((b) =>
b.addEventListener("click", () => renderDetail(Number(b.dataset.payIdx))));
// 合計は「打刻実績のある行」だけで集計する。概算行は行表示では概算の数字が
// 出るため、実績の p（手当だけの金額など）を混ぜると表示行の合計と一致せず
// 誤解を招く。概算分は下の別枠（参考）で支給・控除・差引を分けて出す。
const actualRows = payrolls.filter((x) =>!x.est);
const tGross = actualRows.reduce((a, x) => a + x.p.gross, 0);
const tDed = actualRows.reduce((a, x) => a + x.p.dedTotal, 0);
const tNet = actualRows.reduce((a, x) => a + x.p.net, 0);
// 店別集計は項目別：辛麺屋出勤手当（所定時間外賃金 crossPay）だけ辛麺屋側、
// それ以外（固定給・時給分等）は所属店側。柳村・島本は基本BAR勤務のため、
// cross_allowance 対象者は固定給部分をBAR側に計上する（2026-12-14 神坂さん指示）。
const shopSplit = (x) => {
const cross = x.p.crossPay || 0;
if (x.staff.cross_allowance) return { kara: cross, bar: x.p.gross - cross };
return shopGroup(x.staff.shop_name || x.staff.shop) === "bar"
? { kara: cross, bar: x.p.gross - cross }
: { kara: x.p.gross, bar: 0 };
};
const tKara = actualRows.reduce((a, x) => a + shopSplit(x).kara, 0);
const tBar = actualRows.reduce((a, x) => a + shopSplit(x).bar, 0);
const estList = payrolls.filter((x) => x.est);
const scope = estList.length? "（実績分）": "（全員）";
const estRow = estList.length?
`<div class="t-row"><span>概算・支給合計（参考／未確定・${estList.length}名分）</span><span>${fmtYen(estList.reduce((a, x) => a + x.est.gross, 0))}</span></div>` +
`<div class="t-row"><span>概算・控除合計（参考）</span><span>${fmtYen(estList.reduce((a, x) => a + x.est.dedTotal, 0))}</span></div>` +
`<div class="t-row"><span>概算・差引支給額（参考）</span><span>${fmtYen(estList.reduce((a, x) => a + x.est.net, 0))}</span></div>`: "";
$("pay-totals").innerHTML =
`<div class="t-row"><span>支給（辛麺屋 物語）${estList.length? "（実績分）": ""}</span><span>${fmtYen(tKara)}</span></div>` +
`<div class="t-row"><span>支給（BAR OK ROCK）${estList.length? "（実績分）": ""}</span><span>${fmtYen(tBar)}</span></div>` +
`<div class="t-row"><span>支給合計${scope}</span><span>${fmtYen(tGross)}</span></div>` +
`<div class="t-row"><span>控除合計${scope}</span><span>${fmtYen(tDed)}</span></div>` +
estRow +
`<div class="t-row t-net"><span>差引支給額${scope}</span><span>${fmtYen(tNet)}</span></div>`;
if (detailId) {
const idx = payrolls.findIndex((x) => x.staff.id === detailId);
if (idx >= 0) renderDetail(idx);
else { detailId = null; $("pay-detail").innerHTML = "";}
}
notifyReadError();
}

// ---------- 個人明細 ----------
// 辛麺屋所属スタッフの明細では、金額¥0の項目（役職手当・みなし残業・
// ドリンクバック等の無関係な項目や、未加入の保険料など）を表示しない。
// 基本給と所得税は¥0でも残す（支給の土台と、税金が掛かっていないことの明示）。
// 金額が入っている項目は消さない。BAR所属は従来どおり全項目を表示する。
// 計算・CSV（税理士送付用）の列は変えず、明細の表示だけを絞る。
function visibleSlipItems(shopName, items) {
if (shopGroup(shopName) !== "kara") return items;
return items.filter((i) => i.amount !== 0 || i.label === "基本給" || i.label === "所得税");
}
function visibleHistEntries(shop, obj) {
const entries = Object.entries(obj || {});
if (shopGroup(shop) !== "kara") return entries;
return entries.filter(([k, v]) => v !== 0 || k === "基本給" || k === "所得税");
}

// 会社負担分の社会保険料の注記（島本蒼さんのみ）。
// 柳村奎弥さんは本人の希望で社会保険未加入のため対象外（0円表示もしない）。
// 健康保険・厚生年金・子ども・子育て支援金は労使折半で、会社負担分は
// 明細の本人負担控除額と同額。雇用保険の事業主分・労災は含めない。
function companySiNote(name, gross, deductions) {
if (String(name || "").replace(/[\s　]/g, "") !== "島本蒼") return null;
const labels = ["健康保険料", "厚生年金", "子ども・子育て支援金", "子ども子育て支援金"];
const amount = (deductions || []).reduce((a, d) => a + (labels.includes(d.label) ? (d.amount || 0) : 0), 0);
if (!(amount > 0)) return null;
return { amount, total: gross + amount,
lines: [`会社負担分の社会保険料は、${fmtYen(amount)}です。`, `上記を含んだ総支給額は、${fmtYen(gross + amount)}です。`] };
}

// ---------- 給与明細 A案（会社らしい表形式）の共通HTML ----------
// 画面表示（styles.css の .slip 系）と印刷・PDF（SLIP_PRINT_CSS）で
// 同じHTMLを使う。
function slipHTML(o) {
const rows = (arr) => arr.map(([l, v]) => `<tr><td>${esc(l)}</td><td class="num">${esc(v)}</td></tr>`).join("");
const items = (arr, totalLabel, total) =>
arr.map((i) => `<tr><td>${esc(i.label)}</td><td class="num">${fmtYen(i.amount)}</td></tr>`).join("") +
`<tr class="total"><td>${totalLabel}</td><td class="num">${fmtYen(total)}</td></tr>`;
return `<section class="slip">
<div class="slip-head"><div class="slip-title">給料支払明細書</div><div class="slip-period">${esc(o.periodLabel)}</div></div>
<div class="slip-body">
<div class="slip-name-row"><div class="slip-name">${esc(o.name)} 殿</div><div class="slip-shop">${esc(o.shop || "")}</div></div>
<div class="slip-net"><div><div class="label">${esc(o.netLabel || "差引支給額")}</div>${o.payDateLabel? `<div class="sub">${esc(o.payDateLabel)}</div>`: ""}</div><div class="amt">${fmtYen(o.net)}</div></div>
<div class="slip-sec">勤怠</div>
<table class="pay-table">${rows(o.attendance)}</table>
<div class="slip-sec">支給</div>
<table class="pay-table">${items(o.earnings, "支給合計", o.gross)}</table>
<div class="slip-sec">控除</div>
<table class="pay-table">${items(o.deductions, "控除合計", o.dedTotal)}</table>
${(() => { const n = companySiNote(o.name, o.gross, o.deductions); return n ? `<div class="slip-si-note">${n.lines.join("<br>")}</div>` : ""; })()}
<div class="slip-foot">株式会社H&amp;Kグループ</div>
</div>
</section>`;
}
const SLIP_PRINT_CSS = `
@page{size:A4 portrait;margin:14mm}
*{-webkit-print-color-adjust:exact;print-color-adjust:exact;box-sizing:border-box}
body{font-family:"Hiragino Sans","Noto Sans JP",sans-serif;color:#1D2A3A;font-size:13px;margin:0}
.slip{border:1px solid #93A3B8;page-break-after:always}
.slip:last-child{page-break-after:auto}
.slip-head{background:#1A2E4A;color:#fff;display:flex;justify-content:space-between;align-items:baseline;padding:16px 18px}
.slip-title{font-family:"Hiragino Mincho ProN","Yu Mincho","Noto Serif JP",serif;font-size:22px;font-weight:700;letter-spacing:.04em}
.slip-period{font-size:14px;color:#D7E0EC}
.slip-body{padding:16px 18px 18px}
.slip-name-row{display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid #1A2E4A;padding-bottom:8px}
.slip-name{font-size:19px;font-weight:900}
.slip-shop{font-size:12px;color:#66788E}
.slip-net{border:1.5px solid #1A2E4A;background:#EDF1F7;display:flex;justify-content:space-between;align-items:center;padding:12px 14px;margin:14px 0 4px}
.slip-net .label{font-weight:900;color:#1A2E4A}
.slip-net .sub{font-size:11px;color:#66788E}
.slip-net .amt{font-size:30px;font-weight:900;color:#1A2E4A}
.slip-sec{background:#1A2E4A;color:#fff;font-weight:800;letter-spacing:.35em;padding:5px 10px;margin:16px 0 0;font-size:13px}
.pay-table{width:100%;border-collapse:collapse}
.pay-table td{border:1px solid #C2CDD9;padding:6px 10px}
.pay-table td:first-child{width:55%}
.pay-table td.num{text-align:right}
.pay-table tr.total td{background:#EDF1F7;color:#1A2E4A;font-weight:900}
.slip-si-note{border:1px solid #C2CDD9;background:#F7F9FC;color:#1D2A3A;font-size:12.5px;line-height:1.7;padding:10px 12px;margin-top:14px}
.slip-foot{text-align:right;color:#66788E;font-size:12px;margin-top:18px}
`;
function slipPrintDoc(title, slipsHTML) {
return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">
<title>${esc(title)}</title><style>${SLIP_PRINT_CSS}</style></head><body>
${slipsHTML}
<script>window.onload=()=>setTimeout(()=>window.print(),300)<\/script>
</body></html>`;
}

// ---------- 明細書PDFの生成・共有（A案様式をそのままデータで送る） ----------
// 画面の明細と同じ内容をキャンバスに描いてPDFファイルにする。
// 共有シート（LINE・メール等）でそのまま送れ、対応していない端末では
// ダウンロードになる。送信先の選択と送信は本人が共有シートで行う。
async function slipJpegBytes(o) {
const W = 1240, H = 1754, M = 90, CW = W - M * 2;
const siNote = companySiNote(o.name, o.gross, o.deductions);
const rowCount = o.attendance.length + o.earnings.length + o.deductions.length + 2 + (siNote ? 2 : 0);
const rowH = Math.min(54, Math.floor((H - 830) / Math.max(rowCount, 1)));
const cv = document.createElement("canvas");
cv.width = W; cv.height = H;
const c = cv.getContext("2d");
const NAVY = "#1A2E4A", INK = "#1D2A3A", SUB = "#66788E", LINE = "#C2CDD9", BG = "#EDF1F7";
const sans = '"Hiragino Sans","Noto Sans JP",sans-serif';
c.fillStyle = "#fff"; c.fillRect(0, 0, W, H);
c.strokeStyle = "#93A3B8"; c.lineWidth = 2; c.strokeRect(M, 70, CW, H - 140);
let y = 70;
// ヘッダー
c.fillStyle = NAVY; c.fillRect(M, y, CW, 118);
c.fillStyle = "#fff"; c.textBaseline = "middle";
c.font = `700 54px "Hiragino Mincho ProN","Yu Mincho","Noto Serif JP",serif`;
c.textAlign = "left"; c.fillText("給料支払明細書", M + 36, y + 62);
c.font = `34px ${sans}`; c.fillStyle = "#D7E0EC"; c.textAlign = "right";
c.fillText(o.periodLabel, M + CW - 36, y + 62);
y += 118 + 34;
// 名前行
c.fillStyle = INK; c.textAlign = "left"; c.font = `900 46px ${sans}`;
c.fillText(`${o.name} 殿`, M + 36, y + 30);
c.font = `28px ${sans}`; c.fillStyle = SUB; c.textAlign = "right";
c.fillText(o.shop || "", M + CW - 36, y + 34);
y += 74;
c.fillStyle = NAVY; c.fillRect(M + 36, y, CW - 72, 4);
y += 30;
// 差引支給額
c.fillStyle = BG; c.fillRect(M + 36, y, CW - 72, 118);
c.strokeStyle = NAVY; c.lineWidth = 3; c.strokeRect(M + 36, y, CW - 72, 118);
c.fillStyle = NAVY; c.textAlign = "left"; c.font = `900 34px ${sans}`;
c.fillText(o.netLabel || "差引支給額", M + 64, y + (o.payDateLabel ? 42 : 62));
if (o.payDateLabel) { c.font = `26px ${sans}`; c.fillStyle = SUB; c.fillText(o.payDateLabel, M + 64, y + 84); }
c.fillStyle = NAVY; c.textAlign = "right"; c.font = `900 72px ${sans}`;
c.fillText(fmtYen(o.net), M + CW - 64, y + 62);
y += 118 + 26;
const section = (title, rows, totalLabel, total) => {
c.fillStyle = NAVY; c.fillRect(M + 36, y, CW - 72, 52);
c.fillStyle = "#fff"; c.textAlign = "left"; c.font = `800 30px ${sans}`;
c.fillText(title.split("").join("　"), M + 56, y + 28);
y += 52;
const all = totalLabel ? [...rows, [totalLabel, fmtYen(total), true]] : rows;
all.forEach(([l, v, isTotal]) => {
if (isTotal) { c.fillStyle = BG; c.fillRect(M + 36, y, CW - 72, rowH); }
c.strokeStyle = LINE; c.lineWidth = 1.5;
c.strokeRect(M + 36, y, CW - 72, rowH);
c.beginPath(); c.moveTo(M + 36 + (CW - 72) * 0.55, y); c.lineTo(M + 36 + (CW - 72) * 0.55, y + rowH); c.stroke();
c.fillStyle = isTotal ? NAVY : INK;
c.font = `${isTotal ? "900" : "400"} 30px ${sans}`;
c.textAlign = "left"; c.fillText(String(l), M + 60, y + rowH / 2 + 1);
c.textAlign = "right"; c.fillText(String(v), M + CW - 60, y + rowH / 2 + 1);
y += rowH;
});
y += 22;
};
section("勤怠", o.attendance, null, 0);
section("支給", o.earnings.map((i) => [i.label, fmtYen(i.amount)]), "支給合計", o.gross);
section("控除", o.deductions.map((i) => [i.label, fmtYen(i.amount)]), "控除合計", o.dedTotal);
if (siNote) {
c.fillStyle = BG; c.fillRect(M + 36, y, CW - 72, 96);
c.strokeStyle = LINE; c.lineWidth = 1.5; c.strokeRect(M + 36, y, CW - 72, 96);
c.fillStyle = INK; c.textAlign = "left"; c.font = `28px ${sans}`;
c.fillText(siNote.lines[0], M + 60, y + 30);
c.fillText(siNote.lines[1], M + 60, y + 68);
}
c.fillStyle = SUB; c.textAlign = "right"; c.font = `28px ${sans}`;
c.fillText("株式会社H&Kグループ", M + CW - 36, H - 130);
const jpeg = await new Promise((res) => cv.toBlob(res, "image/jpeg", 0.92));
return { bytes: new Uint8Array(await jpeg.arrayBuffer()), width: W, height: H };
}
// JPEG（1人1枚）をそのまま貼った最小構成のPDFを組み立てる。
// images の枚数ぶんのページ（A4）になるので、全員分を1ファイルにまとめられる。
function pdfBlobFromJpegs(images) {
const enc = new TextEncoder();
const parts = []; let len = 0; const offsets = [];
const push = (u8) => { parts.push(u8); len += u8.length; };
const pushStr = (t) => push(enc.encode(t));
// オブジェクト番号: 1=Catalog, 2=Pages, 以降1人につき Page/Content/Image の3つ
const pageObj = (i) => 3 + i * 3;
pushStr("%PDF-1.4\n");
const obj = (n, body) => { offsets[n] = len; pushStr(`${n} 0 obj\n`); if (typeof body === "string") pushStr(body); else push(body); pushStr("\nendobj\n"); };
obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
obj(2, `<< /Type /Pages /Kids [${images.map((_, i) => `${pageObj(i)} 0 R`).join(" ")}] /Count ${images.length} >>`);
images.forEach((img, i) => {
const content = `q 595 0 0 842 0 0 cm /Im${i + 1} Do Q`;
obj(pageObj(i), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im${i + 1} ${pageObj(i) + 2} 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`);
obj(pageObj(i) + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
offsets[pageObj(i) + 2] = len;
pushStr(`${pageObj(i) + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.bytes.length} >>\nstream\n`);
push(img.bytes);
pushStr("\nendstream\nendobj\n");
});
const total = 2 + images.length * 3;
const xrefPos = len;
let xref = `xref\n0 ${total + 1}\n0000000000 65535 f \n`;
for (let i = 1; i <= total; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
pushStr(xref + `trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);
return new Blob(parts, { type: "application/pdf" });
}
async function slipPdfBlob(o) {
return pdfBlobFromJpegs([await slipJpegBytes(o)]);
}
// 全員分（明細オブジェクトの配列）を1人1ページの1つのPDFにする
async function slipsPdfBlob(list) {
const images = [];
for (const o of list) images.push(await slipJpegBytes(o));
return pdfBlobFromJpegs(images);
}
async function sharePdfBlob(blob, filename, text) {
try {
const file = new File([blob], filename, { type: "application/pdf" });
if (navigator.canShare && navigator.canShare({ files: [file] })) {
await navigator.share({ files: [file], title: "給料支払明細書", text: text || "" });
return;
}
const a = document.createElement("a");
a.href = URL.createObjectURL(blob);
a.download = filename;
a.click();
setTimeout(() => URL.revokeObjectURL(a.href), 4000);
toast("明細書PDFをダウンロードしました");
} catch (e) {
if (e && e.name === "AbortError") return; // 共有シートのキャンセル
toast("PDFを作成できませんでした");
}
}
async function shareSlipPdf(o, filename, text) {
try {
await sharePdfBlob(await slipPdfBlob(o), filename, text);
} catch (e) {
toast("PDFを作成できませんでした");
}
}
// 全員分の明細書PDFを1ファイルで共有する（税理士送付用）。
// 生成に少し時間がかかるので、ボタンは処理中は押せないようにする。
async function shareAllSlipsPdf(list, filename, text, btn) {
if (!list.length) { toast("この月の計算データがありません"); return; }
const label = btn ? btn.textContent : "";
if (btn) { btn.disabled = true; btn.textContent = `明細書PDFを作成中…（全${list.length}名分）`; }
try {
await sharePdfBlob(await slipsPdfBlob(list), filename, text);
} catch (e) {
toast("PDFを作成できませんでした");
} finally {
if (btn) { btn.disabled = false; btn.textContent = label; }
}
}
// CSV・コピー・印刷で使う警告テキスト（例：⚠退勤なし2日／⚠時刻異常1日）
function warnTextFor(p) {
const w = [];
if (p.openRecords && p.openRecords.length) w.push(`⚠退勤なし${p.openRecords.length}日`);
if (p.invalidRecords && p.invalidRecords.length) w.push(`⚠時刻異常${p.invalidRecords.length}日`);
return w.join("／");
}
function renderDetail(idx) {
const { staff: s, p: pAct, est } = payrolls[idx];
if (!s) return;
const p = est || pAct; // 概算がある月は概算を表示する（出力系は概算を出さない）
detailId = s.id;
const row = (label, val) => `<tr><td>${esc(label)}</td><td class="num">${esc(val)}</td></tr>`;
const others = (s.other_allowances || []).map((o, i) =>
`<div class="adj-other-row">
<input type="text" data-other-label="${i}" value="${esc(o.label)}" placeholder="手当の名前">
<input type="number" data-other-amount="${i}" value="${o.amount}" min="0" step="1" inputmode="numeric" placeholder="金額">
<button type="button" class="btn-mini danger" data-other-del="${i}">削除</button>
</div>`).join("");
$("pay-detail").innerHTML = slipHTML({
periodLabel: `${view.y}年${view.m + 1}月分${est? "（概算）": ""}`,
name: s.name,
shop: s.shop_name || "辛麺屋 物語 中町本店",
net: p.net,
netLabel: est? "差引支給額（概算）": "差引支給額",
payDateLabel: `支払予定日：${payDateOf(view.y, view.m)[0]}年${payDateOf(view.y, view.m)[1] + 1}月${PR.payDay}日`,
attendance: [["労働期間", p.period], ["労働日数", `${p.days}日`], ["労働時間", fmtHM(p.workMin)], ["所定時間外労働", fmtHM(p.otMin + p.weekOtMin)]],
earnings: visibleSlipItems(s.shop_name, p.earnings), gross: p.gross,
deductions: visibleSlipItems(s.shop_name, p.deductions), dedTotal: p.dedTotal,
}) + `
${est? `<p class="hint" style="text-align:center">概算のため、コピー・共有・印刷はできません（打刻が入ると実績の明細になります）</p>`: `<div class="pay-actions">
<button class="btn-share" id="d-copy" type="button">明細をコピー</button>
<button class="btn-share alt" id="d-share" type="button">共有する</button>
</div>
<button class="btn-primary" id="d-pdf" type="button" style="width:100%;margin-top:10px">明細書PDFをスタッフへ送る</button>
<p class="hint" style="margin-top:6px">共有シートが開きます。LINEやメールでそのスタッフ本人へ送ってください。</p>
<button class="btn-ghost" id="d-print" type="button" style="width:100%;margin-top:10px">明細を印刷する</button>`}
<div class="card"><h2>調整項目の入力（${esc(s.name)}）</h2>
${shopGroup(s.shop_name) === "kara"? "": `<div class="field">
<label for="adj-drink">ドリンクバック（円）</label>
<input id="adj-drink" type="number" inputmode="numeric" min="0" step="1" value="${s.drink_back || 0}">
</div>`}
<div class="field">
<label for="adj-resident">住民税（円）</label>
<input id="adj-resident" type="number" inputmode="numeric" min="0" step="1" value="${s.resident_tax || 0}">
</div>
<div class="field">
<label for="adj-advance">前払金（円）</label>
<input id="adj-advance" type="number" inputmode="numeric" min="0" step="1" value="${s.advance_payment || 0}">
</div>
<div class="field">
<label>その他手当</label>
<div id="adj-others">${others}</div>
<button class="btn-mini accent" id="btn-adj-add" type="button">＋ その他手当を追加</button>
</div>
<button class="btn-primary" id="btn-adj-save" type="button">調整項目を保存する</button>
<p class="hint" style="margin-top:10px">
調整項目はスタッフ用アプリと同じ staff テーブルに保存され、給与計算が使う現在値です。
ドリンクバックは月ごとに変わるので、その月の金額に書き換えてください（過去の月の計算にも同じ値が使われる現行方式です）。
</p>
</div>`;
$("pay-detail").scrollIntoView({ behavior: "smooth", block: "start"});
if (!est) { // 概算表示時はコピー・共有・印刷ボタンを出さない（概算を明細として出力しないため）
$("d-copy").addEventListener("click", async () => {
try { await navigator.clipboard.writeText(payslipTextFor(s, pAct)); toast("明細をコピーしました");}
catch (e) { toast("コピーできませんでした");}
});
$("d-share").addEventListener("click", async () => {
const text = payslipTextFor(s, pAct);
if (navigator.share) {
try { await navigator.share({ title: "給料支払明細書", text});} catch (e) { /* キャンセル時 */}
} else {
try { await navigator.clipboard.writeText(text); toast("共有機能がないためコピーしました");}
catch (e) { toast("共有できませんでした");}
}
});
$("d-print").addEventListener("click", () => printPayslip(s, pAct));
$("d-pdf").addEventListener("click", () => shareSlipPdf(slipObjFor(s, pAct),
`給料支払明細書_${view.y}年${view.m + 1}月分_${s.name}.pdf`,
`${s.name}さん、${view.y}年${view.m + 1}月分の給料支払明細書です。`));
}
$("btn-adj-add").addEventListener("click", () => {
const cur = collectOthers();
cur.push({ label: "", amount: 0 });
s.other_allowances = cur;
renderDetail(idx);
});
$("pay-detail").querySelectorAll("[data-other-del]").forEach((b) =>
b.addEventListener("click", () => {
const cur = collectOthers();
cur.splice(Number(b.dataset.otherDel), 1);
s.other_allowances = cur;
renderDetail(idx);
}));
$("btn-adj-save").addEventListener("click", async () => {
const num = (id) => {
const v = Number($(id).value);
return Number.isFinite(v) && v > 0? Math.round(v): 0;
};
const fields = {
drink_back: $("adj-drink")? num("adj-drink"): (s.drink_back || 0),
resident_tax: num("adj-resident"),
advance_payment: num("adj-advance"),
other_allowances: collectOthers().filter((o) => o.label !== "" || o.amount > 0)
};
const adjErr = await DB.updateStaffFields(s.id, fields);
if (adjErr) { toast("保存できませんでした。もう一度試してね"); return; }
Object.assign(s, fields);
toast(`${s.name}さんの調整項目を保存しました`);
await renderPayrolls(); // 金額が変わるため一覧・明細を再計算する
});
}
function collectOthers() {
// その他手当の入力行を [{label, amount}] に集める
const labels = $("pay-detail").querySelectorAll("[data-other-label]");
const amounts = $("pay-detail").querySelectorAll("[data-other-amount]");
const out = [];
labels.forEach((el, i) => {
const amount = Number(amounts[i].value);
out.push({ label: el.value.trim(), amount: Number.isFinite(amount) && amount > 0? Math.round(amount): 0});
});
return out;
}
function payslipTextFor(s, p) {
const L = [];
L.push(`給料支払明細書（${view.y}年${view.m + 1}月分）`);
L.push(`${s.name} 殿`);
L.push("");
L.push(`労働期間：${p.period}／労働日数：${p.days}日／労働時間：${fmtHM(p.workMin)}／所定時間外労働：${fmtHM(p.otMin + p.weekOtMin)}`);
L.push("");
visibleSlipItems(s.shop_name, p.earnings).forEach((e) => L.push(`${e.label}：${fmtYen(e.amount)}`));
L.push(`支給合計：${fmtYen(p.gross)}`);
L.push("");
visibleSlipItems(s.shop_name, p.deductions).forEach((d) => L.push(`${d.label}：${fmtYen(d.amount)}`));
L.push(`控除合計：${fmtYen(p.dedTotal)}`);
L.push(`差引支給額：${fmtYen(p.net)}`);
const siNoteTxt = companySiNote(s.name, p.gross, p.deductions);
if (siNoteTxt) L.push("", ...siNoteTxt.lines);
const [txtPayY, txtPayM] = payDateOf(view.y, view.m);
L.push(`支払予定日：${txtPayY}年${txtPayM + 1}月${PR.payDay}日`);
// 退勤なし・時刻異常の警告はコピー文面に含める
const warn = warnTextFor(p);
if (warn) L.push(warn);
L.push("株式会社H&Kグループ");
return L.join("\n");
}
function slipObjFor(s, p) {
return {
periodLabel: `${view.y}年${view.m + 1}月分`,
name: s.name,
shop: s.shop_name || "辛麺屋 物語 中町本店",
net: p.net,
payDateLabel: `支払予定日：${payDateOf(view.y, view.m)[0]}年${payDateOf(view.y, view.m)[1] + 1}月${PR.payDay}日`,
attendance: [["労働期間", p.period], ["労働日数", `${p.days}日`], ["労働時間", fmtHM(p.workMin)], ["所定時間外労働", fmtHM(p.otMin + p.weekOtMin)]],
earnings: visibleSlipItems(s.shop_name, p.earnings), gross: p.gross,
deductions: visibleSlipItems(s.shop_name, p.deductions), dedTotal: p.dedTotal,
};
}
function printPayslip(s, p) {
const w = window.open("", "_blank");
if (!w) { toast("ポップアップがブロックされました"); return;}
w.document.write(slipPrintDoc("給料支払明細書", slipHTML(slipObjFor(s, p))));
w.document.close();
}

// ---------- 税理士送付用の一括出力 ----------
// 概算（打刻なし・シフトからの計算）は出力に混ぜない。出力対象は打刻実績のあるスタッフのみ。
// 万一 payrolls に重複が混ざっても、税理士用PDF・CSV・コピー・印刷・メール合計へ
// 同じ人を二重に出さないよう staff.id で一意化する（2026-12-16 重複バグ対策）。
const actualPayrolls = () => {
const seen = new Set();
return payrolls.filter((x) => {
if (x.est || seen.has(x.staff.id)) return false;
seen.add(x.staff.id);
return true;
});
};
const PAYROLL_CSV_COLS = ["氏名", "労働日数", "労働時間", "所定時間外労働",
"基本給", "役職手当", "深夜手当", "みなし残業", "交通費", "ドリンクバック",
"所定時間外賃金", "所定時間外割増", "その他手当", "支給合計",
"健康保険料", "厚生年金", "雇用保険料", "所得税", "子ども・子育て支援金",
"前払金", "住民税", "控除合計", "差引支給額", "備考"];
const CSV_EARN_COLS = ["基本給", "役職手当", "深夜手当", "みなし残業", "交通費", "ドリンクバック", "所定時間外賃金", "所定時間外割増"];
const CSV_DED_COLS = ["健康保険料", "厚生年金", "雇用保険料", "所得税", "子ども・子育て支援金", "前払金", "住民税"];
function csvEarnOf(p, label) { const e = p.earnings.find((x) => x.label === label); return e? e.amount: 0; }
function csvDedOf(p, label) { const d = p.deductions.find((x) => x.label === label); return d? d.amount: 0; }
function csvOtherOf(p) { return p.earnings.filter((e) =>!CSV_EARN_COLS.includes(e.label)).reduce((a, e) => a + e.amount, 0); }
function payrollCsvRow(s, p) {
return [s.name, p.days, fmtHM(p.workMin), fmtHM(p.otMin + p.weekOtMin),
...CSV_EARN_COLS.map((c) => csvEarnOf(p, c)), csvOtherOf(p), p.gross,
...CSV_DED_COLS.map((c) => csvDedOf(p, c)), p.dedTotal, p.net, warnTextFor(p)];
}
function payrollCsvTotalRow() {
const sum = (fn) => actualPayrolls().reduce((a, x) => a + fn(x.p), 0);
return ["合計", sum((p) => p.days), "", "",
...CSV_EARN_COLS.map((c) => sum((p) => csvEarnOf(p, c))), sum(csvOtherOf), sum((p) => p.gross),
...CSV_DED_COLS.map((c) => sum((p) => csvDedOf(p, c))), sum((p) => p.dedTotal), sum((p) => p.net), ""];
}
function buildPayrollCsv() {
const escCsv = (v) => { const t = String(v); return /[",\n]/.test(t)? `"${t.replace(/"/g, '""')}"`: t;};
const lines = [PAYROLL_CSV_COLS.join(",")];
actualPayrolls().forEach(({ staff: s, p}) => lines.push(payrollCsvRow(s, p).map(escCsv).join(",")));
lines.push(payrollCsvTotalRow().map(escCsv).join(","));
return lines.join("\r\n");
}
function payrollAllText() {
const L = [`給与データ（${view.y}年${view.m + 1}月分）`, "株式会社H&Kグループ", ""];
actualPayrolls().forEach(({ staff: s, p}) => {
L.push(`■ ${s.name}`);
L.push(`労働日数：${p.days}日／労働時間：${fmtHM(p.workMin)}／所定時間外労働：${fmtHM(p.otMin + p.weekOtMin)}`);
visibleSlipItems(s.shop_name, p.earnings).forEach((e) => L.push(`${e.label}：${fmtYen(e.amount)}`));
L.push(`支給合計：${fmtYen(p.gross)}`);
visibleSlipItems(s.shop_name, p.deductions).forEach((d) => L.push(`${d.label}：${fmtYen(d.amount)}`));
L.push(`控除合計：${fmtYen(p.dedTotal)}`);
L.push(`差引支給額：${fmtYen(p.net)}`);
const warn = warnTextFor(p);
if (warn) L.push(warn);
L.push("");
});
return L.join("\n");
}
$("btn-csv").addEventListener("click", () => {
if (!payrolls.length) { toast("先に給与一覧を表示してね"); return;}
const blob = new Blob(["\uFEFF" + buildPayrollCsv()], { type: "text/csv;charset=utf-8"});
const a = document.createElement("a");
a.href = URL.createObjectURL(blob);
a.download = `給与データ_${view.y}年${view.m + 1}月分.csv`;
document.body.appendChild(a);
a.click();
a.remove();
setTimeout(() => URL.revokeObjectURL(a.href), 4000);
toast("CSVをダウンロードしました");
});
$("btn-copy-all").addEventListener("click", async () => {
if (!payrolls.length) { toast("先に給与一覧を表示してね"); return;}
try { await navigator.clipboard.writeText(payrollAllText()); toast("全員分をコピーしました");}
catch (e) { toast("コピーできませんでした");}
});
$("btn-share-all").addEventListener("click", async () => {
if (!payrolls.length) { toast("先に給与一覧を表示してね"); return;}
const text = payrollAllText();
if (navigator.share) {
try { await navigator.share({ title: "給与データ", text});} catch (e) { /* キャンセル時 */}
} else {
try { await navigator.clipboard.writeText(text); toast("共有機能がないためコピーしました");}
catch (e) { toast("共有できませんでした");}
}
});
$("btn-printall").addEventListener("click", () => {
if (!payrolls.length) { toast("先に給与一覧を表示してね"); return; }
printAllCalcSlips();
});
$("btn-all-pdf").addEventListener("click", (e) => {
const list = actualPayrolls();
if (!list.length) { toast("この月の計算データがありません"); return; }
shareAllSlipsPdf(list.map(({ staff: st, p }) => slipObjFor(st, p)),
`給料支払明細書_${view.y}年${view.m + 1}月分_全員分.pdf`,
`${view.y}年${view.m + 1}月分の給与明細（全${list.length}名分）です。`, e.currentTarget);
});

// ---------- 税理士へのメール送付 ----------
// 送信先はこの端末に保存する（localStorage）。アプリから直接は送らず、
// メール下書きを開くだけ。PDF・CSVの添付と送信は確認のうえ手動で行う。
const TAX_EMAIL_KEY = "hk_payroll_tax_email";
function syncTaxEmailInputs() {
const v = localStorage.getItem(TAX_EMAIL_KEY) || "";
document.querySelectorAll(".tax-email").forEach((el) => { if (el.value !== v) el.value = v; });
}
document.querySelectorAll(".tax-email").forEach((el) => {
el.addEventListener("input", () => {
localStorage.setItem(TAX_EMAIL_KEY, el.value.trim());
document.querySelectorAll(".tax-email").forEach((o) => { if (o !== el) o.value = el.value; });
});
});
syncTaxEmailInputs();
function taxMailBody(periodLabel, count, tGross, tDed, tNet) {
return [
"お世話になっております。株式会社H&Kグループの神坂です。",
"",
`${periodLabel}の給与明細（全${count}名分）を送付いたします。`,
"明細書PDF（全員分）と給与データCSVを添付しております。",
"",
`支給合計：${fmtYen(tGross)}`,
`控除合計：${fmtYen(tDed)}`,
`差引支給額合計：${fmtYen(tNet)}`,
"",
"ご確認のほど、よろしくお願いいたします。",
"",
"株式会社H&Kグループ",
"神坂 春貴",
].join("\n");
}
function openTaxMailDraft(subject, body) {
const to = (localStorage.getItem(TAX_EMAIL_KEY) || "").trim();
if (to && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) { toast("メールアドレスの形式を確認してね"); return; }
const url = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
window.location.href = url;
toast(to? "メール下書きを開きました。PDFとCSVを添付して確認してから送ってね"
: "メール下書きを開きました。宛先と添付（PDF・CSV）を入れて確認してから送ってね");
}
$("btn-tax-mail").addEventListener("click", () => {
const list = actualPayrolls();
if (!list.length) { toast("この月の計算データがありません"); return; }
const sum = (fn) => list.reduce((a, x) => a + fn(x.p), 0);
openTaxMailDraft(
`給与明細 ${view.y}年${view.m + 1}月分（株式会社H&Kグループ）`,
taxMailBody(`${view.y}年${view.m + 1}月分`, list.length, sum((p) => p.gross), sum((p) => p.dedTotal), sum((p) => p.net)));
});

// ---------- 月の売上入力 ----------
async function renderSales() {
const cur = await DB.getMonthlySales(view.y, view.m);
$("sales-current").textContent = cur == null? "未登録": fmtYen(cur);
if (document.activeElement!== $("sales-input"))
$("sales-input").value = cur == null? "": cur;
}
$("btn-sales-save").addEventListener("click", async () => {
const raw = $("sales-input").value;
const v = Number(raw);
if (raw === "" ||!Number.isFinite(v) || v < 0) { toast("売上（円）を数字で入れてね"); return;}
const sErr = await DB.setMonthlySales(view.y, view.m, Math.round(v));
if (sErr) { toast("売上を保存できませんでした。もう一度試してね"); return; }
toast(`${view.y}年${view.m + 1}月の売上を登録しました`);
await renderQuota();
await renderPayrolls(); // ノルマ判定が変わるため給与一覧も更新する
await renderSales();
});

// ============================================================
// 過去の給与実績（取り込み済みの確定明細）
// ============================================================
const hist = { y: 2026, m: 9 }; // 取り込み最終月（2026年10月）から表示
let histRows = [];
let histRenderSeq = 0;
async function renderHistory() {
const seq = ++histRenderSeq;
const card = $("hist-card");
if (DEMO) { card.style.display = "none"; return; }
$("hist-month-title").textContent = `${hist.y}年${hist.m + 1}月分`;
const rows = await DB.listPayrollHistory(hist.y, hist.m);
if (seq !== histRenderSeq) return; // 古い月の結果で上書きしない
histRows = rows;
$("hist-detail").innerHTML = "";
if (!histRows.length) {
$("hist-list").innerHTML = `<p class="hint">この月の実績データはありません。</p>`;
$("hist-totals").innerHTML = "";
notifyReadError();
return;
}
$("hist-list").innerHTML = histRows.map((r, i) =>
`<button type="button" class="adm-pay-row" data-hist-idx="${i}">
<span><span class="pname">${esc(r.name)}</span><br>
<span class="adm-pay-sub">${esc(r.shop || "")}／支給 ${fmtYen(r.gross)}／控除 ${fmtYen(r.ded_total)}</span></span>
<span class="pnet">${fmtYen(r.net)}</span>
</button>`).join("");
$("hist-list").querySelectorAll("[data-hist-idx]").forEach((b) =>
b.addEventListener("click", () => renderHistDetail(Number(b.dataset.histIdx))));
const tG = histRows.reduce((a, r) => a + r.gross, 0);
const tD = histRows.reduce((a, r) => a + r.ded_total, 0);
const tN = histRows.reduce((a, r) => a + r.net, 0);
const tGK = histRows.filter((r) => shopGroup(r.shop) === "kara").reduce((a, r) => a + r.gross, 0);
const tGB = histRows.filter((r) => shopGroup(r.shop) === "bar").reduce((a, r) => a + r.gross, 0);
const tGO = histRows.filter((r) => shopGroup(r.shop) === "other").reduce((a, r) => a + r.gross, 0);
$("hist-totals").innerHTML =
`<div class="t-row"><span>支給（辛麺屋 物語）</span><span>${fmtYen(tGK)}</span></div>` +
`<div class="t-row"><span>支給（BAR OK ROCK）</span><span>${fmtYen(tGB)}</span></div>` +
(tGO? `<div class="t-row"><span>支給（所属なし）</span><span>${fmtYen(tGO)}</span></div>`: "") +
`<div class="t-row"><span>支給合計（全員）</span><span>${fmtYen(tG)}</span></div>` +
`<div class="t-row"><span>控除合計（全員）</span><span>${fmtYen(tD)}</span></div>` +
`<div class="t-row t-net"><span>差引支給額（全員）</span><span>${fmtYen(tN)}</span></div>`;
notifyReadError();
}
function histTextFor(r) {
const L = [];
L.push(`給料支払明細書（${hist.y}年${hist.m + 1}月分）`);
L.push(`${r.name} 殿`);
L.push("");
L.push(`労働日数：${r.days == null? "―": `${r.days}日`}／労働時間：${r.work_min == null? "―": fmtHM(r.work_min)}／所定時間外労働：${r.ot_min == null? "―": fmtHM(r.ot_min)}`);
L.push("");
visibleHistEntries(r.shop, r.pay).forEach(([k, v]) => L.push(`${k}：${fmtYen(v)}`));
L.push(`支給合計：${fmtYen(r.gross)}`);
L.push("");
visibleHistEntries(r.shop, r.ded).forEach(([k, v]) => L.push(`${k}：${fmtYen(v)}`));
L.push(`控除合計：${fmtYen(r.ded_total)}`);
L.push(`差引支給額：${fmtYen(r.net)}`);
const siNoteHist = companySiNote(r.name, r.gross, Object.entries(r.ded || {}).map(([label, amount]) => ({ label, amount })));
if (siNoteHist) L.push("", ...siNoteHist.lines);
L.push("株式会社H&Kグループ");
return L.join("\n");
}
function slipObjHist(r) {
const lastDay = new Date(hist.y, hist.m + 1, 0).getDate();
const toItems = (obj) => visibleHistEntries(r.shop, obj).map(([k, v]) => ({ label: k, amount: v }));
return {
periodLabel: `${hist.y}年${hist.m + 1}月分`,
name: r.name,
shop: r.shop || "",
net: r.net,
attendance: [["労働期間", `${hist.y}年${hist.m + 1}月1日〜${hist.m + 1}月${lastDay}日`], ["労働日数", r.days == null? "―": `${r.days}日`], ["労働時間", r.work_min == null? "―": fmtHM(r.work_min)], ["所定時間外労働", r.ot_min == null? "―": fmtHM(r.ot_min)]],
earnings: toItems(r.pay), gross: r.gross,
deductions: toItems(r.ded), dedTotal: r.ded_total,
};
}
function printHistSlip(r) {
const w = window.open("", "_blank");
if (!w) { toast("ポップアップがブロックされました"); return; }
w.document.write(slipPrintDoc("給料支払明細書", slipHTML(slipObjHist(r))));
w.document.close();
}
async function shareText(title, text) {
if (navigator.share) {
try { await navigator.share({ title, text }); } catch (e) { /* キャンセル時は何もしない */ }
} else {
try { await navigator.clipboard.writeText(text); toast("共有機能がないためコピーしました"); }
catch (e) { toast("共有できませんでした"); }
}
}
function buildHistCsv() {
const payLabels = [], dedLabels = [];
histRows.forEach((r) => {
Object.keys(r.pay || {}).forEach((k) => { if (!payLabels.includes(k)) payLabels.push(k); });
Object.keys(r.ded || {}).forEach((k) => { if (!dedLabels.includes(k)) dedLabels.push(k); });
});
const cols = ["氏名", "所属", "労働日数", "労働時間", "所定時間外労働",
...payLabels.map((k) => `支給:${k}`), "支給合計", ...dedLabels.map((k) => `控除:${k}`), "控除合計", "差引支給額", "備考"];
const escCsv = (v) => `"${String(v == null? "": v).replace(/"/g, '""')}"`;
const lines = [cols.join(",")];
histRows.forEach((r) => {
const row = [r.name, r.shop || "", r.days == null? "": r.days, r.work_min == null? "": fmtHM(r.work_min), r.ot_min == null? "": fmtHM(r.ot_min),
...payLabels.map((k) => (r.pay || {})[k] == null? "": (r.pay || {})[k]), r.gross,
...dedLabels.map((k) => (r.ded || {})[k] == null? "": (r.ded || {})[k]), r.ded_total, r.net, r.note || ""];
lines.push(row.map(escCsv).join(","));
});
const sumCol = (fn) => histRows.reduce((a, r) => a + fn(r), 0);
lines.push(["合計", "", sumCol((r) => r.days || 0), "", "",
...payLabels.map((k) => sumCol((r) => (r.pay || {})[k] || 0)), sumCol((r) => r.gross),
...dedLabels.map((k) => sumCol((r) => (r.ded || {})[k] || 0)), sumCol((r) => r.ded_total), sumCol((r) => r.net), ""].map(escCsv).join(","));
return lines.join("\r\n");
}
$("btn-hist-csv").addEventListener("click", () => {
if (!histRows.length) { toast("この月の実績がありません"); return; }
const blob = new Blob(["\uFEFF" + buildHistCsv()], { type: "text/csv;charset=utf-8" });
const a = document.createElement("a");
a.href = URL.createObjectURL(blob);
a.download = `給与実績_${hist.y}年${hist.m + 1}月分.csv`;
a.click();
URL.revokeObjectURL(a.href);
toast("CSVを出しました");
});
$("btn-hist-copy").addEventListener("click", async () => {
if (!histRows.length) { toast("この月の実績がありません"); return; }
const text = histRows.map((r) => histTextFor(r)).join("\n\n--------------------\n\n");
try { await navigator.clipboard.writeText(text); toast("全員分をコピーしました"); }
catch (e) { toast("コピーできませんでした"); }
});
$("btn-hist-share").addEventListener("click", async () => {
if (!histRows.length) { toast("この月の実績がありません"); return; }
const text = histRows.map((r) => histTextFor(r)).join("\n\n--------------------\n\n");
await shareText("給与実績", text);
});
$("btn-hist-tax-mail").addEventListener("click", () => {
if (!histRows.length) { toast("この月の実績がありません"); return; }
const sum = (fn) => histRows.reduce((a, r) => a + fn(r), 0);
openTaxMailDraft(
`給与明細 ${hist.y}年${hist.m + 1}月分（株式会社H&Kグループ）`,
taxMailBody(`${hist.y}年${hist.m + 1}月分`, histRows.length, sum((r) => r.gross), sum((r) => r.ded_total), sum((r) => r.net)));
});

function renderHistDetail(idx) {
const r = histRows[idx];
if (!r) return;
const row = (label, val) => `<tr><td>${esc(label)}</td><td class="num">${esc(val)}</td></tr>`;
const items = (obj) => visibleHistEntries(r.shop, obj).map(([k, v]) => row(k, fmtYen(v))).join("");
const lastDay = new Date(hist.y, hist.m + 1, 0).getDate();
const toItems = (obj) => visibleHistEntries(r.shop, obj).map(([k, v]) => ({ label: k, amount: v }));
$("hist-detail").innerHTML = slipHTML({
periodLabel: `${hist.y}年${hist.m + 1}月分（実績）`,
name: r.name,
shop: r.shop || "",
net: r.net,
attendance: [["労働期間", `${hist.y}年${hist.m + 1}月1日〜${hist.m + 1}月${lastDay}日`], ["労働日数", r.days == null? "―": `${r.days}日`], ["労働時間", r.work_min == null? "―": fmtHM(r.work_min)], ["所定時間外労働", r.ot_min == null? "―": fmtHM(r.ot_min)]],
earnings: toItems(r.pay), gross: r.gross,
deductions: toItems(r.ded), dedTotal: r.ded_total,
}) + `
<div class="pay-actions">
<button class="btn-share" id="hist-copy" type="button">明細をコピー</button>
<button class="btn-share alt" id="hist-share" type="button">共有する</button>
</div>
<button class="btn-primary" id="hist-pdf" type="button" style="width:100%">明細書PDFをスタッフへ送る</button>
<p class="hint" style="margin-top:6px">共有シートが開きます。LINEやメールでそのスタッフ本人へ送ってください。</p>
<button class="btn-ghost" id="hist-print" type="button" style="width:100%;margin-top:10px">明細を印刷する</button>
<div class="pay-actions">
<button class="btn-share" id="hist-edit" type="button">編集する</button>
<button class="btn-share alt" id="hist-del" type="button">削除する</button>
</div>
<button class="btn-ghost" id="hist-close" type="button" style="width:100%;margin-top:12px">閉じる</button>`;
$("hist-close").addEventListener("click", () => { $("hist-detail").innerHTML = ""; });
$("hist-copy").addEventListener("click", async () => {
try { await navigator.clipboard.writeText(histTextFor(r)); toast("明細をコピーしました"); }
catch (e) { toast("コピーできませんでした"); }
});
$("hist-share").addEventListener("click", () => shareText("給料支払明細書", histTextFor(r)));
$("hist-print").addEventListener("click", () => printHistSlip(r));
$("hist-pdf").addEventListener("click", () => shareSlipPdf(slipObjHist(r),
`給料支払明細書_${hist.y}年${hist.m + 1}月分_${r.name}.pdf`,
`${r.name}さん、${hist.y}年${hist.m + 1}月分の給料支払明細書です。`));
$("hist-edit").addEventListener("click", () => { showMainView("manual"); openManualForm(r); });
$("hist-del").addEventListener("click", async () => {
if (!confirm(`${r.name}さんの${hist.y}年${hist.m + 1}月分の実績を削除しますか？`)) return;
const err = await DB.deletePayrollHistory(r.id);
if (err) { toast("削除できませんでした"); return; }
toast("削除しました");
await renderHistory();
await refreshHistSide();
});
$("hist-detail").scrollIntoView({ behavior: "smooth", block: "start" });
}
function shiftHist(delta) {
hist.m += delta;
if (hist.m < 0) { hist.m = 11; hist.y--; }
if (hist.m > 11) { hist.m = 0; hist.y++; }
}
$("hist-prev").addEventListener("click", async () => { shiftHist(-1); await renderHistory(); });
$("hist-next").addEventListener("click", async () => { shiftHist(1); await renderHistory(); });

// ============================================================
// 従業員ページ・賃金台帳・給料の合計
// ============================================================
let histAll = [];
const normName = (n) => (n || "").replace(/\s/g, "");
async function refreshHistSide() {
if (DEMO) { $("people-card").style.display = "none"; $("summary-card").style.display = "none"; document.querySelectorAll(".real-only").forEach((el) => { el.style.display = "none"; }); renderMonths(); renderSlipMonths(); return; }
histAll = await DB.listPayrollHistoryAll();
renderPeople();
renderSummary();
renderMonths();
renderSlipMonths();
}
function peopleIndex() {
const map = new Map();
(allStaff || []).forEach((s) => {
if (s.role === "kiosk") return;
map.set(normName(s.name), { key: normName(s.name), name: s.name, staff: s, rows: [], latest: "" });
});
histAll.forEach((r) => {
const k = normName(r.name);
if (!map.has(k)) map.set(k, { key: k, name: r.name, staff: null, rows: [], latest: "" });
const p = map.get(k);
p.rows.push(r);
if (r.month > p.latest) { p.latest = r.month; p.name = p.staff? p.staff.name: r.name; }
});
const arr = [...map.values()];
arr.sort((a, b) => {
const ao = a.staff? a.staff.sort_order: 999, bo = b.staff? b.staff.sort_order: 999;
if (ao !== bo) return ao - bo;
return b.latest.localeCompare(a.latest);
});
return arr;
}
// 実績のみに名前がある人のうち、現役と分かっている人（神坂さん確認 2026-11-28）
const CURRENT_EXTRA = { "野々口隼斗": "現役（BAR・週末）", "野々口隼人": "現役（BAR・週末）", "黒崎海斗": "現役（BAR・週末）", "黒崎かいと": "現役（BAR・週末）" };
function personBadge(p) {
if (p.staff) return p.staff.active === false? "退職": "在籍中";
return CURRENT_EXTRA[normName(p.name)] || "過去のスタッフ";
}
function personDept(p) {
if (p.staff) return shopGroup(p.staff.shop_name || p.staff.shop);
let kara = 0, bar = 0;
p.rows.forEach((r) => { const g = shopGroup(r.shop); if (g === "kara") kara++; else if (g === "bar") bar++; });
return bar > kara? "bar": kara > 0? "kara": "other";
}
function renderPeople() {
const arr = peopleIndex();
const groups = { kara: [], bar: [], other: [] };
arr.forEach((p, i) => groups[personDept(p)].push([p, i]));
$("people-list").innerHTML = ["kara", "bar", "other"].map((g) => {
if (!groups[g].length) return "";
return `<h3 class="sec-label">${DEPT_LABEL[g]}</h3>` + groups[g].map(([p, i]) => {
const last = p.rows[0];
return `<button type="button" class="adm-pay-row" data-people-idx="${i}">
<span><span class="pname">${esc(p.name)}</span> <span class="badge-mini">${personBadge(p)}</span><br>
<span class="adm-pay-sub">${p.rows.length? `明細 ${p.rows.length}件／直近 ${p.latest.slice(0, 4)}年${Number(p.latest.slice(5, 7))}月 差引 ${fmtYen(last? last.net: 0)}`: "過去の明細なし"}</span></span>
<span class="pnet" style="font-size:1rem;color:var(--ink)">›</span>
</button>`;
}).join("");
}).join("") || `<p class="hint">従業員がいません。</p>`;
$("people-list").querySelectorAll("[data-people-idx]").forEach((b) =>
b.addEventListener("click", () => renderPerson(arr[Number(b.dataset.peopleIdx)])));
}
function ledgerCsv(p) {
const escCsv = (v) => `"${String(v == null? "": v).replace(/"/g, '""')}"`;
const lines = [["氏名", "年月", "労働日数", "労働時間", "所定時間外労働", "支給合計", "控除合計", "差引支給額"].join(",")];
[...p.rows].sort((a, b) => a.month.localeCompare(b.month)).forEach((r) => {
lines.push([p.name, `${r.month.slice(0, 4)}年${Number(r.month.slice(5, 7))}月`, r.days == null? "": r.days,
r.work_min == null? "": fmtHM(r.work_min), r.ot_min == null? "": fmtHM(r.ot_min), r.gross, r.ded_total, r.net].map(escCsv).join(","));
});
return lines.join("\r\n");
}
function printLedger(p) {
const w = window.open("", "_blank");
if (!w) { toast("ポップアップがブロックされました"); return; }
const rows = [...p.rows].sort((a, b) => a.month.localeCompare(b.month));
const trs = rows.map((r) =>
`<tr><td>${r.month.slice(0, 4)}年${Number(r.month.slice(5, 7))}月</td><td class="num">${r.days == null? "―": `${r.days}日`}</td><td class="num">${r.work_min == null? "―": fmtHM(r.work_min)}</td><td class="num">${r.ot_min == null? "―": fmtHM(r.ot_min)}</td><td class="num">${fmtYen(r.gross)}</td><td class="num">${fmtYen(r.ded_total)}</td><td class="num">${fmtYen(r.net)}</td></tr>`).join("");
const tG = rows.reduce((a, r) => a + r.gross, 0), tD = rows.reduce((a, r) => a + r.ded_total, 0), tN = rows.reduce((a, r) => a + r.net, 0);
w.document.write(`<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">
<title>賃金台帳</title><style>
@page{size:A4 landscape;margin:12mm}
body{font-family:"Hiragino Sans","Noto Sans JP",sans-serif;color:#222;font-size:12px}
h1{font-size:18px;text-align:center;margin:0 0 10px}
.name{font-size:14px;font-weight:700;margin:8px 0}
table{width:100%;border-collapse:collapse}
th,td{border:1px solid #888;padding:5px 8px}
th{background:#F2F2F2}
td.num{text-align:right}
tr.total td{font-weight:800;background:#F2F2F2}
.foot{text-align:right;margin-top:20px;font-weight:700}
</style></head><body>
<h1>賃金台帳</h1>
<div class="name">${esc(p.name)} 殿</div>
<table>
<tr><th>年月</th><th>労働日数</th><th>労働時間</th><th>所定時間外</th><th>支給合計</th><th>控除合計</th><th>差引支給額</th></tr>
${trs}
<tr class="total"><td>合計</td><td></td><td></td><td></td><td class="num">${fmtYen(tG)}</td><td class="num">${fmtYen(tD)}</td><td class="num">${fmtYen(tN)}</td></tr>
</table>
<div class="foot">株式会社H&Kグループ</div>
<script>window.onload=()=>setTimeout(()=>window.print(),300)<\/script>
</body></html>`);
w.document.close();
}
function renderPerson(p) {
if (!p) return;
const rows = [...p.rows].sort((a, b) => b.month.localeCompare(a.month));
const tG = rows.reduce((a, r) => a + r.gross, 0), tD = rows.reduce((a, r) => a + r.ded_total, 0), tN = rows.reduce((a, r) => a + r.net, 0);
$("person-detail").innerHTML = `
<div class="card" style="margin-top:16px">
<h2>${esc(p.name)} <span class="badge-mini">${personBadge(p)}</span></h2>
${p.staff? `<p class="hint">${esc(p.staff.shop_name || "")}${p.staff.employment_type? `／${esc(p.staff.employment_type)}`: ""}${p.staff.position_title? `／${esc(p.staff.position_title)}`: ""}／入社日：${p.staff.hire_date || "未登録"}${p.staff.retire_date? `／退職日：${p.staff.retire_date}`: ""}${p.staff.job_type? `／${esc(p.staff.job_type)}`: ""}${p.staff.profile_note? `／${esc(p.staff.profile_note)}`: ""}</p>`: ""}
<div class="pay-totals">
<div class="t-row"><span>期間の支給合計（${rows.length}件）</span><span>${fmtYen(tG)}</span></div>
<div class="t-row"><span>期間の控除合計</span><span>${fmtYen(tD)}</span></div>
<div class="t-row t-net"><span>期間の差引合計</span><span>${fmtYen(tN)}</span></div>
</div>
<h3 class="form-h">月ごとの明細（賃金台帳）</h3>
${rows.map((r) =>
`<button type="button" class="adm-pay-row" data-prow="${r.id}">
<span><span class="pname">${r.month.slice(0, 4)}年${Number(r.month.slice(5, 7))}月分</span><br>
<span class="adm-pay-sub">${r.days == null? "": `${r.days}日／`}${r.work_min == null? "": fmtHM(r.work_min)}／支給 ${fmtYen(r.gross)}</span></span>
<span class="pnet">${fmtYen(r.net)}</span>
</button>`).join("") || `<p class="hint">過去の明細はまだありません。</p>`}
<div class="pay-actions">
<button class="btn-share" id="person-print" type="button">台帳を印刷・PDF</button>
<button class="btn-share alt" id="person-csv" type="button">台帳CSVを出す</button>
</div>
${p.staff? `<button class="btn-ghost" id="person-settings" type="button" style="width:100%">この人の設定を開く</button>`: ""}
<button class="btn-ghost" id="person-close" type="button" style="width:100%;margin-top:10px">閉じる</button>
</div>`;
$("person-detail").querySelectorAll("[data-prow]").forEach((b) =>
b.addEventListener("click", async () => {
const r = rows.find((x) => x.id === b.dataset.prow);
if (!r) return;
hist.y = Number(r.month.slice(0, 4)); hist.m = Number(r.month.slice(5, 7)) - 1;
await renderHistory();
const idx = histRows.findIndex((x) => x.id === r.id);
if (idx >= 0) { showMainView("history"); renderHistDetail(idx); setTimeout(() => $("hist-detail").scrollIntoView({ behavior: "smooth", block: "start" }), 60); }
}));
$("person-print").addEventListener("click", () => printLedger(p));
$("person-csv").addEventListener("click", () => {
const blob = new Blob(["\uFEFF" + ledgerCsv(p)], { type: "text/csv;charset=utf-8" });
const a = document.createElement("a");
a.href = URL.createObjectURL(blob);
a.download = `賃金台帳_${p.name}.csv`;
a.click();
URL.revokeObjectURL(a.href);
toast("CSVを出しました");
});
const setBtn = $("person-settings");
if (setBtn) setBtn.addEventListener("click", () => {
const idx = allStaff.findIndex((x) => x.id === p.staff.id);
if (idx >= 0) { showMainView("settings"); renderSettingsForm(idx); }
});
$("person-close").addEventListener("click", () => { $("person-detail").innerHTML = ""; });
$("person-detail").scrollIntoView({ behavior: "smooth", block: "start" });
}
function shopGroup(shop) {
const t = String(shop || "");
if (t.includes("BAR")) return "bar";
if (t.includes("辛麺")) return "kara";
return "other";
}
const DEPT_LABEL = { kara: "辛麺屋 物語", bar: "BAR OK ROCK", other: "その他" };
function histByMonth() {
const byMonth = new Map();
histAll.forEach((r) => {
const k = r.month.slice(0, 7);
if (!byMonth.has(k)) byMonth.set(k, { count: 0, gross: 0, ded: 0, net: 0 });
const o = byMonth.get(k);
o.count++; o.gross += r.gross; o.ded += r.ded_total; o.net += r.net;
const g = shopGroup(r.shop);
if (g === "kara") { o.karaGross = (o.karaGross || 0) + r.gross; o.karaNet = (o.karaNet || 0) + r.net; }
if (g === "bar") { o.barGross = (o.barGross || 0) + r.gross; o.barNet = (o.barNet || 0) + r.net; }
if (g === "other") { o.otherGross = (o.otherGross || 0) + r.gross; o.otherNet = (o.otherNet || 0) + r.net; }
});
return byMonth;
}
function yearHeads(items, yearOf, rowHtml) {
let out = "", last = "";
items.forEach((it) => {
const y = yearOf(it);
if (y !== last) { out += `<h4 class="year-label">${y}年</h4>`; last = y; }
out += rowHtml(it);
});
return out;
}
function renderMonths() {
const now = new Date();
const endIdx = now.getFullYear() * 12 + now.getMonth() + 1; // 来月まで（年またぎ対応）
const calc = [];
let y = 2026, m = 10; // 2026年11月から
while (y * 12 + m <= endIdx) {
calc.push([y, m]);
m++; if (m > 11) { m = 0; y++; }
}
calc.reverse();
$("months-calc").innerHTML = yearHeads(calc, (c) => String(c[0]), ([yy, mm]) =>
`<button type="button" class="folder-row" data-calc-y="${yy}" data-calc-m="${mm}">
<span class="folder-ico">▸</span><span class="folder-name">${yy}年${mm + 1}月分</span>
<span class="folder-sub">計算</span><span class="menu-arrow">›</span></button>`);
$("months-calc").querySelectorAll("[data-calc-y]").forEach((b) =>
b.addEventListener("click", async () => {
view.y = Number(b.dataset.calcY); view.m = Number(b.dataset.calcM);
await renderAll();
showMainView("payroll");
}));
const byMonth = histByMonth();
const keys = [...byMonth.keys()].sort().reverse();
$("months-done").innerHTML = keys.length? yearHeads(keys, (k) => k.slice(0, 4), (k) => {
const o = byMonth.get(k);
return `<button type="button" class="folder-row" data-done-k="${k}">
<span class="folder-ico">▸</span><span class="folder-name">${k.slice(0, 4)}年${Number(k.slice(5, 7))}月分</span>
<span class="folder-sub">${o.count}件／差引 ${fmtYen(o.net)}</span><span class="menu-arrow">›</span></button>`;
}): `<p class="hint">まだありません。</p>`;
$("months-done").querySelectorAll("[data-done-k]").forEach((b) =>
b.addEventListener("click", async () => {
const [yy, mm] = b.dataset.doneK.split("-").map(Number);
hist.y = yy; hist.m = mm - 1;
await renderHistory();
showMainView("history");
}));
}
$("btn-months-manual").addEventListener("click", () => showMainView("manual"));

function renderSummary() {
const byMonth = histByMonth();
const keys = [...byMonth.keys()].sort().reverse();
const tG = histAll.reduce((a, r) => a + r.gross, 0), tD = histAll.reduce((a, r) => a + r.ded_total, 0), tN = histAll.reduce((a, r) => a + r.net, 0);
const yearOf = (k) => k.slice(0, 4);
const yearSum = (y) => keys.filter((k) => yearOf(k) === y).reduce((a, k) => {
const o = byMonth.get(k);
a.count += o.count; a.kara += o.karaGross || 0; a.bar += o.barGross || 0; a.other += o.otherGross || 0; a.gross += o.gross; a.net += o.net;
return a;
}, { count: 0, kara: 0, bar: 0, other: 0, gross: 0, net: 0 });
let lastYear = "";
let monthsHtml = "";
keys.forEach((k) => {
const o = byMonth.get(k);
const y = yearOf(k);
if (y !== lastYear) {
if (lastYear) { const s = yearSum(lastYear); monthsHtml += `<div class="t-row year-sum"><span>${lastYear}年の合計（${s.count}件）</span><span style="text-align:right">辛麺屋 ${fmtYen(s.kara)}／BAR ${fmtYen(s.bar)}${s.other? `／所属なし ${fmtYen(s.other)}`: ""}<br>支給 ${fmtYen(s.gross)}／差引 <b>${fmtYen(s.net)}</b></span></div>`; }
monthsHtml += `<h4 class="year-label">${y}年</h4>`;
lastYear = y;
}
monthsHtml += `<div class="t-row" style="padding:10px 0;border-bottom:1px solid var(--line)">
<span>${Number(k.slice(5, 7))}月（${o.count}件）</span>
<span style="text-align:right">辛麺屋 支給 ${fmtYen(o.karaGross || 0)}<br>BAR 支給 ${fmtYen(o.barGross || 0)}${o.otherGross? `<br>所属なし 支給 ${fmtYen(o.otherGross)}`: ""}<br>合計 支給 ${fmtYen(o.gross)}／差引 <b>${fmtYen(o.net)}</b></span></div>`;
});
if (lastYear) { const s = yearSum(lastYear); monthsHtml += `<div class="t-row year-sum"><span>${lastYear}年の合計（${s.count}件）</span><span style="text-align:right">辛麺屋 ${fmtYen(s.kara)}／BAR ${fmtYen(s.bar)}${s.other? `／所属なし ${fmtYen(s.other)}`: ""}<br>支給 ${fmtYen(s.gross)}／差引 <b>${fmtYen(s.net)}</b></span></div>`; }
$("summary-body").innerHTML =
monthsHtml +
`<div class="pay-totals" style="margin-top:12px">
<div class="t-row"><span>辛麺屋 物語の支給合計（全期間）</span><span>${fmtYen(histAll.filter((r) => shopGroup(r.shop) === "kara").reduce((a, r) => a + r.gross, 0))}</span></div>
<div class="t-row"><span>BAR OK ROCKの支給合計（全期間）</span><span>${fmtYen(histAll.filter((r) => shopGroup(r.shop) === "bar").reduce((a, r) => a + r.gross, 0))}</span></div>
${histAll.some((r) => shopGroup(r.shop) === "other")? `<div class="t-row"><span>所属なしの支給合計（全期間）</span><span>${fmtYen(histAll.filter((r) => shopGroup(r.shop) === "other").reduce((a, r) => a + r.gross, 0))}</span></div>`: ""}
<div class="t-row"><span>全期間の支給合計</span><span>${fmtYen(tG)}</span></div>
<div class="t-row"><span>全期間の控除合計</span><span>${fmtYen(tD)}</span></div>
<div class="t-row t-net"><span>全期間の差引合計</span><span>${fmtYen(tN)}</span></div>
</div>
<button class="btn-ghost" id="summary-csv" type="button" style="width:100%;margin-top:12px">月別合計をCSVで出す</button>`;
$("summary-csv").addEventListener("click", () => {
const escCsv = (v) => `"${String(v == null? "": v).replace(/"/g, '""')}"`;
const lines = [["年月", "件数", "辛麺屋支給", "BAR支給", "所属なし支給", "支給合計", "控除合計", "差引合計"].join(",")];
[...byMonth.keys()].sort().forEach((k) => {
const o = byMonth.get(k);
lines.push([`${k.slice(0, 4)}年${Number(k.slice(5, 7))}月`, o.count, o.karaGross || 0, o.barGross || 0, o.otherGross || 0, o.gross, o.ded, o.net].map(escCsv).join(","));
});
const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
const a = document.createElement("a");
a.href = URL.createObjectURL(blob);
a.download = "給料の合計_月別.csv";
a.click();
URL.revokeObjectURL(a.href);
toast("CSVを出しました");
});
}
function printAllCalcSlips() {
if (!actualPayrolls().length) { toast("この月の計算データがありません"); return; }
const w = window.open("", "_blank");
if (!w) { toast("ポップアップがブロックされました"); return; }
const slip = ({ staff: s, p }) => slipHTML({
periodLabel: `${view.y}年${view.m + 1}月分`,
name: s.name,
shop: s.shop_name || "辛麺屋 物語 中町本店",
net: p.net,
payDateLabel: `支払予定日：${payDateOf(view.y, view.m)[0]}年${payDateOf(view.y, view.m)[1] + 1}月${PR.payDay}日`,
attendance: [["労働期間", p.period], ["労働日数", `${p.days}日`], ["労働時間", fmtHM(p.workMin)], ["所定時間外労働", fmtHM(p.otMin + p.weekOtMin)]],
earnings: visibleSlipItems(s.shop_name, p.earnings), gross: p.gross,
deductions: visibleSlipItems(s.shop_name, p.deductions), dedTotal: p.dedTotal,
});
w.document.write(slipPrintDoc("給料支払明細書（全員分）", actualPayrolls().map(slip).join("")));
w.document.close();
}
function renderSlipMonths() {
const now = new Date();
const endIdx = now.getFullYear() * 12 + now.getMonth() + 1;
const calc = [];
let y = 2026, m = 10;
while (y * 12 + m <= endIdx) {
calc.push([y, m]);
m++; if (m > 11) { m = 0; y++; }
}
calc.reverse();
$("slips-calc").innerHTML = yearHeads(calc, (c) => String(c[0]), ([yy, mm]) =>
`<button type="button" class="folder-row" data-scalc-y="${yy}" data-scalc-m="${mm}">
<span class="folder-ico">▸</span><span class="folder-name">${yy}年${mm + 1}月分</span>
<span class="folder-sub">計算</span><span class="menu-arrow">›</span></button>`);
$("slips-calc").querySelectorAll("[data-scalc-y]").forEach((b) =>
b.addEventListener("click", async () => {
view.y = Number(b.dataset.scalcY); view.m = Number(b.dataset.scalcM);
await renderAll();
printAllCalcSlips();
}));
const byMonth = histByMonth();
const keys = [...byMonth.keys()].sort().reverse();
$("slips-done").innerHTML = keys.length? yearHeads(keys, (k) => k.slice(0, 4), (k) => {
const o = byMonth.get(k);
return `<button type="button" class="folder-row" data-sdone-k="${k}">
<span class="folder-ico">▸</span><span class="folder-name">${k.slice(0, 4)}年${Number(k.slice(5, 7))}月分</span>
<span class="folder-sub">${o.count}件</span><span class="menu-arrow">›</span></button>`;
}): `<p class="hint">まだありません。</p>`;
$("slips-done").querySelectorAll("[data-sdone-k]").forEach((b) =>
b.addEventListener("click", async () => {
const [yy, mm] = b.dataset.sdoneK.split("-").map(Number);
hist.y = yy; hist.m = mm - 1;
await renderHistory();
printAllHistSlips();
}));
}
function printAllHistSlips() {
if (!histRows.length) { toast("この月の実績がありません"); return; }
const w = window.open("", "_blank");
if (!w) { toast("ポップアップがブロックされました"); return; }
const lastDay = new Date(hist.y, hist.m + 1, 0).getDate();
const slip = (r) => {
const toItems = (obj) => visibleHistEntries(r.shop, obj).map(([k, v]) => ({ label: k, amount: v }));
return slipHTML({
periodLabel: `${hist.y}年${hist.m + 1}月分（実績）`,
name: r.name,
shop: r.shop || "",
net: r.net,
attendance: [["労働期間", `${hist.y}年${hist.m + 1}月1日〜${hist.m + 1}月${lastDay}日`], ["労働日数", r.days == null? "―": `${r.days}日`], ["労働時間", r.work_min == null? "―": fmtHM(r.work_min)], ["所定時間外労働", r.ot_min == null? "―": fmtHM(r.ot_min)]],
earnings: toItems(r.pay), gross: r.gross,
deductions: toItems(r.ded), dedTotal: r.ded_total,
});
};
w.document.write(slipPrintDoc("給料支払明細書まとめ", histRows.map(slip).join("")));
w.document.close();
}
$("btn-hist-printall").addEventListener("click", printAllHistSlips);
$("btn-hist-all-pdf").addEventListener("click", (e) => {
if (!histRows.length) { toast("この月の実績がありません"); return; }
shareAllSlipsPdf(histRows.map((r) => slipObjHist(r)),
`給料支払明細書_${hist.y}年${hist.m + 1}月分_全員分.pdf`,
`${hist.y}年${hist.m + 1}月分の給与明細（全${histRows.length}名分）です。`, e.currentTarget);
});

// ============================================================
// スタッフ設定（プロフィール＋給与設定）
// ============================================================
let allStaff = [];
async function renderSettings() {
if (DEMO) { $("staff-settings-list").innerHTML = `<p class="hint">デモモードでは使えません。</p>`; return; }
allStaff = (await DB.listAllStaff()).filter((s) => !isOwnerRow(s));
const setGroups = { kara: [], bar: [], other: [] };
allStaff.forEach((s, i) => setGroups[shopGroup(s.shop_name || s.shop)].push([s, i]));
$("staff-settings-list").innerHTML = ["kara", "bar", "other"].map((g) => {
if (!setGroups[g].length) return "";
return `<h3 class="sec-label">${DEPT_LABEL[g]}</h3>` + setGroups[g].map(([s, i]) =>
`<button type="button" class="adm-pay-row" data-set-idx="${i}">
<span><span class="pname">${esc(s.name)}</span>${s.active? "": "（退職）"}<br>
<span class="adm-pay-sub">${esc(s.shop_name || "")}／${s.pay_type === "salary"? "月給制": "時給制"}／${s.pay_type === "salary"? `基本給 ${fmtYen(s.base_salary || 0)}`: `時給 ${fmtYen(s.hourly_wage)}`}</span></span>
<span class="pnet" style="font-size:1rem;color:var(--ink)">設定 ›</span>
</button>`).join("");
}).join("");
$("staff-settings-list").querySelectorAll("[data-set-idx]").forEach((b) =>
b.addEventListener("click", () => renderSettingsForm(Number(b.dataset.setIdx))));
}
let pendingImport = null; // 履歴書取込の使用済みマーク用 { id, staffId }（対象スタッフに紐付けて保持）
let settingsFormSeq = 0; // 設定フォームの世代番号（開き直し後に古い非同期応答が書き込むのを防ぐ）
function renderSettingsForm(idx) {
const s = allStaff[idx];
if (!s) return;
pendingImport = null; // 設定画面を開き直したら保留中の取込はクリアする
const formSeq = ++settingsFormSeq;
let myNumberFailed = false; // マイナンバー読み取り失敗時は保存で staff_private を触らない
let myNumberTouched = false; // マイナンバー欄にフォーカス/入力があったら、後着した読み取り結果で上書きしない
const num = (id, label, val, ph) => `<div class="field"><label for="${id}">${label}</label><input id="${id}" type="number" inputmode="numeric" min="0" step="1" value="${val == null? "": val}" placeholder="${ph || ""}"></div>`;
const chk = (id, label, on) => `<label class="chk-row"><input type="checkbox" id="${id}" ${on? "checked": ""}> ${label}</label>`;
const others = (s.other_allowances || []).map((o, i) =>
`<div class="adj-other-row">
<input type="text" data-sol="${i}" value="${esc(o.label)}" placeholder="手当の名前">
<input type="number" data-soa="${i}" value="${o.amount}" min="0" step="1" inputmode="numeric" placeholder="金額">
<button type="button" class="btn-mini danger" data-sodel="${i}">削除</button>
</div>`).join("");
$("staff-settings-form").innerHTML = `
<div class="card">
<h2>${esc(s.name)} の設定</h2>
<div id="set-import-banner"></div>
<h3 class="form-h">基本情報</h3>
<div class="field"><label for="set-gender">性別</label>
<select id="set-gender">
<option value="" ${!s.gender? "selected": ""}>未設定</option>
<option value="男性" ${s.gender === "男性"? "selected": ""}>男性</option>
<option value="女性" ${s.gender === "女性"? "selected": ""}>女性</option>
</select></div>
<div class="field"><label for="set-birth">生年月日</label><input id="set-birth" type="date" value="${s.birth_date || ""}"></div>
<div class="field"><label for="set-address">住所</label><input id="set-address" type="text" value="${esc(s.address || "")}" placeholder="住所を入力"></div>
<h3 class="form-h">勤務情報</h3>
<div class="field"><label for="set-shop">所属</label>
<select id="set-shop">
<option value="辛麺屋 物語 中町本店" ${s.shop_name === "辛麺屋 物語 中町本店"? "selected": ""}>辛麺屋 物語 中町本店</option>
<option value="BAR OK ROCK" ${s.shop_name === "BAR OK ROCK"? "selected": ""}>BAR OK ROCK</option>
</select></div>
<div class="field"><label for="set-jobtype">業務の種類</label><input id="set-jobtype" type="text" value="${esc(s.job_type || "")}" placeholder="例：接客、調理、ホール など"></div>
<div class="field"><label for="set-postitle">役職</label><input id="set-postitle" type="text" value="${esc(s.position_title || "")}" placeholder="例：店長、マネージャー など"></div>
<div class="field"><label for="set-emptype">雇用形態</label>
<select id="set-emptype">
<option value="" ${!s.employment_type? "selected": ""}>未設定</option>
<option value="社員" ${s.employment_type === "社員"? "selected": ""}>社員</option>
<option value="アルバイト" ${s.employment_type === "アルバイト"? "selected": ""}>アルバイト</option>
<option value="パート" ${s.employment_type === "パート"? "selected": ""}>パート</option>
<option value="その他" ${s.employment_type === "その他"? "selected": ""}>その他</option>
</select></div>
<div class="field"><label for="set-mynumber">マイナンバー（管理者のみ閲覧可）</label><input id="set-mynumber" type="text" inputmode="numeric" maxlength="12" value="" placeholder="読み込み中…"></div>
<div class="field"><label for="set-hire">入社日（採用日）</label><input id="set-hire" type="date" value="${s.hire_date || ""}"></div>
<div class="field"><label for="set-note">履歴・メモ</label><input id="set-note" type="text" value="${esc(s.profile_note || "")}" placeholder="例：入社前の職歴、週末中心 など"></div>
${chk("set-cook", "調理ができる", !!s.can_cook)}
<h3 class="form-h">退職情報</h3>
<div class="field"><label for="set-retire">退職日</label><input id="set-retire" type="date" value="${s.retire_date || ""}"></div>
${chk("set-active", "在籍している（オフにすると退職扱い）", !!s.active)}
<h3 class="form-h">給与の形</h3>
<div class="field"><label for="set-paytype">給与形態</label>
<select id="set-paytype">
<option value="hourly" ${s.pay_type !== "salary"? "selected": ""}>時給制</option>
<option value="salary" ${s.pay_type === "salary"? "selected": ""}>月給制（社員）</option>
</select></div>
<div id="set-hourly-block">
${num("set-wage", "時給（円）", s.hourly_wage)}
${chk("set-nightinc", "時給に深夜手当込み（深夜割増を上乗せしない）", !!s.night_included)}
${num("set-qwage", "ノルマ達成時の時給（円・空欄ならノルマなし）", s.quota_wage)}
${num("set-qthr", "ノルマの月売上（円）", s.quota_threshold)}
${num("set-cross", "辛麺屋出勤手当（1日あたり・空欄なら対象外）", s.cross_allowance)}
</div>
<div id="set-salary-block">
${num("set-base", "基本給（円）", s.base_salary)}
${num("set-pos", "役職手当（円）", s.position_allowance)}
${num("set-fixednight", "深夜手当・固定（円）", s.fixed_night_allowance)}
${num("set-deemed", "みなし残業（円）", s.deemed_overtime)}
${num("set-transport", "交通費（円）", s.transport_allowance)}
</div>
<h3 class="form-h">手当</h3>
${num("set-drink", "ドリンクバック（円）", s.drink_back)}
<div class="field"><label>その他手当</label><div id="set-others">${others}</div>
<button type="button" class="btn-mini" id="set-other-add">手当を追加</button></div>
<h3 class="form-h">税金・保険</h3>
${chk("set-si", "社会保険に加入（健康保険・厚生年金・子育て支援金を計算）", !!(s.social_insurance != null? s.social_insurance: s.social_insurance_enrolled))}
${chk("set-ei", "雇用保険に加入（雇用保険料を計算）", !!s.employment_insurance_enrolled)}
${num("set-dep", "扶養人数", s.dependents)}
${num("set-restax", "住民税（月額・円）", s.resident_tax)}
${num("set-adv", "前払金（円）", s.advance_payment)}
<button class="btn-primary" id="set-save" type="button" style="width:100%;margin-top:14px">保存する</button>
<button class="btn-ghost" id="set-close" type="button" style="width:100%;margin-top:10px">閉じる</button>
</div>`;
const toggleBlocks = () => {
const sal = $("set-paytype").value === "salary";
$("set-salary-block").style.display = sal? "block": "none";
$("set-hourly-block").style.display = sal? "none": "block";
};
$("set-paytype").addEventListener("change", toggleBlocks);
toggleBlocks();
$("staff-settings-form").querySelectorAll("[data-sodel]").forEach((b) =>
b.addEventListener("click", () => b.closest(".adj-other-row").remove()));
$("set-other-add").addEventListener("click", () => {
const i = $("set-others").children.length;
const div = document.createElement("div");
div.className = "adj-other-row";
div.innerHTML = `<input type="text" data-sol="${i}" value="" placeholder="手当の名前">
<input type="number" data-soa="${i}" value="0" min="0" step="1" inputmode="numeric" placeholder="金額">
<button type="button" class="btn-mini danger">削除</button>`;
div.querySelector("button").addEventListener("click", () => div.remove());
$("set-others").appendChild(div);
});
$("set-close").addEventListener("click", () => { $("staff-settings-form").innerHTML = ""; });
// マイナンバーの読み取りが完了するまで保存ボタンを無効化する
// （読み取り前に保存すると、未読込の空欄で既存の番号を消してしまうため）。
$("set-save").disabled = true;
$("set-mynumber").addEventListener("focus", () => { myNumberTouched = true; });
$("set-mynumber").addEventListener("input", () => { myNumberTouched = true; });
$("set-save").addEventListener("click", async () => {
// マイナンバー欄に入力がある場合は12桁の数字であることを検証する。
// 違う場合は警告して、設定・マイナンバーのどちらも保存しない。
// （読み取り失敗時は欄を触らない既存仕様のため検証対象外）
if (!myNumberFailed && $("set-mynumber").value.trim()!== "" &&
$("set-mynumber").value.replace(/[^0-9]/g, "").length!== 12) {
toast("マイナンバーは12桁の数字で入れてね"); return;
}
const v = (id) => { const el = $(id); const n = Number(el.value); return el.value === "" ||!Number.isFinite(n)? null: Math.round(n); };
const v0 = (id) => v(id) || 0;
const othersArr = [];
$("set-others").querySelectorAll(".adj-other-row").forEach((rowEl) => {
const lab = rowEl.querySelector("[data-sol]").value.trim();
const amo = Number(rowEl.querySelector("[data-soa]").value);
if (lab && Number.isFinite(amo)) othersArr.push({ label: lab, amount: Math.round(amo) });
});
const si = $("set-si").checked;
const ei = $("set-ei").checked;
const wageInput = v0("set-wage"); // 空欄・0なら保存時にデフォルト時給になる
const fields = {
gender: $("set-gender").value || null,
birth_date: $("set-birth").value || null,
address: $("set-address").value.trim() || null,
job_type: $("set-jobtype").value.trim() || null,
position_title: $("set-postitle").value.trim() || null,
employment_type: $("set-emptype").value || null,
retire_date: $("set-retire").value || null,
shop_name: $("set-shop").value,
hire_date: $("set-hire").value || null,
profile_note: $("set-note").value.trim() || null,
can_cook: $("set-cook").checked,
active: $("set-active").checked,
pay_type: $("set-paytype").value,
hourly_wage: wageInput || PR.defaultHourlyWage,
night_included: $("set-nightinc").checked,
quota_wage: v("set-qwage"),
quota_threshold: v("set-qthr"),
cross_allowance: v("set-cross"),
base_salary: v("set-base"),
position_allowance: v0("set-pos"),
fixed_night_allowance: v0("set-fixednight"),
deemed_overtime: v0("set-deemed"),
transport_allowance: v0("set-transport"),
drink_back: v0("set-drink"),
other_allowances: othersArr,
social_insurance: si,
social_insurance_enrolled: si,
employment_insurance_enrolled: ei,
dependents: v0("set-dep"),
resident_tax: v0("set-restax"),
advance_payment: v0("set-adv")
};
const err = await DB.updateStaff(s.id, fields);
if (err) { toast("保存できませんでした。もう一度試してね"); return; }
if (!myNumberFailed) { // 読み取り失敗時はマイナンバーを触らない（null 上書きで消去しない）
const mn = $("set-mynumber").value.replace(/[^0-9]/g, "");
const mnErr = await DB.upsertStaffPrivate(s.id, mn || null);
if (mnErr) { toast("設定は保存しましたが、マイナンバーの保存に失敗しました"); return; }
}
if (pendingImport && pendingImport.staffId === s.id) { const e = await DB.markImportUsed(pendingImport.id); if (!e) pendingImport = null; }
toast(wageInput? `${s.name}さんの設定を保存しました`: `${s.name}さんの設定を保存しました（時給が未入力のため${PR.defaultHourlyWage.toLocaleString("ja-JP")}円で保存しました）`);
$("staff-settings-form").innerHTML = "";
STAFF = (await DB.listStaff()).filter((x) => x.role!== "kiosk" && !isOwnerRow(x));
await renderAll();
await renderSettings();
});
DB.listPendingImports().then((imps) => {
const hit = imps.find((x) => (x.for_name || "").replace(/\s/g, "") === s.name.replace(/\s/g, ""));
const box = $("set-import-banner");
if (!hit || !box) return;
box.innerHTML = `<div class="banner warn" style="margin-bottom:12px">履歴書の読み取り結果があります（${esc(hit.for_name)}さん分）。内容を確認してから反映してください。
<button type="button" class="btn-mini" id="set-import-apply" style="margin-left:8px">フォームに反映する</button></div>`;
$("set-import-apply").addEventListener("click", () => {
const f = hit.fields || {};
if (f.gender) $("set-gender").value = f.gender;
if (f.birth_date) $("set-birth").value = f.birth_date;
if (f.address) $("set-address").value = f.address;
if (f.profile_note) $("set-note").value = f.profile_note;
if (f.job_type) $("set-jobtype").value = f.job_type;
box.innerHTML = `<div class="banner" style="margin-bottom:12px">フォームに反映しました。内容を確認して「保存する」を押してください。</div>`;
pendingImport = { id: hit.id, staffId: s.id };
});
});
DB.getStaffPrivate(s.id).then(({ data: pv, error: pvErr }) => {
if (formSeq!== settingsFormSeq) return; // 別のスタッフの設定を開き直していたら、この応答は破棄する
const saveBtn = $("set-save");
if (saveBtn) saveBtn.disabled = false; // 読み取り完了（成功・失敗とも）で保存を有効化する
const el = $("set-mynumber");
if (!el) return;
if (pvErr) {
myNumberFailed = true; // 失敗時は従来どおり保存でマイナンバーを触らない
if (!myNumberTouched) el.value = "";
el.placeholder = "マイナンバーを読み取れませんでした";
toast("マイナンバーを読み取れませんでした");
return;
}
// 手入力が始まっていたら、後着した読み取り結果で上書きしない
if (!myNumberTouched) el.value = pv && pv.my_number? pv.my_number: "";
el.placeholder = "12桁の番号";
});
$("staff-settings-form").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ============================================================
// 手入力（過去実績への追加・編集）
// ============================================================
let manEditId = null;
function manItemRow(label, amount) {
return `<div class="adj-other-row man-row">
<input type="text" class="man-label" value="${esc(label || "")}" placeholder="項目名">
<input type="number" class="man-amount" value="${amount == null? "": amount}" step="1" inputmode="numeric" placeholder="金額">
<button type="button" class="btn-mini danger man-del">削除</button>
</div>`;
}
function openManualForm(row) {
if (DEMO) { toast("デモモードでは保存できません"); return; }
manEditId = row? row.id: null;
const ym = row? row.month.slice(0, 7): `${hist.y}-${pad(hist.m + 1)}`;
const payRows = row? Object.entries(row.pay || {}).map(([k, v]) => manItemRow(k, v)).join(""): manItemRow("基本給", "") + manItemRow("深夜手当", "");
const dedRows = row? Object.entries(row.ded || {}).map(([k, v]) => manItemRow(k, v)).join(""): manItemRow("所得税", "") + manItemRow("雇用保険料", "");
const hm = (min) => min == null? ["", ""]: [Math.floor(min / 60), min % 60];
const [wh, wm] = hm(row? row.work_min: null);
const [oh, om] = hm(row? row.ot_min: null);
$("manual-form").innerHTML = `
<div class="card" style="margin-top:16px">
<h2>${row? "明細を編集": "明細を手入力で追加"}</h2>
<div class="field"><label for="man-month">対象月</label><input id="man-month" type="month" value="${ym}"></div>
<div class="field"><label for="man-name">氏名</label><input id="man-name" type="text" value="${esc(row? row.name: "")}" placeholder="例：山田 太郎"></div>
<div class="field"><label for="man-shop">所属</label>
<select id="man-shop">
<option value="辛麺屋物語中町本店" ${row && row.shop === "辛麺屋物語中町本店"? "selected": ""}>辛麺屋 物語 中町本店</option>
<option value="BAR OK ROCK" ${row && row.shop === "BAR OK ROCK"? "selected": ""}>BAR OK ROCK</option>
</select></div>
<div class="field"><label for="man-days">労働日数</label><input id="man-days" type="number" inputmode="numeric" min="0" step="1" value="${row && row.days != null? row.days: ""}"></div>
<div class="field"><label>労働時間</label><div class="hm-row"><input id="man-wh" type="number" inputmode="numeric" min="0" step="1" value="${wh}" placeholder="時間"><span>時間</span><input id="man-wm" type="number" inputmode="numeric" min="0" max="59" step="1" value="${wm}" placeholder="分"><span>分</span></div></div>
<div class="field"><label>所定時間外労働</label><div class="hm-row"><input id="man-oh" type="number" inputmode="numeric" min="0" step="1" value="${oh}" placeholder="時間"><span>時間</span><input id="man-om" type="number" inputmode="numeric" min="0" max="59" step="1" value="${om}" placeholder="分"><span>分</span></div></div>
<h3 class="form-h">支給項目</h3>
<div id="man-pay-rows">${payRows}</div>
<button type="button" class="btn-mini" id="man-pay-add">支給項目を追加</button>
<h3 class="form-h">控除項目</h3>
<div id="man-ded-rows">${dedRows}</div>
<button type="button" class="btn-mini" id="man-ded-add">控除項目を追加</button>
<h3 class="form-h">控除の自動計算</h3>
<label class="chk-row"><input type="checkbox" id="man-si" ${row && row.ded && row.ded["健康保険料"]? "checked": ""}> 社会保険に加入している</label>
<label class="chk-row"><input type="checkbox" id="man-ei" ${row && row.ded && row.ded["雇用保険料"]? "checked": ""}> 雇用保険に加入している</label>
<div class="field"><label for="man-dep">扶養人数</label><input id="man-dep" type="number" inputmode="numeric" min="0" step="1" value="0"></div>
<button type="button" class="btn-share" id="man-autoded" style="width:100%">控除を自動計算して控除項目に入れる</button>
<p class="hint" style="margin-top:8px">支給合計から、雇用保険・社会保険・所得税を概算で計算します（住民税・前払金はスタッフ設定の登録値）。計算後はそのまま数字を直せます。氏名がスタッフと一致すると、扶養人数・社会保険・住民税・前払金を設定から自動で入れます。</p>
<div class="field" style="margin-top:14px"><label for="man-note">備考</label><input id="man-note" type="text" value="${esc(row? (row.note || ""): "")}"></div>
<div class="pay-totals" id="man-totals"></div>
<button class="btn-primary" id="man-save" type="button" style="width:100%;margin-top:14px">保存する</button>
<button class="btn-ghost" id="man-close" type="button" style="width:100%;margin-top:10px">やめる</button>
</div>`;
const collect = (boxId) => {
const obj = {};
$(boxId).querySelectorAll(".man-row").forEach((r) => {
const lab = r.querySelector(".man-label").value.trim();
const amo = Number(r.querySelector(".man-amount").value);
if (lab && Number.isFinite(amo)) obj[lab] = (obj[lab] || 0) + Math.round(amo);
});
return obj;
};
const updTotals = () => {
const pay = collect("man-pay-rows"), ded = collect("man-ded-rows");
const g = Object.values(pay).reduce((a, b) => a + b, 0);
const d = Object.values(ded).reduce((a, b) => a + b, 0);
$("man-totals").innerHTML =
`<div class="t-row"><span>支給合計</span><span>${fmtYen(g)}</span></div>` +
`<div class="t-row"><span>控除合計</span><span>${fmtYen(d)}</span></div>` +
`<div class="t-row t-net"><span>差引支給額</span><span>${fmtYen(g - d)}</span></div>`;
};
$("manual-form").addEventListener("input", updTotals);
const bindDel = () => $("manual-form").querySelectorAll(".man-del").forEach((b) => b.onclick = () => { b.closest(".man-row").remove(); updTotals(); });
const addRow = (boxId) => {
const div = document.createElement("div");
div.innerHTML = manItemRow("", "");
$(boxId).appendChild(div.firstElementChild);
bindDel();
};
let manStaff = null;
// 編集で開いた場合は、氏名欄を触らなくてもスタッフ設定を初期値として読み込む
// （自動計算が扶養人数0・設定なしで動いて既存の控除を壊さないように）。
if (row) {
const nm0 = (row.name || "").replace(/\s/g, "");
manStaff = (allStaff || []).find((x) => x.name.replace(/\s/g, "") === nm0) || null;
if (manStaff) {
$("man-si").checked = !!(manStaff.social_insurance != null? manStaff.social_insurance: manStaff.social_insurance_enrolled);
$("man-ei").checked = !!manStaff.employment_insurance_enrolled;
$("man-dep").value = manStaff.dependents || 0;
}
}
$("man-name").addEventListener("change", () => {
const nm = $("man-name").value.replace(/\s/g, "");
manStaff = (allStaff || []).find((x) => x.name.replace(/\s/g, "") === nm) || null;
if (manStaff) {
$("man-si").checked = !!(manStaff.social_insurance != null? manStaff.social_insurance: manStaff.social_insurance_enrolled);
$("man-ei").checked = !!manStaff.employment_insurance_enrolled;
$("man-dep").value = manStaff.dependents || 0;
toast(`${manStaff.name}さんの設定を読み込みました`);
}
});
$("man-autoded").addEventListener("click", () => {
const pay = collect("man-pay-rows");
const gross = Object.values(pay).reduce((a, b) => a + b, 0);
if (gross <= 0) { toast("先に支給項目を入れてね"); return; }
const hasDedInput = [...$("man-ded-rows").querySelectorAll(".man-amount")].some((el) => el.value!== "" && Number(el.value)!== 0);
if (hasDedInput && !confirm("入力済みの控除が消えます。自動計算しますか？")) return;
const si = $("man-si").checked;
const ei = $("man-ei").checked;
const dep = Math.max(0, Math.round(Number($("man-dep").value) || 0));
const emp = ei? insRound(gross * PR.employmentInsuranceRate): 0;
const health = si? insRound(gross * PR.healthInsuranceRate): 0;
const pension = si? insRound(gross * PR.pensionRate): 0;
const child = si? insRound(gross * PR.childSupportRate): 0;
// 所得税は対象月の支給日（翌月15日）ベースで税制改正を切り替える
const mv = $("man-month").value;
const [taxPayY, taxPayM] = mv? payDateOf(Number(mv.split("-")[0]), Number(mv.split("-")[1]) - 1): payDateOf(hist.y, hist.m);
const tax = estimateIncomeTax(gross - (pay["交通費"] || 0), health + pension + child + emp, dep, taxPayY, taxPayM);
const rows = [];
if (si) { rows.push(["健康保険料", health], ["厚生年金", pension], ["子ども・子育て支援金", child]); }
if (ei) { rows.push(["雇用保険料", emp]); }
rows.push(["所得税", tax]);
if (manStaff && manStaff.resident_tax > 0) rows.push(["住民税", manStaff.resident_tax]);
if (manStaff && manStaff.advance_payment > 0) rows.push(["前払金", manStaff.advance_payment]);
$("man-ded-rows").innerHTML = rows.map(([k, v]) => manItemRow(k, v)).join("");
bindDel();
updTotals();
toast("控除を自動計算しました（概算）");
});
$("man-pay-add").addEventListener("click", () => addRow("man-pay-rows"));
$("man-ded-add").addEventListener("click", () => addRow("man-ded-rows"));
bindDel();
updTotals();
$("man-close").addEventListener("click", () => { $("manual-form").innerHTML = ""; manEditId = null; });
$("man-save").addEventListener("click", async () => {
const name = $("man-name").value.trim();
const monthVal = $("man-month").value;
if (!name) { toast("氏名を入れてね"); return; }
if (!monthVal) { toast("対象月を選んでね"); return; }
// 金額欄にマイナスが入っていたら保存しない（collect は負数をそのまま通すため、
// 保存前に元の入力値をチェックする）
const negAmount = [...$("manual-form").querySelectorAll(".man-amount")].some((el) => {
if (el.value === "") return false;
const n = Number(el.value);
return Number.isFinite(n) && n < 0;
});
if (negAmount) { toast("金額にマイナスが入っています"); return; }
const pay = collect("man-pay-rows"), ded = collect("man-ded-rows");
const gross = Object.values(pay).reduce((a, b) => a + b, 0);
const dedTotal = Object.values(ded).reduce((a, b) => a + b, 0);
const daysVal = $("man-days").value === ""? null: Math.round(Number($("man-days").value));
if (daysVal != null && (!Number.isFinite(daysVal) || daysVal < 0)) { toast("労働日数がマイナスになっています"); return; }
// 分フィールドは 0〜59（input の max 属性だけでは貼り付け等を防げないため、保存時にも検証する）
const minBad = ["man-wm", "man-om"].some((id) => {
const v = $(id).value;
if (v === "") return false;
const n = Number(v);
return!Number.isFinite(n) || n < 0 || n > 59;
});
if (minBad) { toast("分は0〜59で入れてね"); return; }
const hourBad = ["man-wh", "man-oh"].some((id) => {
const v = $(id).value;
if (v === "") return false;
const n = Number(v);
return!Number.isFinite(n) || n < 0;
});
if (hourBad) { toast("時間がマイナスになっています"); return; }
if (gross === 0 && !confirm("支給合計が0円です。このまま保存しますか？")) return;
if (!manEditId) {
// 新規追加のときだけ、同じ月・同じ氏名（空白除去で比較）の実績が既にあれば確認する（ブロックはしない）
const [dy, dm] = monthVal.split("-").map(Number);
const existing = await DB.listPayrollHistory(dy, dm - 1);
const normNm = (n) => (n || "").replace(/\s/g, "");
if (existing.some((r) => normNm(r.name) === normNm(name)) && !confirm("同じ月の明細がすでにあります。追加しますか？")) return;
}
const mins = (hId, mId) => {
const h = Number($(hId).value), m = Number($(mId).value);
if ($(hId).value === "" && $(mId).value === "") return null;
return (Number.isFinite(h)? h: 0) * 60 + (Number.isFinite(m)? m: 0);
};
const rec = {
month: `${monthVal}-01`,
name,
shop: $("man-shop").value,
days: daysVal,
work_min: mins("man-wh", "man-wm"),
ot_min: mins("man-oh", "man-om"),
pay, gross, ded, ded_total: dedTotal, net: gross - dedTotal,
note: $("man-note").value.trim() || null
};
const err = manEditId? await DB.updatePayrollHistory(manEditId, rec): await DB.insertPayrollHistory(rec);
if (err) { toast("保存できませんでした。もう一度試してね"); return; }
toast("保存しました");
$("manual-form").innerHTML = "";
manEditId = null;
const [yy, mm] = monthVal.split("-").map(Number);
hist.y = yy; hist.m = mm - 1;
await renderHistory();
await refreshHistSide();
navStack.length = 0; navStack.push("home", "months");
activateView("history");
});
$("manual-form").scrollIntoView({ behavior: "smooth", block: "start" });
}
$("btn-manual-open").addEventListener("click", () => openManualForm(null));

// ============================================================
// 初期化
// ============================================================
if ("serviceWorker" in navigator) {
navigator.serviceWorker.register("sw.js").catch(() => {});
}
setupLogin();
restoreSession();
})();
