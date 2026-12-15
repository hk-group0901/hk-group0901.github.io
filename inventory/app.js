/* ============================================================
辛麺屋 物語 在庫管理アプリ
- ログインなしで即起動（通信は Supabase の anon キーで行う）
- 在庫 / 発注 / 棚卸し / 履歴 / 仕入れ / リスト の6タブ
- リストタブは日付ごとの「発注・買い出しリスト」（order_list_items）。
  スタッフが LINE に書かなくて済むよう、アプリ内で共有・完了チェックできる
- 定期便（REGULAR_ORDERS：金曜の辛麺スープ2ケース等）は、対象曜日のリストに
  下書きとして自動追加される。余る週は削除・数量調整して使う前提。
  削除した日は regular_order_skips に記録され、その日は自動で戻らない。
  リストは (list_date, item_id) の一意制約で二重登録を防ぐ（schema-regular-fix.sql）
- 発注点以下の品目も、今日のリストへ自動追加される（note「発注点以下で自動追加」、
  数量は不足数）。発注タブの「リストへ」を手で押さなくても、発注すべき品目が
  その日の発注・買い出しリストに載るようにするため。削除した行は
  regular_order_skips に記録され、その日は自動で戻らない（定期便と共用）
- 仕入先の休業（SUPPLIER_CLOSED：成松は土・日・祝日＋長期休業レンジが配達なし）と
  発注の運用：成松は「前日に発注して翌営業日に届く」ため、リストの行き先は
  配達日ではなく発注日（＝検出日の翌日以降で最初の配達日の前日）になる
  （orderListDate）。例：金曜に検出した分は日曜のリストに入り月曜に届く。
  月曜祝日の三連休なら、金曜の分は月曜のリストに入り火曜に届く。
  祝日は祝日法ベースで計算する（jpHolidays）。
  行き先（発注日）より前のリストに残った未完了行は、アプリを開いた時点で
  発注日のリストへ繰り越される（発注日のリストにある行は移さない。
  行き先に同じ品目の行があれば元の行だけ消す。完了済みの行は移さない）。
  繰り越し note は「◯曜発注・◯曜配達のため繰り越し」と発注日・配達日を示す
- 配達のない区間（2日以上）の直前の配達を受ける発注日は、リストタブと
  発注タブに「まかなってください」の警告を表示する（coverWarning）。
  例：木曜発注→金曜昼配達で週末分をまかなう。通常の週末は従来文言のまま、
  月曜祝日などの連休は区間の曜日・祝日を文言に反映し、GW・年末年始のような
  長い区間は日付を明示する。数量の自動増量はしない（表示のみ、量は現場判断）
- 品目の紐付け（仕入れ明細・価格変更・リスト追加）は matchItem で統一：
  完全一致→正規化一致（表記ゆれ＋空白除去）の順で照合し、正規化で複数候補が
  当たる場合は紐付けない
- 価格変更の反映は、より新しい適用済みの価格変更がある品目では古い行を
  反映しない（単価の巻き戻し防止）。仕入れ削除の在庫差し戻しは
  stock_added の claim 方式（二重差し戻し防止）
- 仕入れは写真（納品書・領収書）を Edge Function 経由で AI 読み取りして登録
- 仕入れ登録時、品目に紐づいた明細行は在庫へ自動加算（行ごとに「在庫に足す」ON/OFF 可）
  仕入れを削除すると、加算した分は在庫から差し戻される（0未満にはならない）
- 品目マスタに無い明細行は「品目として登録する」（デフォルトON）で品目を自動作成して紐付け、
  そのまま納品数量が初期在庫として加算される。同名の品目があれば作らず既存に紐付ける
- 価格変更のお知らせの写真も同じ入口で読み取り、適用開始日に単価へ自動反映
- 在庫数の変更は DB の RPC apply_stock_change が在庫更新と stock_events への
  記録を同一トランザクションで行う（in=入庫 / out=使用 / stocktake=棚卸し / adjust=直接設定）
  価格変更の単価反映だけは在庫数を変えないため、従来どおりイベントを直接記録する
接続情報は config.js。
============================================================ */
(function () {
"use strict";
const CFG = window.APP_CONFIG;
const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

const CAT_ORDER = ["食材", "飲料・酒類", "消耗品", "その他"];
const TYPE_LABEL = { in: "入庫", out: "使用", stocktake: "棚卸し", adjust: "調整" };

let items = [];       // inventory_items（active のみ）
let events = [];      // stock_events（新しい順）
let eventsLimit = 200; // 履歴の取得件数（「もっと見る」で増やす）
let eventsHasMore = false; // 履歴がまだ残っているか
let supplierNames = []; // 仕入先候補（品目マスタ＋過去の仕入れ・価格変更から）
let qtyTarget = null; // 数量モーダルの対象 {item, type}
let editTarget = null; // 編集モーダルの対象（null=新規）
let purchases = [];   // purchases（表示中の月）+ items をぶら下げた形
let purMonth = null;  // 仕入れタブの表示月 'YYYY-MM'
let purPhotoPath = null; // 登録フォームに添付中の写真（Storage パス）
let purReading = false;  // AI読み取り中（終わるまで登録ボタンを押せなくする）
let priceChanges = []; // price_changes（全件。適用待ち・適用済み）
let orderList = [];   // order_list_items（リストタブで表示中の日付分）
let listDate = null;  // リストタブの表示日 'YYYY-MM-DD'（初期値は今日）
let listKind = "order"; // リスト追加フォームの種別 'order' | 'shopping'
let todayOrderItemIds = new Set(); // 今日のリストに発注として入っている品目id（発注タブの「追加済み」判定用）
// 部分読み込みの失敗状態：true の間は対象タブに「読み込めませんでした＋再試行」を出す
// （空配列の通常表示と区別し、失敗を失敗として見せるため）
const loadErrors = { purchases: false, priceChanges: false, list: false };
// 読み込み失敗時の共通表示（対象タブ内に差し込む）
const loadErrorHtml = (act) => `<div class="load-error">
  <p>読み込めませんでした。${RETRY_HINT}</p>
  <button class="btn-accent" data-act="${act}" type="button">再試行</button>
</div>`;
let regularEnsuredDates = new Set(); // 定期便の自動追加を確認済みの日付（同一セッション内の二重追加・削除直後の再追加を防ぐ）
let lowStockEnsuredDates = new Set(); // 発注点以下の自動追加を確認済みの日付（同上）

// 定期便：対象曜日に、その日のリストへ下書きとして自動追加する定義。
// 固定発注ではなく「下書き」なので、余っている週は数量変更（削除→追加し直し）や
// 削除で調整できる。対象を増やすときはここに行を足す。
// weekday は JS の getDay() と同じ番号（0=日, 1=月, ..., 5=金, 6=土）。
const REGULAR_ORDERS = [
  { itemName: "辛麺スープ", qty: 2, weekday: 5, kind: "order", note: "定期便" } // 毎週金曜、株式会社HAKUEN から2ケース
];

// 仕入先の休業設定：発注日（orderListDate）の算出と、発注日に残った行の
// 繰り越し、「まかなう」警告に使う。対象を増やすときはここに行を足す。
// - closedWeekdays：配達のない曜日（getDay() の番号）。
// - closedHolidays：true なら祝日（祝日法ベースで計算）も配達なし。
// それ以外の日が「営業日（配達日）」。成松は月〜金が営業日で、
// 「前日に発注して翌営業日に届く」運用（神坂さん指示 2026-12-04：
// 日曜に発注して月曜に届く。金曜の分は日曜のリストへ入る）。
const SUPPLIER_CLOSED = {
  "株式会社成松": {
    shortName: "成松",
    closedWeekdays: [0, 6], // 土・日は配達なし
    closedHolidays: true    // 祝日も配達なし
  }
};
// 仕入先の長期休業レンジ（配達なし）。祝日だけでは表せない年末年始などの
// まとまった休みを書く。from〜to は両端含む。対象を増やすときはここに行を足す。
// ※成松の年末年始の日付は仮設定・要確認（先方の休業案内が確定したら直すこと）。
const SUPPLIER_CLOSURES = {
  "株式会社成松": [
    { from: "2026-12-29", to: "2027-01-03", label: "年末年始" } // 仮設定・要確認
  ]
};
let carryOverDoneKeys = new Set(); // 繰り越し（移動）を確認済みの「仕入先@移動先日付」（同一セッション内で1回だけ）

// ---------- ユーティリティ ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v) => {
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
// 数量表示：整数はそのまま、小数は最大2桁まで
const fmtQty = (v) => {
  const n = num(v);
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
};
const fmtDT = (iso) => {
  const d = new Date(iso);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtYen = (v) => "¥" + Math.round(num(v)).toLocaleString("ja-JP");
const monthOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
const todayStr = () => {
  const d = new Date();
  return `${monthOf(d)}-${String(d.getDate()).padStart(2, "0")}`;
};
let toastTimer = null;
function toast(msg, isError) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("error", !!isError);
  t.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  // エラーは色を変えて長めに表示する（成功・通常は従来どおり）
  toastTimer = setTimeout(() => t.classList.remove("show"), isError ? 5200 : 2600);
}
// 失敗専用のトースト（赤系＋長め表示）
function toastError(msg) { toast(msg, true); }
// 通信系の失敗で、次に取る行動を示すための一文
const RETRY_HINT = "通信環境を確認して、もう一度試してください。";
// 二重送信ガード：処理中フラグ＋ボタン無効化。guardStart が false を返したら処理中。
const submitting = {};
function guardStart(key, btn) {
  if (submitting[key]) return false;
  submitting[key] = true;
  if (btn) btn.disabled = true;
  return true;
}
function guardEnd(key, btn) {
  submitting[key] = false;
  if (btn) btn.disabled = false;
}
// 発注点は 0 より大きい場合だけアラート対象（0 と空欄＝アラートなし）
const isLow = (it) => it.reorder_point !== null && it.reorder_point !== undefined && num(it.reorder_point) > 0 && num(it.stock_qty) <= num(it.reorder_point);
// 検索用の正規化：全角/半角（NFKC）と、ひらがな⇔カタカナの表記ゆれを吸収する
const normSearch = (s) => String(s ?? "")
  .normalize("NFKC")
  .replace(/[ぁ-ん]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
  .toLowerCase();
// 品目名の照合用正規化：検索用に加えて空白（全角・半角スペース）も取り除く。
// 納品書の表記ゆれ（「辛麺 スープ」と「辛麺スープ」等）を同一視するため。
const normMatch = (s) => normSearch(s).replace(/[\s　]+/g, "");
// 数値入力の検証：空欄は null（＝未入力として扱う）、それ以外で
// 数値として読めない・負数のものは "invalid" を返す。正常なら数値を返す。
function parseNumField(raw) {
  if (raw === "" || raw === null || raw === undefined) return null;
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n < 0) return "invalid";
  return n;
}
// 仕入れ明細専用：欠品・取消のマイナス伝票（数量・金額がマイナス）も受け付ける
function parseSignedNumField(raw) {
  if (raw === "" || raw === null || raw === undefined) return null;
  const n = parseFloat(raw);
  if (!Number.isFinite(n)) return "invalid";
  return n;
}
const sortedItems = () => [...items].sort((a, b) => {
  const ca = CAT_ORDER.indexOf(a.category), cb = CAT_ORDER.indexOf(b.category);
  if (ca !== cb) return ca - cb;
  if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
  return a.name.localeCompare(b.name, "ja");
});

// ---------- データ取得 ----------
async function loadAll() {
  const [ri, re] = await Promise.all([
    sb.from("inventory_items").select("*").eq("active", true).order("sort_order", { ascending: true }),
    sb.from("stock_events").select("*, inventory_items(name, unit)").order("created_at", { ascending: false }).limit(eventsLimit)
  ]);
  if (ri.error) { toastError("品目の読み込みに失敗しました。" + RETRY_HINT); throw ri.error; }
  if (re.error) { toastError("履歴の読み込みに失敗しました。" + RETRY_HINT); throw re.error; }
  items = ri.data || [];
  events = re.data || [];
  eventsHasMore = events.length >= eventsLimit;
  if (!purMonth) purMonth = monthOf(new Date());
  // 価格変更：読み込んで、適用日が来ているものを単価へ自動反映する
  await loadPriceChanges();
  const appliedCount = await applyDuePriceChanges();
  if (appliedCount > 0) {
    const { data } = await sb.from("inventory_items").select("*").eq("active", true).order("sort_order", { ascending: true });
    if (data) items = data;
    const { data: ev } = await sb.from("stock_events").select("*, inventory_items(name, unit)").order("created_at", { ascending: false }).limit(eventsLimit);
    if (ev) { events = ev; eventsHasMore = events.length >= eventsLimit; }
    toast(`価格変更を ${appliedCount} 件、単価に反映しました`);
  }
  await loadPurchases();
  await loadSupplierNames();
  await loadList();
  await loadTodayOrderIds();
  renderAll();
}

// 仕入先の候補：品目マスタの仕入先＋過去の仕入れ・価格変更に出てきた仕入先名
async function loadSupplierNames() {
  const names = new Set();
  for (const it of items) if (it.supplier) names.add(it.supplier);
  const [rp, rc] = await Promise.all([
    sb.from("purchases").select("supplier"),
    sb.from("price_changes").select("supplier")
  ]);
  if (rp.data) for (const r of rp.data) if (r.supplier) names.add(r.supplier);
  if (rc.data) for (const r of rc.data) if (r.supplier) names.add(r.supplier);
  supplierNames = [...names].sort((a, b) => a.localeCompare(b, "ja"));
  renderSupplierList();
}
function renderSupplierList() {
  const dl = $("supplier-list");
  if (!dl) return;
  dl.innerHTML = supplierNames.map((n) => `<option value="${esc(n)}">`).join("");
}

// 品目の候補（リスト追加フォームの datalist）
function renderItemList() {
  const dl = $("item-list");
  if (!dl) return;
  dl.innerHTML = sortedItems().map((it) => `<option value="${esc(it.name)}">`).join("");
}

// ---------- 発注・買い出しリスト ----------
// 定期便の自動追加判定（純粋関数）
// dateStr: 対象日 'YYYY-MM-DD'、today: 今日 'YYYY-MM-DD'、rows: その日の既存行、
// item: 品目マスタの対象品目（無ければ null）、rule: REGULAR_ORDERS の1件。
// 追加すべきなら insert 用の行オブジェクト、不要なら null を返す。
// - 過去の日には追加しない（'YYYY-MM-DD' の文字列比較で判定できる）
// - 対象曜日でなければ追加しない
// - その日に同じ品目の行が既にあれば（完了済みでも）追加しない
function regularOrderRow(dateStr, today, rows, item, rule) {
  if (!item || !rule) return null;
  if (dateStr < today) return null;
  if (new Date(dateStr + "T00:00:00").getDay() !== rule.weekday) return null;
  if ((rows || []).some((r) => r.item_id === item.id)) return null;
  return {
    list_date: dateStr,
    item_id: item.id,
    name: item.name,
    qty: rule.qty,
    unit: item.unit || null,
    kind: rule.kind || "order",
    supplier: item.supplier || null,
    note: rule.note || null
  };
}

// 定期便の下書きを、その日のリストに無ければ自動で1行追加する。
// 判定はリスト読み込みのタイミングで、同一セッションでは日付ごとに1回だけ。
// （削除した下書きが同じセッションの再読み込みで即座に戻らないようにするため。
//   別端末・再起動時は DB の状態で改めて判定される。）
// 追加直前に対象日の行を取り直して重複を確認するので、複数端末・複数回の
// 読み込みでも重複しにくい。付随処理なので失敗しても例外は投げない。
// 戻り値：1行でも追加したら true
async function ensureRegularOrders(date) {
  if (!date || regularEnsuredDates.has(date)) return false;
  if (date < todayStr()) { regularEnsuredDates.add(date); return false; }
  if (!items.length) return false; // 品目未読み込みのうちは判定せず、次回に回す
  regularEnsuredDates.add(date);
  let added = false;
  try {
    // スタッフが削除して調整した日は、定期便を戻さない（regular_order_skips を確認）
    const { data: skipRows } = await sb.from("regular_order_skips")
      .select("item_id").eq("list_date", date);
    const skipItemIds = new Set((skipRows || []).map((r) => r.item_id));
    for (const rule of REGULAR_ORDERS) {
      const item = matchItem(rule.itemName);
      if (!item) continue; // 品目マスタに無ければ何もしない
      if (skipItemIds.has(item.id)) continue; // 削除済みの日は追加しない
      // 追加直前に最新状態を取り直して重複を確認する
      const { data, error } = await sb.from("order_list_items")
        .select("id, item_id").eq("list_date", date);
      if (error) { console.error("定期便の重複確認に失敗:", error); continue; }
      const row = regularOrderRow(date, todayStr(), data || [], item, rule);
      if (!row) continue;
      const { error: iErr } = await sb.from("order_list_items").insert(row);
      if (iErr) {
        // (list_date, item_id) の一意制約違反は、他端末が先に追加しただけなので正常扱い
        if (iErr.code === "23505") { added = true; continue; }
        console.error("定期便の自動追加に失敗:", iErr); continue;
      }
      added = true;
    }
  } catch (e) {
    console.error("定期便の自動追加に失敗:", e);
  }
  return added;
}

// ---------- 日本の祝日（純粋関数） ----------
const DOW_JP = ["日", "月", "火", "水", "木", "金", "土"];
const dateStrOf = (d) => `${monthOf(d)}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (dateStr, n) => {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + n);
  return dateStrOf(d);
};
// a〜b の日付リスト（両端含む、a<=b 前提）
function datesBetween(a, b) {
  const out = [];
  const d = new Date(a + "T00:00:00");
  const end = new Date(b + "T00:00:00");
  while (d <= end) { out.push(dateStrOf(d)); d.setDate(d.getDate() + 1); }
  return out;
}
const holidayCache = new Map(); // year -> Map("YYYY-MM-DD" -> 祝日名)
// 祝日法ベースで1年分の祝日を計算する（現行法：固定日・ハッピーマンデー・
// 春分/秋分・振替休日・国民の休日）。春分/秋分は内閣府の算出に使う近似式
// （1980〜2099年）。年ごとに計算してキャッシュする。
function jpHolidays(year) {
  if (holidayCache.has(year)) return holidayCache.get(year);
  const map = new Map();
  const put = (m, d, name) => map.set(dateStrOf(new Date(year, m - 1, d)), name);
  // 第n○曜日（wd は getDay() の番号）の日
  const nthWeekday = (m, wd, n) => {
    const first = new Date(year, m - 1, 1);
    return 1 + ((wd - first.getDay() + 7) % 7) + (n - 1) * 7;
  };
  put(1, 1, "元日");
  put(1, nthWeekday(1, 1, 2), "成人の日");
  put(2, 11, "建国記念の日");
  if (year >= 2020) put(2, 23, "天皇誕生日"); else put(12, 23, "天皇誕生日");
  const y = year - 1980;
  put(3, Math.floor(20.8431 + 0.242194 * y) - Math.floor(y / 4), "春分の日");
  put(4, 29, "昭和の日");
  put(5, 3, "憲法記念の日");
  put(5, 4, "みどりの日");
  put(5, 5, "こどもの日");
  put(7, nthWeekday(7, 1, 3), "海の日");
  if (year >= 2016) put(8, 11, "山の日");
  put(9, nthWeekday(9, 1, 3), "敬老の日");
  put(9, Math.floor(23.2488 + 0.242194 * y) - Math.floor(y / 4), "秋分の日");
  put(10, nthWeekday(10, 1, 2), "スポーツの日");
  put(11, 3, "文化の日");
  put(11, 23, "勤労感謝の日");
  // 国民の休日：前日と翌日が祝日で、その日自体は祝日でない日
  const last = new Date(year, 11, 31);
  for (let d = new Date(year, 0, 1); d <= last; d.setDate(d.getDate() + 1)) {
    const ds = dateStrOf(d);
    if (map.has(ds)) continue;
    if (map.has(addDays(ds, -1)) && map.has(addDays(ds, 1))) map.set(ds, "国民の休日");
  }
  // 振替休日：祝日が日曜日に当たるとき、その日後で最も近い祝日でない日
  // （国民の休日も既に休日なので飛ばす）
  const baseDays = [...map.entries()]
    .filter(([, name]) => name !== "国民の休日")
    .map(([ds]) => ds).sort();
  for (const ds of baseDays) {
    if (new Date(ds + "T00:00:00").getDay() !== 0) continue;
    let cur = ds;
    do { cur = addDays(cur, 1); } while (map.has(cur));
    map.set(cur, "振替休日");
  }
  holidayCache.set(year, map);
  return map;
}
// その日が祝日なら祝日名、そうでなければ null
function jpHolidayName(dateStr) {
  return jpHolidays(Number(dateStr.slice(0, 4))).get(dateStr) || null;
}

// ---------- 仕入先の営業日・発注日と繰り越し（純粋関数） ----------
// その仕入先の長期休業レンジ（SUPPLIER_CLOSURES）にその日が含まれればその定義
function closureRangeOf(dateStr, supplier) {
  const ranges = SUPPLIER_CLOSURES[supplier];
  if (!ranges) return null;
  return ranges.find((r) => dateStr >= r.from && dateStr <= r.to) || null;
}
// その日がその仕入先の営業日（配達がある日）か。
// 休業設定のない仕入先は毎日が営業日。
function isBusinessDay(dateStr, supplier) {
  const info = SUPPLIER_CLOSED[supplier];
  if (!info) return true;
  const d = new Date(dateStr + "T00:00:00");
  if ((info.closedWeekdays || []).includes(d.getDay())) return false;
  if (info.closedHolidays && jpHolidayName(dateStr)) return false;
  return !closureRangeOf(dateStr, supplier);
}
// その日以降（当日含む）で最初の営業日（配達日）
function nextBusinessDate(dateStr, supplier) {
  let cur = dateStr;
  for (let i = 0; i < 400 && !isBusinessDay(cur, supplier); i++) cur = addDays(cur, 1);
  return cur;
}
// その日の翌日以降で最初の営業日（配達日）
function firstBusinessDayAfter(dateStr, supplier) {
  return nextBusinessDate(addDays(dateStr, 1), supplier);
}
// その日以前（当日含む）で直近の営業日（配達日）
function lastBusinessDate(dateStr, supplier) {
  let cur = dateStr;
  for (let i = 0; i < 400 && !isBusinessDay(cur, supplier); i++) cur = addDays(cur, -1);
  return cur;
}
// リストの行き先（発注日）：その日に検出した分が載るリストの日付。
// 発注は「前日に発注して翌営業日に届く」運用なので、配達日（検出日の翌日以降で
// 最初の営業日）の前日が発注日になる。例（成松）：木曜検出→木曜（金曜配達）、
// 金曜・土曜・日曜検出→日曜（月曜配達）、三連休の金曜検出→月曜（火曜配達）。
// 休業設定のない仕入先は検出した日そのまま。
function orderListDate(dateStr, supplier) {
  if (!SUPPLIER_CLOSED[supplier]) return dateStr;
  return addDays(firstBusinessDayAfter(dateStr, supplier), -1);
}
// 繰り越しの対象範囲：{ sources, target } または null。
// target は「今日の分が載るべき発注日」。sources は今日以前で、行き先が
// target と同じになる日（今の発注サイクル）のうち、target 自身を除いた日々。
// この範囲のリストに残った未完了行が target へ移る。発注日当日のリストに
// ある行は移さない（sources に target を含めない）。
function carryOverWindow(today, supplier) {
  if (!SUPPLIER_CLOSED[supplier]) return null;
  const target = orderListDate(today, supplier);
  let start = today;
  for (let i = 0; i < 62 && orderListDate(addDays(start, -1), supplier) === target; i++) {
    start = addDays(start, -1);
  }
  const sources = datesBetween(start, today).filter((d) => d !== target);
  if (!sources.length) return null;
  return { sources, target };
}
// 繰り越し時の1行の扱い（純粋関数）：
// - 完了済み・品目不明・休業対象でない仕入先の品目 → null（何もしない）
// - 移動先に同じ品目の行が既にある、または移動先で削除済み（skip）
//   → "drop"（移動先へは足さず、元の行だけ削除する）
// - それ以外 → "move"（移動先へ複写して元の行を削除する）
function carryOverAction(row, item, targetItemIds, targetSkipIds) {
  if (!row || row.done) return null;
  if (!item || !SUPPLIER_CLOSED[item.supplier]) return null;
  if (targetItemIds && targetItemIds.has(row.item_id)) return "drop";
  if (targetSkipIds && targetSkipIds.has(row.item_id)) return "drop";
  return "move";
}
const mdLabel = (ds) => {
  const d = new Date(ds + "T00:00:00");
  return `${d.getMonth() + 1}月${d.getDate()}日（${DOW_JP[d.getDay()]}）`;
};
const mdShort = (ds) => {
  const d = new Date(ds + "T00:00:00");
  return `${d.getMonth() + 1}/${d.getDate()}（${DOW_JP[d.getDay()]}）`;
};
const mdPlain = (ds) => {
  const d = new Date(ds + "T00:00:00");
  return `${d.getMonth() + 1}月${d.getDate()}日`;
};
// 「まかなう」警告（純粋関数）：dateStr が仕入先の「まかなう発注日」なら
// { banner, rowNote } を、そうでなければ null を返す。
// まかなう発注日＝その日が発注日として成立ち（orderListDate がその日自身）、
// その発注で届く配達日のあと、配達のない区間（2日以上）が続く日。
// 例：木曜（金曜昼配達→土日が配達なし）。文言は区間に合わせて組み立てる：
// - 通常の週末・三連休程度の区間は曜日で示す（通常週末は従来文言と同一）
// - 長い区間（配達なし4日以上、または長期休業レンジを含む）は日付で明示する
function coverWarning(dateStr, supplier) {
  const info = SUPPLIER_CLOSED[supplier];
  if (!info) return null;
  if (orderListDate(dateStr, supplier) !== dateStr) return null; // 発注日でない日は対象外
  const delivery = firstBusinessDayAfter(dateStr, supplier); // この発注の配達日
  const nextDelivery = firstBusinessDayAfter(delivery, supplier); // その次の配達日
  const gap = datesBetween(addDays(delivery, 1), addDays(nextDelivery, -1)); // 配達のない区間
  if (gap.length < 2) return null;
  const short = info.shortName || supplier;
  const hasClosure = gap.some((ds) => closureRangeOf(ds, supplier));
  if (gap.length >= 4 || hasClosure) {
    return {
      banner: `次の配達は${mdLabel(nextDelivery)}です。今日の発注で${mdPlain(gap[0])}〜${mdPlain(gap[gap.length - 1])}分をまかなってください`,
      rowNote: `次の配達は${mdShort(nextDelivery)}・連休分も見込んで発注`
    };
  }
  const wd = (ds) => DOW_JP[new Date(ds + "T00:00:00").getDay()];
  const noDelivLabel = gap.map((ds) => wd(ds) + (jpHolidayName(ds) ? "（祝日）" : "")).join("・");
  const coverLabel = datesBetween(delivery, gap[gap.length - 1]).map(wd).join("・");
  const deliveryDow = new Date(delivery + "T00:00:00").getDay();
  const hasHoliday = gap.some((ds) => jpHolidayName(ds));
  return {
    banner: `${short}は${noDelivLabel}の配達がありません。` +
      (deliveryDow === 5
        ? `金曜昼に届く今日の発注で、${coverLabel}分をまかなってください`
        : `今日の発注で、${coverLabel}分をまかなってください`),
    rowNote: hasHoliday ? "連休分も見込んで発注（土日祝配達なし）" : "週末分も見込んで発注（土日配達なし）"
  };
}
// リスト行の仕入先（行に無ければ品目マスタから引く）
function rowSupplier(r) {
  if (r.supplier) return r.supplier;
  const it = items.find((x) => x.id === r.item_id);
  return it ? (it.supplier || null) : null;
}

// 繰り越し note の文言：行き先（発注日）と、その発注の配達日が分かる文言を
// 組み立てる。例：日曜のリストへ移す場合は「日曜発注・月曜配達のため繰り越し」。
// 発注日の配達日は発注日の翌日以降で最初の営業日（発注日＝配達日の前日なので
// 通常は翌暦日）。
function carryNoteFor(target, supplier) {
  if (!SUPPLIER_CLOSED[supplier]) return null;
  const delivery = firstBusinessDayAfter(target, supplier);
  const dow = (ds) => DOW_JP[new Date(ds + "T00:00:00").getDay()];
  return `${dow(target)}曜発注・${dow(delivery)}曜配達のため繰り越し`;
}
// 繰り越し後の note：元の note に繰り越し文言を付ける（既に含まれていればそのまま）
function carryOverNote(origNote, noteText) {
  if (!noteText) return origNote || null;
  if (!origNote) return noteText;
  return origNote.includes(noteText) ? origNote : `${origNote}（${noteText}）`;
}

// 発注点以下の自動追加判定（純粋関数）
// item: 品目マスタの1件、rows: 追加先の日の既存行、skipItemIds: 追加先の日の削除記録の品目id集合、
// carryNote: 追加先が発注日へずれた場合の繰り越し文言（ずれない場合は null）。
// 追加すべきなら insert 用の行オブジェクト、不要なら null を返す。
// - 発注点以下でない品目（発注点0・未設定を含む）は追加しない（isLow で判定）
// - 追加先の日に同じ品目の行が既にあれば（完了済みでも）追加しない
// - 追加先の日に削除された品目は追加しない
// - 数量は不足数（発注点−現在庫、最低1）
function lowStockRow(item, rows, skipItemIds, dateStr, carryNote) {
  if (!item) return null;
  if (!isLow(item)) return null;
  if (skipItemIds && skipItemIds.has(item.id)) return null;
  if ((rows || []).some((r) => r.item_id === item.id)) return null;
  return {
    list_date: dateStr,
    item_id: item.id,
    name: item.name,
    qty: Math.max(1, num(item.reorder_point) - num(item.stock_qty)),
    unit: item.unit || null,
    kind: "order",
    supplier: item.supplier || null,
    note: carryNote ? `発注点以下で自動追加（${carryNote}）` : "発注点以下で自動追加"
  };
}

// 発注点以下の品目を、その日のリストへ自動で追加する。
// 発注タブの「リストへ」を手で押さなくても、発注すべき品目がその日の
// 発注・買い出しリストに載るようにするためのもの。
// 追加先は原則「今日」だが、休業設定のある仕入先は発注日（orderListDate）の
// リストへ入れる（成松は金・土・日に検出した分が日曜のリストへ入り月曜に届く）。
// skip（削除済み）判定は追加先の日付で効かせる。
// 判定はリスト読み込みのタイミングで、同一セッションでは追加先の日付ごとに1回だけ
// （削除した行が同じセッションの再読み込みで即座に戻らないようにするため。
//   別端末・再起動時は DB の削除記録（regular_order_skips）で判定される）。
// 定期便の自動追加の後に呼ばれる前提で、定期便で入った行は既存行として
// 扱われるため、同じ品目が二重に入ることはない（一意制約でも防がれる）。
// 付随処理なので失敗しても例外は投げない。
// 戻り値：1行でも追加したら true
async function ensureLowStockOrders() {
  const today = todayStr();
  if (!items.length) return false; // 品目未読み込みのうちは判定せず、次回に回す
  // 追加先の日付ごとに品目を分ける（休業設定のある仕入先だけ発注日へずれる）
  const groups = new Map(); // 追加先日付 -> [item]
  for (const item of items) {
    if (!isLow(item)) continue;
    const target = orderListDate(today, item.supplier);
    if (!groups.has(target)) groups.set(target, []);
    groups.get(target).push(item);
  }
  let added = false;
  for (const [target, groupItems] of groups) {
    if (lowStockEnsuredDates.has(target)) continue;
    lowStockEnsuredDates.add(target);
    try {
      // スタッフが削除した品目は、追加先の日は自動で戻さない（regular_order_skips を確認）
      const { data: skipRows } = await sb.from("regular_order_skips")
        .select("item_id").eq("list_date", target);
      const skipItemIds = new Set((skipRows || []).map((r) => r.item_id));
      // 追加直前に最新状態を取り直して重複を確認する
      const { data, error } = await sb.from("order_list_items")
        .select("id, item_id").eq("list_date", target);
      if (error) { console.error("発注点以下の重複確認に失敗:", error); continue; }
      const rows = data || [];
      for (const item of groupItems) {
        const carryNote = target !== today ? carryNoteFor(target, item.supplier) : null;
        const row = lowStockRow(item, rows, skipItemIds, target, carryNote);
        if (!row) continue;
        const { error: iErr } = await sb.from("order_list_items").insert(row);
        if (iErr) {
          // (list_date, item_id) の一意制約違反は、他端末が先に追加しただけなので正常扱い
          if (iErr.code === "23505") { added = true; rows.push({ item_id: item.id }); continue; }
          console.error("発注点以下の自動追加に失敗:", iErr); continue;
        }
        rows.push({ item_id: item.id });
        added = true;
      }
    } catch (e) {
      console.error("発注点以下の自動追加に失敗:", e);
    }
  }
  return added;
}

// 休業設定のある仕入先の未完了行が、発注日より前のリストに残っていたら、
// 発注日のリストへ移す。
// 例：成松の行が金曜のリストに残ったままの場合、金〜日のうちにアプリを
// 開いた時点で、その週末の発注日（日曜）のリストへ繰り越す。
// 手動で追加された行も対象。完了済みの行は移さない。
// 発注日当日のリストにある行は移さない（carryOverWindow の sources に含めない）。
// 移動先に同じ品目の行が既にある場合と、移動先で削除済み（skip）の場合は、
// 移動先へは足さず元の行だけを削除する（二重に増やさないため）。
// 同一セッションでは「仕入先×移動先日付」ごとに1回だけ判定する。
// 付随処理なので失敗しても例外は投げない。
// 戻り値：1行でも移動・削除したら true
async function migrateClosedSupplierRows() {
  if (!items.length) return false;
  const today = todayStr();
  let changed = false;
  for (const supplier of Object.keys(SUPPLIER_CLOSED)) {
    const win = carryOverWindow(today, supplier);
    if (!win) continue; // 繰り越し対象の範囲が無ければ不要
    const key = supplier + "@" + win.target;
    if (carryOverDoneKeys.has(key)) continue;
    carryOverDoneKeys.add(key);
    try {
      const { data: srcRows, error } = await sb.from("order_list_items")
        .select("*").in("list_date", win.sources).eq("done", false);
      if (error) { console.error("繰り越し対象の取得に失敗:", error); continue; }
      const targets = (srcRows || []).filter((r) => {
        const it = items.find((x) => x.id === r.item_id);
        return it && it.supplier === supplier;
      });
      if (!targets.length) continue;
      // 移動先の既存行と削除記録（skip）を先に把握する（skip は移動先の日付で効かせる）
      const { data: tRows } = await sb.from("order_list_items")
        .select("id, item_id").eq("list_date", win.target);
      const targetItemIds = new Set((tRows || [])
        .map((r) => r.item_id).filter((v) => v !== null && v !== undefined));
      const { data: skipRows } = await sb.from("regular_order_skips")
        .select("item_id").eq("list_date", win.target);
      const targetSkipIds = new Set((skipRows || []).map((r) => r.item_id));
      for (const r of targets) {
        const item = items.find((x) => x.id === r.item_id);
        const action = carryOverAction(r, item, targetItemIds, targetSkipIds);
        if (!action) continue;
        if (action === "move") {
          const { error: iErr } = await sb.from("order_list_items").insert({
            list_date: win.target,
            item_id: r.item_id,
            name: r.name,
            qty: r.qty,
            unit: r.unit,
            kind: r.kind,
            supplier: r.supplier,
            note: carryOverNote(r.note, carryNoteFor(win.target, supplier))
          });
          // 一意制約違反は、他端末が先に移しただけなので移動済みとして扱う。
          // それ以外の失敗では元の行を消さない（行を失わないため）。
          if (iErr && iErr.code !== "23505") {
            console.error("繰り越しの追加に失敗:", iErr); continue;
          }
          targetItemIds.add(r.item_id);
        }
        const { error: dErr } = await sb.from("order_list_items").delete().eq("id", r.id);
        if (dErr) { console.error("繰り越し元の削除に失敗:", dErr); continue; }
        changed = true;
      }
    } catch (e) {
      console.error("繰り越しに失敗:", e);
    }
  }
  return changed;
}

// リスト行の削除を記録する（その日はその品目が自動追加で戻らないようにする）。
// 定期便の自動追加と、発注点以下の自動追加の両方がこの記録を見る。
// 失敗しても削除自体は止めない。
async function recordListSkip(dateStr, itemId) {
  try {
    const { error } = await sb.from("regular_order_skips")
      .upsert({ list_date: dateStr, item_id: itemId },
        { onConflict: "list_date,item_id", ignoreDuplicates: true });
    if (error) console.error("リスト削除の記録に失敗:", error);
  } catch (e) {
    console.error("リスト削除の記録に失敗:", e);
  }
}

async function loadList() {
  if (!listDate) listDate = todayStr();
  const date = listDate;
  // 休業設定のある仕入先（成松など）の未完了行が発注日より前のリストに
  // 残っていたら、発注日のリストへ繰り越してから読み込む
  // （表示が移動後の状態になるように先にやる）
  const carried = await migrateClosedSupplierRows();
  const { data, error } = await sb.from("order_list_items")
    .select("*").eq("list_date", date)
    .order("created_at", { ascending: true });
  if (error) {
    // 空表示でごまかさず、失敗として再試行ボタンを出す
    console.error("リストの読み込みに失敗:", error);
    loadErrors.list = true;
    orderList = [];
    return;
  }
  loadErrors.list = false;
  orderList = data || [];
  // 表示日が今日なら、発注タブの「追加済み」判定も手元の行から合わせておく
  if (date === todayStr()) syncTodayOrderIds();
  // 繰り越しで今日の行が変わったのに別の日を見ている場合は、発注タブの
  // 「追加済み」判定だけを最新に合わせる
  if (carried && date !== todayStr()) await loadTodayOrderIds();
  // 定期便（金曜の辛麺スープ等）の下書きを自動追加する。追加したら取り直す
  if (await ensureRegularOrders(date)) await refetchListRows(date);
  // 発注点以下の品目を自動追加する（追加先は今日。ただし休業設定のある
  // 仕入先は発注日のリストへ）。今日を表示中なら取り直し、それ以外の日を
  // 見ている場合は発注タブの「追加済み」判定だけを最新に合わせる
  if (await ensureLowStockOrders()) {
    if (date === todayStr()) await refetchListRows(date);
    else await loadTodayOrderIds();
  }
}
// 表示中の日付の行を取り直して手元に反映する（自動追加の直後に使う）。
// 取得中に表示日が切り替わっていたら、手元の行は差し替えない。
async function refetchListRows(date) {
  const { data: fresh } = await sb.from("order_list_items")
    .select("*").eq("list_date", date)
    .order("created_at", { ascending: true });
  if (fresh && listDate === date) {
    orderList = fresh;
    if (date === todayStr()) syncTodayOrderIds();
  }
}
function syncTodayOrderIds() {
  todayOrderItemIds = new Set(
    orderList.filter((r) => r.kind === "order" && r.item_id !== null && r.item_id !== undefined)
      .map((r) => r.item_id)
  );
}
// 発注タブの「追加済み」判定用に、今日の発注行の品目idだけを取り直す
async function loadTodayOrderIds() {
  const { data, error } = await sb.from("order_list_items")
    .select("item_id").eq("list_date", todayStr()).eq("kind", "order")
    .not("item_id", "is", null);
  if (error) return; // 判定に使えないだけなので、読み込み自体は止めない
  todayOrderItemIds = new Set((data || []).map((r) => r.item_id));
}

// 仕入れ明細とリスト行の照合（純粋関数）
// rows: リスト行 [{id, item_id, name, done}], lines: 仕入れ明細 [{item_id, name}]
// - 明細に item_id があれば item_id 一致でのみ照合する
// - item_id が無い明細は、品目名の照合用正規化（normMatch）での一致で照合する
// - 完了済み（done）の行は対象外。同じ行が複数明細に当たっても1回だけ返す
function matchListRows(rows, lines) {
  const matched = [];
  const seen = new Set();
  for (const l of lines) {
    for (const r of rows) {
      if (r.done || seen.has(r.id)) continue;
      const hit = (l.item_id !== null && l.item_id !== undefined)
        ? r.item_id === l.item_id
        : normMatch(r.name) === normMatch(l.name);
      if (hit) { seen.add(r.id); matched.push(r); }
    }
  }
  return matched;
}

// 仕入れ登録後の連動：仕入れ日付のリストの未完了行を自動で完了にする。
// 付随処理なので失敗しても例外は投げず、仕入れ登録自体は成功のままにする。
// 戻り値：完了にした行の品名（重複なし）の配列
async function completeLinkedListItems(date, lines) {
  try {
    if (!date || !lines || !lines.length) return [];
    const { data, error } = await sb.from("order_list_items")
      .select("*").eq("list_date", date).eq("done", false);
    if (error) { console.error("リスト連動の取得に失敗:", error); return []; }
    const matched = matchListRows(data || [], lines);
    if (!matched.length) return [];
    const { error: uErr } = await sb.from("order_list_items")
      .update({ done: true, done_at: new Date().toISOString() })
      .in("id", matched.map((r) => r.id));
    if (uErr) { console.error("リスト連動の更新に失敗:", uErr); return []; }
    return [...new Set(matched.map((r) => r.name))];
  } catch (e) {
    console.error("リスト連動に失敗:", e);
    return [];
  }
}

// 履歴の「もっと見る」：取得件数を増やして再取得する
async function loadMoreHistory(btn) {
  if (!guardStart("history-more", btn)) return;
  try {
    eventsLimit += 200;
    const { data, error } = await sb.from("stock_events")
      .select("*, inventory_items(name, unit)")
      .order("created_at", { ascending: false }).limit(eventsLimit);
    if (error) { toastError("履歴の読み込みに失敗しました。" + RETRY_HINT); return; }
    events = data || [];
    eventsHasMore = events.length >= eventsLimit;
    renderHistory();
  } finally { guardEnd("history-more", btn); }
}

// 在庫数の変更＋イベント記録は DB の RPC apply_stock_change が同一トランザクションで行う。
// params は { delta }（相対加算。結果は0未満にならないようクランプされる）か
// { setQty }（絶対値設定）のどちらか一方だけを渡す。
// 成功したら適用後の在庫数を返し、ローカルの item.stock_qty も合わせる。
// 失敗したら toast を出して null を返す（成功扱いにしない）。
async function callStockRpc(item, type, params, note) {
  const args = {
    p_item_id: item.id, p_type: type,
    p_delta: null, p_set_qty: null, p_note: note || null
  };
  if (params.delta !== undefined) args.p_delta = params.delta;
  if (params.setQty !== undefined) args.p_set_qty = params.setQty;
  const { data, error } = await sb.rpc("apply_stock_change", args);
  if (error) { toastError("在庫の更新に失敗しました。" + RETRY_HINT); return null; }
  const after = num(data);
  item.stock_qty = after;
  return after;
}
const applyStockDelta = (item, type, delta, note) => callStockRpc(item, type, { delta }, note);
const applyStockSet = (item, type, setQty, note) => callStockRpc(item, type, { setQty }, note);

// Storage の写真を消す（孤児写真を残さないため）。成否を返す。
async function removePhoto(path) {
  if (!path) return true;
  const { error } = await sb.storage.from("purchase-photos").remove([path]);
  if (error) { console.warn("写真の削除に失敗:", error.message); return false; }
  return true;
}

// ---------- 描画：在庫 ----------
function itemCard(it) {
  const low = isLow(it);
  const meta = [];
  if (it.supplier) meta.push("仕入先: " + esc(it.supplier));
  if (it.reorder_point !== null && it.reorder_point !== undefined && num(it.reorder_point) > 0) meta.push(`発注点 ${fmtQty(it.reorder_point)}${esc(it.unit || "")}`);
  if (it.unit_price !== null && it.unit_price !== undefined) meta.push(`単価 ${fmtYen(it.unit_price)}`);
  return `<div class="card">
    <div class="card-top">
      <div>
        <div class="item-name">${esc(it.name)}${low ? '<span class="badge-low">要発注</span>' : ""}</div>
        <div class="item-meta">${meta.join(" ・ ")}</div>
      </div>
      <div class="qty-box"><span class="qty-num ${low ? "low" : ""}">${fmtQty(it.stock_qty)}</span><span class="qty-unit">${esc(it.unit || "")}</span></div>
    </div>
    <div class="card-actions">
      <button class="btn-use" data-act="out" data-id="${it.id}" type="button">使う −</button>
      <button class="btn-in" data-act="in" data-id="${it.id}" type="button">入庫 ＋</button>
      <button class="btn-edit" data-act="edit" data-id="${it.id}" type="button">編集</button>
    </div>
  </div>`;
}
// 在庫金額（単価が設定されている品目のみで計算）
function renderStockValue() {
  const el = $("stock-value");
  if (!items.length) { el.style.display = "none"; return; }
  let total = 0, priced = 0;
  for (const it of items) {
    if (it.unit_price !== null && it.unit_price !== undefined) {
      total += num(it.stock_qty) * num(it.unit_price);
      priced++;
    }
  }
  el.style.display = "";
  el.innerHTML = `<span class="sv-label">在庫金額</span><span class="sv-amount">${fmtYen(total)}</span>` +
    (priced < items.length
      ? `<div class="sv-note">単価が入っている ${priced} / ${items.length} 品目だけで計算しています（未設定の品目は含みません）</div>`
      : "");
}
function renderStock() {
  renderStockValue();
  const q = normSearch($("search").value.trim());
  let list = sortedItems();
  if (q) list = list.filter((it) => normSearch(it.name).includes(q) || normSearch(it.supplier || "").includes(q));
  if (!list.length) { $("stock-list").innerHTML = '<div class="empty">品目がありません</div>'; return; }
  let html = "", lastCat = null;
  for (const it of list) {
    if (it.category !== lastCat) { html += `<div class="cat-head">${esc(it.category)}</div>`; lastCat = it.category; }
    html += itemCard(it);
  }
  $("stock-list").innerHTML = html;
}

// ---------- 描画：発注 ----------
function renderOrder() {
  // 不足の深刻さ順：不足数÷発注点 の割合が大きい順、次いで不足数が多い順
  const lows = sortedItems().filter(isLow).sort((a, b) => {
    const shortA = num(a.reorder_point) - num(a.stock_qty);
    const shortB = num(b.reorder_point) - num(b.stock_qty);
    const ratioA = shortA / num(a.reorder_point);
    const ratioB = shortB / num(b.reorder_point);
    if (ratioB !== ratioA) return ratioB - ratioA;
    return shortB - shortA;
  });
  const badge = $("order-badge");
  badge.style.display = lows.length ? "" : "none";
  badge.textContent = lows.length;
  if (!lows.length) { $("order-list").innerHTML = '<div class="empty">発注が必要な品目はありません</div>'; return; }
  $("order-list").innerHTML = lows.map((it) => {
    const short = num(it.reorder_point) - num(it.stock_qty);
    const shortText = short > 0 ? `あと ${fmtQty(short)}${esc(it.unit || "")} 不足` : "在庫が発注点以下です";
    const inList = todayOrderItemIds.has(it.id);
    // まかなう発注日は成松のカードに警告を出す（表示のみ）
    const cover = coverWarning(todayStr(), it.supplier);
    return `<div class="card">
      <div class="card-top">
        <div>
          <div class="item-name">${esc(it.name)}</div>
          <div class="item-meta">仕入先: ${esc(it.supplier || "—")} ・ 発注点 ${fmtQty(it.reorder_point)}${esc(it.unit || "")}</div>
        </div>
        <div class="qty-box"><span class="qty-num low">${fmtQty(it.stock_qty)}</span><span class="qty-unit">${esc(it.unit || "")}</span></div>
      </div>
      <div class="order-short">${shortText}</div>
      ${cover ? `<div class="cover-warn">⚠️ ${esc(cover.rowNote)}</div>` : ""}
      <div class="card-actions">
        <button class="btn-in" data-act="in" data-id="${it.id}" type="button">入庫 ＋</button>
        ${inList
          ? '<button class="btn-edit" type="button" disabled>リスト追加済み</button>'
          : `<button class="btn-edit" data-act="list-add-order" data-id="${it.id}" type="button">リストへ</button>`}
      </div>
    </div>`;
  }).join("");
}

// ---------- 描画：棚卸し ----------
function renderCount() {
  if (!items.length) { $("count-list").innerHTML = '<div class="empty">品目がありません</div>'; return; }
  let html = "", lastCat = null;
  for (const it of sortedItems()) {
    if (it.category !== lastCat) { html += `<div class="cat-head">${esc(it.category)}</div>`; lastCat = it.category; }
    html += `<div class="card">
      <div class="card-top">
        <div>
          <div class="item-name">${esc(it.name)}</div>
          <div class="item-meta">帳簿の在庫： ${fmtQty(it.stock_qty)}${esc(it.unit || "")}</div>
        </div>
      </div>
      <div class="count-row">
        <input type="number" inputmode="decimal" step="any" min="0" id="count-${it.id}" placeholder="実数">
        <button class="btn-save" data-act="count" data-id="${it.id}" type="button">保存</button>
      </div>
      <div class="diff" id="diff-${it.id}"></div>
    </div>`;
  }
  $("count-list").innerHTML = html;
}

// ---------- 描画：履歴 ----------
function renderHistory() {
  const moreBtn = $("btn-history-more");
  if (moreBtn) moreBtn.style.display = eventsHasMore ? "" : "none";
  if (!events.length) { $("history-list").innerHTML = '<div class="empty">履歴はまだありません</div>'; return; }
  $("history-list").innerHTML = events.map((ev) => {
    const name = ev.inventory_items ? ev.inventory_items.name : "(品目)";
    const unit = ev.inventory_items ? (ev.inventory_items.unit || "") : "";
    const d = num(ev.delta);
    const sign = d > 0 ? "+" : "";
    return `<div class="hist-row">
      <div class="hist-type ${esc(ev.type)}">${esc(TYPE_LABEL[ev.type] || ev.type)}</div>
      <div class="hist-main">
        <div class="hist-name">${esc(name)}</div>
        <div class="hist-detail">${fmtDT(ev.created_at)} ・ ${fmtQty(ev.before_qty)} → ${fmtQty(ev.after_qty)}${esc(unit)}</div>
      </div>
      <div class="hist-delta">${sign}${fmtQty(d)}${esc(unit)}</div>
    </div>`;
  }).join("");
}

// ---------- 描画：発注・買い出しリスト ----------
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
function renderList() {
  const label = $("list-date-label");
  if (!label) return;
  const d = new Date((listDate || todayStr()) + "T00:00:00");
  label.textContent = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WEEKDAYS[d.getDay()]}）`;
  if (loadErrors.list) {
    const clearBtn = $("list-clear-done");
    if (clearBtn) clearBtn.style.display = "none";
    $("list-groups").innerHTML = loadErrorHtml("retry-list");
    return;
  }
  const clearBtn = $("list-clear-done");
  if (clearBtn) clearBtn.style.display = orderList.some((r) => r.done) ? "" : "none";
  const viewDate = listDate || todayStr();
  const rowHtml = (r) => {
    const meta = [];
    if (r.kind === "order" && r.supplier) meta.push("仕入先: " + esc(r.supplier));
    if (r.note) meta.push(esc(r.note));
    if (r.done && r.done_at) meta.push("完了 " + fmtDT(r.done_at));
    const qtyText = r.qty !== null && r.qty !== undefined
      ? `<span class="list-qty">${fmtQty(r.qty)}${esc(r.unit || "")}</span>` : "";
    // まかなう発注日のリストでは成松の行に警告を付ける（表示のみ）
    const cover = coverWarning(viewDate, rowSupplier(r));
    return `<div class="list-row${r.done ? " done" : ""}">
      <input type="checkbox" class="list-check" data-act="list-toggle" data-id="${r.id}" ${r.done ? "checked" : ""}>
      <div class="list-main" data-act="list-toggle-row" data-id="${r.id}">
        <div class="list-name">${esc(r.name)}${qtyText}</div>
        ${meta.length ? `<div class="list-meta">${meta.join(" ・ ")}</div>` : ""}
        ${cover ? `<div class="cover-warn">⚠️ ${esc(cover.rowNote)}</div>` : ""}
      </div>
      <button class="btn-danger-inline" data-act="list-del" data-id="${r.id}" type="button">削除</button>
    </div>`;
  };
  const groupHtml = (kind, title) => {
    const rows = orderList.filter((r) => r.kind === kind);
    if (!rows.length) return "";
    return `<div class="pc-head">${title}（${rows.length}件）</div>` + rows.map(rowHtml).join("");
  };
  const html = groupHtml("order", "発注（業者へ）") + groupHtml("shopping", "買い出し");
  // まかなう発注日のリストに成松の行がある場合だけ、上部に警告バナーを出す
  const coverSuppliers = [...new Set(orderList.map(rowSupplier).filter(Boolean))];
  const banners = coverSuppliers
    .map((s) => coverWarning(viewDate, s))
    .filter(Boolean)
    .map((c) => `<div class="cover-banner">⚠️ ${esc(c.banner)}</div>`)
    .join("");
  $("list-groups").innerHTML = banners + (html ||
    '<div class="empty">この日のリストはまだありません。下のフォームから追加できます</div>');
}

// リストの行テキスト（コピー用・画面表示共通の並び）
function listRowText(r) {
  let s = `・${r.done ? "☑" : "□"} ${r.name}`;
  if (r.qty !== null && r.qty !== undefined) s += ` ${fmtQty(r.qty)}${r.unit || ""}`;
  if (r.kind === "order" && r.supplier) s += `（${r.supplier}）`;
  if (r.note) s += ` ※${r.note}`;
  return s;
}
function buildListText() {
  const d = new Date((listDate || todayStr()) + "T00:00:00");
  const lines = [`${d.getMonth() + 1}/${d.getDate()}（${WEEKDAYS[d.getDay()]}） 発注・買い出しリスト`];
  for (const [kind, title] of [["order", "【発注】"], ["shopping", "【買い出し】"]]) {
    const rows = orderList.filter((r) => r.kind === kind);
    if (!rows.length) continue;
    lines.push(title);
    for (const r of rows) lines.push(listRowText(r));
  }
  if (lines.length === 1) lines.push("（この日のリストはまだありません）");
  return lines.join("\n");
}
async function copyListText(btn) {
  const text = buildListText();
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      toast("リストをコピーしました");
      return;
    } catch (_) { /* 失敗したらテキスト表示にフォールバックする */ }
  }
  const ta = $("list-copy-text");
  ta.style.display = "";
  ta.value = text;
  ta.focus();
  ta.select();
  toast("コピーできない環境のため、テキストを表示しました。長押しでコピーしてください");
}

function shiftListDate(delta) {
  const d = new Date((listDate || todayStr()) + "T00:00:00");
  d.setDate(d.getDate() + delta);
  listDate = `${monthOf(d)}-${String(d.getDate()).padStart(2, "0")}`;
  $("list-copy-text").style.display = "none";
  loadList().then(renderList);
}
function gotoListToday() {
  listDate = todayStr();
  $("list-copy-text").style.display = "none";
  loadList().then(renderList);
}

// 完了チェックの切り替え（done_at も一緒に記録する）
async function toggleListDone(row, checked) {
  const { error } = await sb.from("order_list_items")
    .update({ done: checked, done_at: checked ? new Date().toISOString() : null })
    .eq("id", row.id);
  if (error) { toastError("更新に失敗しました。" + RETRY_HINT); renderList(); return; }
  row.done = checked;
  row.done_at = checked ? new Date().toISOString() : null;
  renderList();
}
async function deleteListRow(row) {
  const { error } = await sb.from("order_list_items").delete().eq("id", row.id);
  if (error) { toastError("削除に失敗しました：" + error.message + "。" + RETRY_HINT); return; }
  // 品目に紐づく行を消した日は、削除したことを記録して自動で戻らないようにする
  // （定期便・発注点以下の自動追加の両方が対象。手動で足し直すことはできる）
  if (row.item_id !== null && row.item_id !== undefined) await recordListSkip(listDate, row.item_id);
  if (listDate === todayStr()) syncTodayOrderIdsFromDelete(row);
  await loadList();
  renderList();
  renderOrder();
}
// 削除した行が今日の発注行だった場合、「追加済み」判定からも外す
function syncTodayOrderIdsFromDelete(row) {
  if (row.kind !== "order" || row.item_id === null || row.item_id === undefined) return;
  if (!orderList.some((r) => r.id !== row.id && r.kind === "order" && r.item_id === row.item_id)) {
    todayOrderItemIds.delete(row.item_id);
  }
}
async function clearDoneList(btn) {
  if (!guardStart("list-clear", btn)) return;
  try {
    // 完了した行も消える場合は、品目に紐づく行について削除の記録を残して
    // 自動で戻らないようにする（定期便・発注点以下の自動追加の両方が対象）
    for (const r of orderList) {
      if (r.done && r.item_id !== null && r.item_id !== undefined) await recordListSkip(listDate, r.item_id);
    }
    const { error } = await sb.from("order_list_items").delete()
      .eq("list_date", listDate).eq("done", true);
    if (error) { toastError("削除に失敗しました：" + error.message + "。" + RETRY_HINT); return; }
    toast("完了した項目を削除しました");
    await loadList();
    if (listDate === todayStr()) syncTodayOrderIds();
    renderList();
    renderOrder();
  } finally { guardEnd("list-clear", btn); }
}

// 追加フォームの種別切り替え
function setListKind(kind) {
  listKind = kind;
  $("list-kind-order").classList.toggle("active", kind === "order");
  $("list-kind-shopping").classList.toggle("active", kind === "shopping");
}

// 追加フォーム送信：品名が既存の品目と完全一致したら item_id・単位・仕入先を紐づける
async function submitListAdd(btn) {
  if (!guardStart("list-add", btn)) return;
  try {
    const name = $("list-name").value.trim();
    if (!name) { toastError("品名を入れてください"); return; }
    const qtyParsed = parseNumField($("list-qty").value);
    if (qtyParsed === "invalid") { toastError("数量は0以上の数値で入れてください"); return; }
    const m = matchItem(name);
    const unitVal = $("list-unit").value.trim();
    const supVal = $("list-supplier").value.trim();
    const { error } = await sb.from("order_list_items").insert({
      list_date: listDate,
      item_id: m ? m.id : null,
      name,
      qty: qtyParsed,
      unit: unitVal || (m ? (m.unit || null) : null),
      kind: listKind,
      supplier: supVal || (m && listKind === "order" ? (m.supplier || null) : null),
      note: $("list-note").value.trim() || null
    });
    if (error) {
      // (list_date, item_id) の一意制約：同じ品目がその日のリストに既にある
      if (error.code === "23505") { toastError("その品目は、この日のリストに既に入っています"); return; }
      toastError("追加に失敗しました：" + error.message + "。" + RETRY_HINT);
      return;
    }
    toast("リストに追加しました");
    $("list-name").value = "";
    $("list-qty").value = "";
    $("list-unit").value = "";
    $("list-note").value = "";
    $("list-match").textContent = "";
    await loadList();
    renderList();
    renderOrder();
  } finally { guardEnd("list-add", btn); }
}

// 発注タブの「リストへ」：今日のリストに発注として追加する。
// 数量の初期値は不足数（発注点−現在庫、最低1）。
async function addToListFromOrder(item, btn) {
  const key = "list-add-order-" + item.id;
  if (!guardStart(key, btn)) return;
  try {
    if (todayOrderItemIds.has(item.id)) { toast("今日のリストに入っています"); return; }
    const short = Math.max(1, num(item.reorder_point) - num(item.stock_qty));
    const { error } = await sb.from("order_list_items").insert({
      list_date: todayStr(),
      item_id: item.id,
      name: item.name,
      qty: short,
      unit: item.unit || null,
      kind: "order",
      supplier: item.supplier || null,
      note: null
    });
    if (error) {
      // 一意制約違反は、他の端末で既に追加されていただけなので追加済みとして扱う
      if (error.code === "23505") {
        todayOrderItemIds.add(item.id);
        toast("今日のリストに入っています");
        renderOrder();
        return;
      }
      toastError("リストへの追加に失敗しました：" + error.message + "。" + RETRY_HINT);
      return;
    }
    todayOrderItemIds.add(item.id);
    toast(`「${item.name}」を今日の発注リストに追加しました`);
    if (listDate === todayStr()) { await loadList(); renderList(); }
    renderOrder();
  } finally { guardEnd(key, btn); }
}

function renderAll() { renderStock(); renderOrder(); renderCount(); renderHistory(); renderPurchases(); renderPriceChanges(); renderList(); renderItemList(); }

// ---------- 数量モーダル ----------
function openQty(item, type) {
  qtyTarget = { item, type };
  $("qty-title").textContent = type === "in" ? "入庫" : "使う";
  $("qty-item").textContent = `${item.name}（今の在庫 ${fmtQty(item.stock_qty)}${item.unit || ""}）`;
  $("qty-input").value = 1;
  $("qty-modal").style.display = "";
}
function closeQty() { $("qty-modal").style.display = "none"; qtyTarget = null; }
async function submitQty() {
  const btn = $("qty-ok");
  if (!guardStart("qty", btn)) return;
  try { await submitQtyInner(); } finally { guardEnd("qty", btn); }
}
async function submitQtyInner() {
  if (!qtyTarget) return;
  const q = num($("qty-input").value);
  if (!(q > 0)) { toastError("数量を入れてください"); return; }
  const { item, type } = qtyTarget;
  if (type === "out" && num(item.stock_qty) - q < 0) {
    if (!confirm("在庫がマイナスになりますが続けますか？")) return;
  }
  const after = await applyStockDelta(item, type, type === "in" ? q : -q, null);
  if (after !== null) {
    toast(`${item.name} を ${fmtQty(after)}${item.unit || ""} にしました`);
    closeQty();
    await loadAll();
  }
}

// ---------- 品目編集モーダル ----------
function openEdit(item) {
  editTarget = item || null;
  $("edit-title").textContent = item ? "品目を編集" : "品目を追加";
  $("edit-stock-label").textContent = item ? "現在の在庫数（直接設定）" : "初期在庫数（今ある数）";
  $("edit-name").value = item ? item.name : "";
  $("edit-category").value = item ? item.category : "食材";
  $("edit-unit").value = item ? (item.unit || "") : "";
  $("edit-supplier").value = item ? (item.supplier || "") : "";
  $("edit-rp").value = item && item.reorder_point !== null && item.reorder_point !== undefined ? item.reorder_point : "";
  $("edit-stock").value = item ? fmtQty(item.stock_qty) : 0;
  $("edit-price").value = item && item.unit_price !== null && item.unit_price !== undefined ? item.unit_price : "";
  $("edit-archive").style.display = item ? "" : "none";
  $("edit-modal").style.display = "";
}
function closeEdit() { $("edit-modal").style.display = "none"; editTarget = null; }
async function submitEdit(ev) {
  ev.preventDefault();
  const btn = document.querySelector('#edit-form button[type="submit"]');
  if (!guardStart("edit", btn)) return;
  try { await submitEditInner(); } finally { guardEnd("edit", btn); }
}
async function submitEditInner() {
  const name = $("edit-name").value.trim();
  if (!name) { toastError("品目名を入れてください"); return; }
  // 品目名の重複チェック（DBの英語エラーをそのまま出さないよう、保存前に日本語で止める）
  const selfId = editTarget ? editTarget.id : null;
  if (items.some((it) => it.name === name && it.id !== selfId)) {
    toastError("同じ名前の品目があります"); return;
  }
  const { data: dupRows, error: dupErr } = await sb.from("inventory_items")
    .select("id").eq("name", name).limit(1);
  if (dupErr) { toastError("保存に失敗しました：" + dupErr.message); return; }
  if (dupRows && dupRows.length && dupRows[0].id !== selfId) {
    toastError("同じ名前の品目があります"); return;
  }
  // 在庫数欄：空欄なら在庫変更をしない（空欄＝変更なし）。負数・数値でないものはエラーで止める。
  const stockParsed = parseNumField($("edit-stock").value);
  if (stockParsed === "invalid") { toastError("在庫数は0以上の数値で入れてください"); return; }
  const stockProvided = stockParsed !== null;
  const newStock = stockProvided ? stockParsed : 0;
  // 発注点・単価も、空欄（＝未設定）はよいが負数・数値でないものは止める
  const rpParsed = parseNumField($("edit-rp").value);
  if (rpParsed === "invalid") { toastError("発注点は0以上の数値で入れてください"); return; }
  const priceParsed = parseNumField($("edit-price").value);
  if (priceParsed === "invalid") { toastError("単価は0以上の数値で入れてください"); return; }
  const fields = {
    name,
    category: $("edit-category").value,
    unit: $("edit-unit").value.trim(),
    supplier: $("edit-supplier").value.trim(),
    reorder_point: rpParsed,
    unit_price: priceParsed
  };
  if (editTarget) {
    const { error } = await sb.from("inventory_items").update(fields).eq("id", editTarget.id);
    if (error) { toastError("保存に失敗しました：" + error.message); return; }
    Object.assign(editTarget, fields);
    if (stockProvided && newStock !== num(editTarget.stock_qty)) {
      const after = await applyStockSet(editTarget, "adjust", newStock, "在庫数を直接設定");
      if (after === null) return;
    }
    toast("保存しました");
  } else {
    const maxSort = items.reduce((m, it) => Math.max(m, it.sort_order || 0), 0);
    const { data, error } = await sb.from("inventory_items")
      .insert({ ...fields, stock_qty: 0, sort_order: maxSort + 1 })
      .select().single();
    if (error) { toastError("追加に失敗しました：" + error.message); return; }
    if (stockProvided && newStock !== 0) {
      const after = await applyStockSet(data, "adjust", newStock, "初期在庫");
      if (after === null) return;
    }
    toast("品目を追加しました");
  }
  closeEdit();
  await loadAll();
}
async function archiveItem() {
  if (!editTarget) return;
  if (!confirm(`「${editTarget.name}」をアーカイブしますか？\n一覧から消えますが、履歴は残ります。`)) return;
  const { error } = await sb.from("inventory_items").update({ active: false }).eq("id", editTarget.id);
  if (error) { toastError("アーカイブに失敗しました：" + error.message); return; }
  toast("アーカイブしました");
  closeEdit();
  await loadAll();
}

// ---------- 棚卸し保存 ----------
async function submitCount(item, inputEl, btn) {
  const key = "count-" + item.id;
  if (!guardStart(key, btn)) return;
  try { await submitCountInner(item, inputEl); } finally { guardEnd(key, btn); }
}
async function submitCountInner(item, inputEl) {
  const raw = inputEl.value;
  if (raw === "") { toastError("実数を入れてください"); return; }
  const counted = parseNumField(raw);
  if (counted === null || counted === "invalid") {
    toastError("実数は0以上の数値で入れてください"); return;
  }
  const before = num(item.stock_qty);
  const after = await applyStockSet(item, "stocktake", counted, "棚卸し");
  if (after === null) return;
  const diff = counted - before;
  // 再描画（loadAll）で他の行の入力中実数や差分表示が消えないよう、全行分を控えて復元する
  const savedInputs = {}, savedDiffs = {};
  document.querySelectorAll('input[id^="count-"]').forEach((el) => { savedInputs[el.id] = el.value; });
  document.querySelectorAll('[id^="diff-"]').forEach((el) => {
    if (el.textContent) savedDiffs[el.id] = { cls: el.className, text: el.textContent };
  });
  await loadAll();
  for (const [id, v] of Object.entries(savedInputs)) {
    const el = $(id);
    if (el) el.value = v;
  }
  for (const [id, d] of Object.entries(savedDiffs)) {
    const el = $(id);
    if (el) { el.className = d.cls; el.textContent = d.text; }
  }
  const dEl = $("diff-" + item.id);
  if (dEl) {
    const cls = diff > 0 ? "plus" : diff < 0 ? "minus" : "zero";
    dEl.className = "diff " + cls;
    dEl.textContent = diff === 0 ? "差はありませんでした" : `差 ${diff > 0 ? "+" : ""}${fmtQty(diff)}${item.unit || ""}（帳簿 ${fmtQty(before)} → 実数 ${fmtQty(counted)}）`;
  }
  toast(`${item.name} の在庫を ${fmtQty(counted)}${item.unit || ""} に合わせました`);
}

// ---------- 仕入れ ----------
async function loadPurchases() {
  const from = purMonth + "-01";
  const [y, m] = purMonth.split("-").map(Number);
  const to = monthOf(new Date(y, m, 1)) + "-01";
  const { data, error } = await sb.from("purchases")
    .select("*, purchase_items(*)")
    .gte("purchase_date", from).lt("purchase_date", to)
    .order("purchase_date", { ascending: false })
    .order("created_at", { ascending: false });
  if (error) {
    // 空表示でごまかさず、失敗として再試行ボタンを出す
    console.error("仕入れの読み込みに失敗:", error);
    loadErrors.purchases = true;
    purchases = [];
    return;
  }
  loadErrors.purchases = false;
  purchases = data || [];
  // 写真のサムネイル用に署名付きURLを付ける
  for (const p of purchases) {
    p.thumbUrl = null;
    if (p.photo_path) {
      const { data: s } = await sb.storage.from("purchase-photos")
        .createSignedUrl(p.photo_path, 3600);
      if (s) p.thumbUrl = s.signedUrl;
    }
  }
}
function renderPurchases() {
  const [y, m] = (purMonth || monthOf(new Date())).split("-").map(Number);
  $("pur-month-label").textContent = `${y}年${m}月`;
  if (loadErrors.purchases) {
    $("purchase-summary").innerHTML = "";
    $("purchase-list").innerHTML = loadErrorHtml("retry-purchases");
    return;
  }
  const total = purchases.reduce((s, p) => s + num(p.total_amount), 0);
  const bySupplier = new Map();
  for (const p of purchases) {
    const k = p.supplier || "（仕入先なし）";
    bySupplier.set(k, (bySupplier.get(k) || 0) + num(p.total_amount));
  }
  const supRows = [...bySupplier.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<div class="pur-sup-row"><span>${esc(k)}</span><span>${fmtYen(v)}</span></div>`)
    .join("");
  $("purchase-summary").innerHTML = `<div class="card">
      <div class="pur-total-label">${y}年${m}月の仕入れ合計</div>
      <div class="pur-total">${fmtYen(total)}</div>
      ${supRows ? `<div class="pur-sup-head">仕入先別</div>${supRows}` : ""}
    </div>`;
  if (!purchases.length) {
    $("purchase-list").innerHTML = '<div class="empty">この月の仕入れはまだ登録されていません</div>';
    return;
  }
  $("purchase-list").innerHTML = purchases.map((p) => {
    const lines = (p.purchase_items || []).map((li) =>
      `<div class="pur-line">${esc(li.name)}${li.qty !== null && li.qty !== undefined ? ` × ${fmtQty(li.qty)}` : ""}${li.amount !== null && li.amount !== undefined ? `　${fmtYen(li.amount)}` : ""}</div>`
    ).join("");
    return `<div class="card">
      <div class="card-top">
        <div>
          <div class="item-name">${esc(p.supplier || "（仕入先なし）")}</div>
          <div class="item-meta">${esc(p.purchase_date)}${p.note ? " ・ " + esc(p.note) : ""}</div>
        </div>
        <div class="qty-box"><span class="pur-amount">${fmtYen(p.total_amount)}</span></div>
      </div>
      ${lines}
      <div class="pur-card-foot">
        ${p.thumbUrl ? `<img class="pur-thumb" src="${esc(p.thumbUrl)}" alt="納品書・領収書の写真">` : ""}
        <button class="btn-danger-inline" data-act="pur-del" data-id="${p.id}" type="button">削除</button>
      </div>
    </div>`;
  }).join("");
}
function shiftPurMonth(delta) {
  const [y, m] = purMonth.split("-").map(Number);
  purMonth = monthOf(new Date(y, m - 1 + delta, 1));
  loadPurchases().then(renderPurchases);
}

// ----- 仕入れ登録フォーム -----
// 品名 → 品目マスタの照合（仕入れ明細・価格変更・リスト追加で共通に使う）
// 1. 完全一致を優先する
// 2. 無ければ正規化一致（normMatch：表記ゆれ＋空白除去）で照合する。
//    ただし正規化で複数候補が当たる場合は、誤った紐付けを避けるため紐付けない。
function matchItem(name) {
  const n = (name || "").trim();
  if (!n) return null;
  const exact = items.find((it) => it.name === n);
  if (exact) return exact;
  const key = normMatch(n);
  if (!key) return null;
  const cands = items.filter((it) => normMatch(it.name) === key);
  return cands.length === 1 ? cands[0] : null;
}
function addPurRow(data) {
  const d = data || {};
  const row = document.createElement("div");
  row.className = "pur-row";
  const matched = matchItem(d.name);
  row.innerHTML = `
    <input class="pr-name" type="text" placeholder="品名" value="${esc(d.name ?? "")}">
    <div class="pur-row-nums">
      <input class="pr-qty" type="number" inputmode="decimal" step="any" placeholder="数量" value="${d.qty ?? ""}">
      <input class="pr-price" type="number" inputmode="decimal" step="any" placeholder="単価" value="${d.unit_price ?? ""}">
      <input class="pr-amount" type="number" inputmode="numeric" step="1" placeholder="金額" value="${d.amount ?? ""}">
      <button class="pr-del" type="button" title="この行を消す">×</button>
    </div>
    <div class="pr-match">${matched ? `既存の品目「${esc(matched.name)}」と一致しています` : ""}</div>
    <label class="pr-apply" style="display:none">
      <input type="checkbox" class="pr-apply-check"> この単価を品目「<span class="pr-apply-name"></span>」に反映する
    </label>
    <label class="pr-apply pr-stock" style="display:none">
      <input type="checkbox" class="pr-stock-check" checked> この数量を<span class="pr-stock-name"></span>の在庫に足す
    </label>
    <div class="pr-register" style="display:none">
      <label class="pr-apply">
        <input type="checkbox" class="pr-reg-check" checked> 品目として登録する（次回から自動で紐づきます）
      </label>
      <div class="pr-reg-fields">
        <input class="pr-reg-unit" type="text" placeholder="単位" value="${esc(d.unit ?? "個")}">
        <select class="pr-reg-cat">
          ${CAT_ORDER.map((c) => `<option value="${esc(c)}"${c === "その他" ? " selected" : ""}>${esc(c)}</option>`).join("")}
        </select>
      </div>
    </div>`;
  row.querySelector(".pr-del").addEventListener("click", () => row.remove());
  const refresh = () => {
    const m = matchItem(row.querySelector(".pr-name").value);
    row.querySelector(".pr-match").textContent =
      m ? `既存の品目「${m.name}」と一致しています` : "";
    const apply = row.querySelector(".pr-apply-check").closest("label");
    const stock = row.querySelector(".pr-stock");
    const stockCheck = row.querySelector(".pr-stock-check");
    const register = row.querySelector(".pr-register");
    const regCheck = row.querySelector(".pr-reg-check");
    if (m) {
      apply.style.display = "";
      row.querySelector(".pr-apply-name").textContent = m.name;
      stock.style.display = "";
      row.querySelector(".pr-stock-name").textContent = `品目「${m.name}」`;
      register.style.display = "none";
      // 未一致→一致に変わった時だけデフォルトONにする
      // （一致したままの再入力では、スタッフが外したチェックを戻さない）
      if (!row.dataset.itemId) stockCheck.checked = true;
    } else {
      apply.style.display = "none";
      register.style.display = "";
      // 未登録の行は「品目として登録する」がONのときだけ在庫加算を選べる
      stock.style.display = regCheck.checked ? "" : "none";
      row.querySelector(".pr-stock-name").textContent = "新しい品目";
    }
    row.dataset.itemId = m ? String(m.id) : "";
  };
  // 「品目として登録する」を外したら、在庫加算のチェックも隠す
  row.querySelector(".pr-reg-check").addEventListener("change", (e) => {
    if (!row.dataset.itemId) {
      row.querySelector(".pr-stock").style.display = e.target.checked ? "" : "none";
    }
  });
  row.querySelector(".pr-name").addEventListener("input", refresh);
  refresh();
  $("pur-items").appendChild(row);
}
function openPurchaseForm(statusText) {
  purPhotoPath = null;
  $("pur-photo-preview").style.display = "none";
  $("pur-status").textContent = statusText || "";
  $("pur-date").value = todayStr();
  $("pur-supplier").value = "";
  $("pur-total").value = "";
  $("pur-note").value = "";
  $("pur-items").innerHTML = "";
  addPurRow();
  $("purchase-modal").style.display = "";
}
function closePurchase() {
  $("purchase-modal").style.display = "none";
  // 「やめる」で閉じた場合は、アップロード済みの写真を Storage に残さない
  if (purPhotoPath) { const p = purPhotoPath; purPhotoPath = null; removePhoto(p); }
}

// 読み取り失敗時の表示。AIキー未設定なら管理者への連絡を案内する。
function showAiError(rawMsg) {
  const msg = String(rawMsg || "");
  if (msg.includes("AIキーが未設定")) {
    $("pur-status").textContent =
      "AIキーが未設定です。管理者に連絡してください（手入力での登録もできます）。";
    toastError("AIキーが未設定です。管理者に連絡してください");
  } else {
    $("pur-status").textContent = "読み取りに失敗しました：" + msg + "　手入力で登録できます。";
  }
}

// アップロード前の画像縮小：長辺1600px以下にし、JPEG に変換してから上げる。
// そのまま上げると数MB級の写真で読み取りが遅く・失敗しやすいため。
// HEIC も（ブラウザが表示できる環境では）JPEG 化される。
// 変換できなかった場合は null を返し、呼び出し側は元のファイルをそのまま使う。
async function resizeForUpload(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = url;
    });
    const MAX = 1600;
    const scale = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    return blob || null;
  } catch (_) {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 写真 →（縮小して）Storage アップロード → Edge Function で読み取り
// 読み取りに失敗した写真は Storage に残さない（孤児対策）。
// 読み取りは60秒でタイムアウトにして、画面が固まらないようにする。
// 応答が null・想定外の形でも例外で固まらないよう try/catch で包む。
async function handlePhotoFile(file) {
  if (!file) return;
  // 読み取りが終わる前に空のまま登録されて「仕入先なし ¥0」になるのを防ぐ
  purReading = true;
  $("pur-save").disabled = true;
  try {
    await handlePhotoFileInner(file);
  } finally {
    purReading = false;
    $("pur-save").disabled = false;
  }
}
async function handlePhotoFileInner(file) {
  openPurchaseForm("写真を準備しています…");
  let uploadBody = file;
  let ext = (file.name.split(".").pop() || "jpg").toLowerCase();
  let contentType = file.type || "image/jpeg";
  const resized = await resizeForUpload(file);
  if (resized) { uploadBody = resized; ext = "jpg"; contentType = "image/jpeg"; }
  const path = `app/${Date.now()}.${ext}`;
  try {
    $("pur-status").textContent = "写真をアップロードしています…";
    const { error: upErr } = await sb.storage.from("purchase-photos")
      .upload(path, uploadBody, { contentType });
    if (upErr) {
      $("pur-status").textContent = "アップロードに失敗しました：" + upErr.message;
      toastError("写真のアップロードに失敗しました");
      return;
    }
    purPhotoPath = path;
    const prev = $("pur-photo-preview");
    prev.src = URL.createObjectURL(file);
    prev.style.display = "";
    $("pur-status").textContent = "AIが読み取っています…（少し待ちます）";
    // 60秒でタイムアウト（応答が返らないまま固まるのを防ぐ）
    const invokePromise = sb.functions.invoke("read-purchase-photo", {
      body: { photo_path: path },
    });
    invokePromise.catch(() => { /* タイムアウト後に遅れて失敗しても無視する */ });
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("読み取りがタイムアウトしました。混み合っている場合があります。少し待って、もう一度お試しください")), 170000));
    const { data, error } = await Promise.race([invokePromise, timeoutPromise]);
    if (error) {
      // 関数の応答ボディ（{ error: ... }）が取れればそちらを優先する
      let msg = error.message || String(error);
      try {
        const j = await error.context.json();
        if (j && j.error) msg = j.error;
      } catch (_) { /* 取れなければ error.message のまま */ }
      await removePhoto(path);
      purPhotoPath = null;
      showAiError(msg);
      return;
    }
    if (!data) {
      await removePhoto(path);
      purPhotoPath = null;
      showAiError("読み取り結果を取得できませんでした");
      return;
    }
    if (data.error) {
      await removePhoto(path);
      purPhotoPath = null;
      showAiError(data.error);
      return;
    }
    // 価格変更のお知らせだった場合は、価格変更フォームへ切り替える
    if (data.doc_type === "price_change") {
      purPhotoPath = null; // closePurchase の写真掃除で消されないよう一時的に外す
      closePurchase();
      openPcForm("価格変更のお知らせとして読み取りました。内容を確認して、違ったら直してから登録してください。");
      purPhotoPath = path;
      const pcPrev = $("pc-photo-preview");
      pcPrev.src = URL.createObjectURL(file);
      pcPrev.style.display = "";
      if (data.supplier) $("pc-supplier").value = data.supplier;
      if (data.notice_date) $("pc-notice-date").value = data.notice_date;
      $("pc-items").innerHTML = "";
      const pcRows = Array.isArray(data.items) ? data.items : [];
      if (pcRows.length) pcRows.forEach((r) => addPcRow(r));
      else addPcRow();
      return;
    }
    $("pur-status").textContent = "読み取りました。内容を確認して、違ったら直してから登録してください。";
    if (data.date) $("pur-date").value = data.date;
    if (data.supplier) $("pur-supplier").value = data.supplier;
    if (data.total_amount !== null && data.total_amount !== undefined) $("pur-total").value = data.total_amount;
    $("pur-items").innerHTML = "";
    const rows = Array.isArray(data.items) ? data.items : [];
    if (rows.length) rows.forEach((r) => addPurRow(r));
    else addPurRow();
  } catch (e) {
    if (purPhotoPath === path) { await removePhoto(path); purPhotoPath = null; }
    showAiError(e && e.message ? e.message : String(e));
  }
}

async function submitPurchase(ev) {
  ev.preventDefault();
  const btn = $("pur-save");
  if (!guardStart("purchase", btn)) return;
  try { await submitPurchaseInner(); } finally { guardEnd("purchase", btn); }
}
async function submitPurchaseInner() {
  const date = $("pur-date").value;
  if (!date) { toastError("日付を入れてください"); return; }
  const supplier = $("pur-supplier").value.trim();
  const totalRaw = $("pur-total").value;
  if (parseSignedNumField(totalRaw) === "invalid") {
    toastError("合計金額は数値で入れてください"); return;
  }
  const lines = [];
  let invalidLine = null;
  document.querySelectorAll("#pur-items .pur-row").forEach((row) => {
    const name = row.querySelector(".pr-name").value.trim();
    if (!name) return;
    const q = parseSignedNumField(row.querySelector(".pr-qty").value);
    const pr = parseSignedNumField(row.querySelector(".pr-price").value);
    const am = parseSignedNumField(row.querySelector(".pr-amount").value);
    if (q === "invalid" || pr === "invalid" || am === "invalid") {
      invalidLine = name;
      return;
    }
    lines.push({
      name,
      qty: q,
      unit_price: pr,
      amount: am,
      item_id: row.dataset.itemId ? Number(row.dataset.itemId) : null,
      applyPrice: row.querySelector(".pr-apply-check").checked,
      addStock: row.querySelector(".pr-stock-check").checked,
      registerItem: row.querySelector(".pr-reg-check").checked,
      newUnit: row.querySelector(".pr-reg-unit").value.trim(),
      newCategory: row.querySelector(".pr-reg-cat").value
    });
  });
  if (invalidLine) {
    toastError(`「${invalidLine}」の数量・単価・金額は数値で入れてください`);
    return;
  }
  const total = totalRaw === ""
    ? lines.reduce((s, l) => s + num(l.amount), 0)
    : num(totalRaw);
  if (purReading) {
    toastError("AIが読み取り中です。終わってから登録してください");
    return;
  }
  // 仕入先・金額・明細が全部空の登録は、読み取り待ちの誤保存の可能性が高い
  if (!supplier && total === 0 && !lines.length) {
    if (!confirm("仕入先も金額も入っていません。このまま登録しますか？\n（写真の読み取りが終わっていない場合は「キャンセル」して少し待ってください）")) return;
  }
  // 未登録品目の自動登録：チェックされた未登録行は品目マスタに新規作成し、
  // その id を明細に紐付ける。同名の品目が既にあれば作らず既存に紐付ける（二重登録防止）。
  // 検索はアーカイブ済みも対象にし、見つかれば active に戻して再利用する。
  for (const l of lines) {
    if (l.item_id || !l.registerItem) continue;
    let found = matchItem(l.name);
    if (!found) {
      const { data, error: fErr } = await sb.from("inventory_items")
        .select("*").eq("name", l.name).limit(1);
      if (fErr) { toastError("品目の検索に失敗しました：" + fErr.message); return; }
      if (data && data.length) found = data[0];
    }
    if (found) {
      if (!found.active) {
        const { error: rErr } = await sb.from("inventory_items")
          .update({ active: true }).eq("id", found.id);
        if (rErr) { toastError("品目の復帰に失敗しました：" + rErr.message); return; }
        found.active = true;
      }
      l.item_id = found.id;
      if (!items.some((it) => it.id === found.id)) items.push(found);
      continue;
    }
    const maxSort = items.reduce((mx, it) => Math.max(mx, it.sort_order || 0), 0);
    const { data: created, error: cErr } = await sb.from("inventory_items").insert({
      name: l.name,
      category: CAT_ORDER.includes(l.newCategory) ? l.newCategory : "その他",
      unit: l.newUnit || "個",
      supplier,
      reorder_point: null,
      unit_price: l.unit_price,
      stock_qty: 0,
      sort_order: maxSort + 1
    }).select().single();
    if (cErr) { toastError(`「${l.name}」の品目登録に失敗しました：` + cErr.message); continue; }
    items.push(created);
    l.item_id = created.id;
  }
  const { data: pur, error } = await sb.from("purchases").insert({
    purchase_date: date,
    supplier,
    total_amount: total,
    note: $("pur-note").value.trim() || null,
    photo_path: purPhotoPath,
    created_by: null
  }).select().single();
  if (error) { toastError("仕入れの登録に失敗しました。" + RETRY_HINT); return; }
  let addedCount = 0;
  if (lines.length) {
    // stock_added はまず false で入れ、実際に加算できた行だけ後から true にする（実績ベース）
    const { data: piRows, error: liErr } = await sb.from("purchase_items").insert(lines.map((l) => ({
      purchase_id: pur.id, name: l.name, qty: l.qty,
      unit_price: l.unit_price, amount: l.amount, item_id: l.item_id,
      stock_added: false
    }))).select();
    if (liErr) {
      // 明細が入らなかったら、ヘッダー（purchases）だけ残さないよう取り消してから戻る
      await sb.from("purchases").delete().eq("id", pur.id);
      toastError("明細の登録に失敗しました：" + liErr.message);
      return;
    }
    if (piRows) lines.forEach((l, i) => { if (piRows[i]) l._piId = piRows[i].id; });
    // 単価の反映（チェックされた行だけ。自動では上書きしない）
    for (const l of lines) {
      if (l.applyPrice && l.item_id && l.unit_price !== null) {
        const { error: pErr } = await sb.from("inventory_items")
          .update({ unit_price: l.unit_price }).eq("id", l.item_id);
        if (pErr) toastError("単価の反映に失敗しました：" + pErr.message);
      }
    }
    // 在庫への自動加算（「在庫に足す」ONで品目に紐づき、数量がある行だけ。
    // マイナス伝票の行は数量がマイナスなので、在庫から引く動きになる）
    const stockNote = supplier ? `仕入れ（${supplier}）` : "仕入れ";
    for (const l of lines) {
      if (!l.addStock || !l.item_id || l.qty === null || l.qty === 0) continue;
      const item = items.find((it) => it.id === l.item_id);
      if (!item) continue;
      const after = await applyStockDelta(item, l.qty > 0 ? "in" : "out", l.qty, stockNote);
      if (after === null) continue;
      addedCount++;
      if (l._piId) {
        const { error: saErr } = await sb.from("purchase_items")
          .update({ stock_added: true }).eq("id", l._piId);
        // 記録できないと、この仕入れを削除しても在庫が差し戻されなくなるため強めに警告する
        // （登録自体は成功扱い）
        if (saErr) toastError(`「${l.name}」を在庫に足しましたが、加算の記録に失敗しました。この仕入れを削除しても在庫は差し戻されません。`);
      }
    }
  }
  // リスト連動：この仕入れで入った品目を、仕入れ日付の発注・買い出しリストで完了にする
  // （失敗しても登録は成功扱い。状態の再取得と再描画は末尾の loadAll に乗る）
  // マイナス伝票の行は「届いていない」行なので、リストの完了には使わない
  const linkedNames = await completeLinkedListItems(date, lines.filter((l) => l.qty === null || l.qty > 0));
  toast(addedCount ? `仕入れを登録しました（${addedCount}件を在庫に加算しました）` : "仕入れを登録しました");
  if (linkedNames.length) {
    const label = linkedNames.length <= 3
      ? linkedNames.map((n) => `「${n}」`).join("、")
      : `「${linkedNames[0]}」など ${linkedNames.length} 件`;
    // 登録トーストが消えた後に続けて出す
    setTimeout(() => toast(`リストの${label}を完了にしました`), 2750);
  }
  purPhotoPath = null; // 登録済みの写真は closePurchase の掃除対象にしない
  closePurchase();
  purMonth = date.slice(0, 7);
  await loadAll();
}

async function deletePurchase(p) {
  // 二重実行ガード（ボタンの連打・再入で差し戻しが二重に走らないように）
  const key = "pur-del-" + p.id;
  if (!guardStart(key)) return;
  try { await deletePurchaseInner(p); } finally { guardEnd(key); }
}
async function deletePurchaseInner(p) {
  if (!confirm(`「${p.supplier || "仕入れ"} ${fmtYen(p.total_amount)}」を削除しますか？\nこの仕入れで加算した在庫も差し戻されます。`)) return;
  // 明細は purchases を消すと cascade で一緒に消えるので、消す前に読んでおく
  let lines = p.purchase_items || [];
  const { data: freshLines, error: liErr } = await sb.from("purchase_items")
    .select("*").eq("purchase_id", p.id);
  if (!liErr && freshLines) lines = freshLines;
  // 先に在庫の差し戻しを全て済ませてから、最後に purchases を消す。
  // 差し戻しが1件でも失敗したら purchases は消さずに中断する（再試行できる）。
  for (const l of lines) {
    if (!l.stock_added || !l.item_id || l.qty === null || l.qty === undefined || num(l.qty) === 0) continue;
    // claim方式：先に stock_added を false へ更新できた行だけを差し戻しの対象にする。
    // 更新が0行なら、他の画面・処理で既に差し戻し済みなので何もしない
    // （二重に在庫を引かないための保護）。
    const { data: claimed, error: clErr } = await sb.from("purchase_items")
      .update({ stock_added: false })
      .eq("id", l.id).eq("stock_added", true)
      .select("id");
    if (clErr) { toastError("差し戻しの準備に失敗したため、削除を中断しました。" + RETRY_HINT); return; }
    if (!claimed || !claimed.length) { l.stock_added = false; continue; }
    // claim 後に失敗したら claim を戻して、次回また差し戻せる状態にしておく
    const releaseClaim = async () => {
      await sb.from("purchase_items")
        .update({ stock_added: true }).eq("id", l.id).eq("stock_added", false);
      l.stock_added = true;
    };
    let item = items.find((it) => it.id === l.item_id);
    if (!item) {
      // 一覧に無い品目（アーカイブ済み等）は DB から取り直す
      const { data: row, error: iErr } = await sb.from("inventory_items")
        .select("*").eq("id", l.item_id).single();
      if (iErr || !row) {
        await releaseClaim();
        toastError("品目が見つからず、差し戻しを中断しました。削除はしていません");
        return;
      }
      item = row;
    }
    if (num(item.stock_qty) > 0 || num(l.qty) < 0) {
      const after = await applyStockDelta(item, num(l.qty) > 0 ? "out" : "in", -num(l.qty), "仕入れ削除");
      if (after === null) {
        await releaseClaim();
        toastError("在庫の差し戻しに失敗したため、削除を中断しました");
        return;
      }
    }
    l.stock_added = false;
  }
  const { error } = await sb.from("purchases").delete().eq("id", p.id);
  if (error) { toastError("削除に失敗しました：" + error.message + "。" + RETRY_HINT); return; }
  // 写真も消す（失敗しても本体の削除は完了として扱い、警告だけ出す）
  let photoFailed = false;
  if (p.photo_path) photoFailed = !(await removePhoto(p.photo_path));
  toastError(photoFailed ? "削除しました（写真の削除には失敗しました）" : "削除しました");
  await loadAll();
}

// ---------- 価格変更 ----------
async function loadPriceChanges() {
  const { data, error } = await sb.from("price_changes")
    .select("*")
    .order("effective_date", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) {
    // 空表示でごまかさず、失敗として再試行ボタンを出す
    console.error("価格変更の読み込みに失敗:", error);
    loadErrors.priceChanges = true;
    priceChanges = [];
    return;
  }
  loadErrors.priceChanges = false;
  priceChanges = data || [];
}

// 適用日までの日数（負＝過ぎている）
const daysUntil = (dateStr) => {
  const a = new Date(todayStr() + "T00:00:00");
  const b = new Date(dateStr + "T00:00:00");
  return Math.round((b - a) / 86400000);
};
const fmtDateJP = (dateStr) => {
  if (!dateStr) return "—";
  const [y, m, d] = dateStr.split("-").map(Number);
  return `${y}年${m}月${d}日`;
};

// 同じ品目に「適用日がより新しい適用済みの価格変更」があるか。
// ある場合に古い行を後から反映すると、単価が古い価格へ巻き戻ってしまうため、
// その行は自動・手動のどちらでも反映しない。
function isSupersededPriceChange(pc) {
  if (!pc.item_id) return false;
  const myDate = pc.effective_date || "";
  return priceChanges.some((o) =>
    o.id !== pc.id && o.item_id === pc.item_id && o.applied &&
    (o.effective_date || "") > myDate);
}

// 価格変更を品目の単価へ反映する。在庫数は変えない。
// 先に price_changes を applied=true へ条件付き更新して「適用権」を確保し（二重適用の防止）、
// 単価更新に失敗したら applied を false に戻す。
// 単価の変更は stock_events に type=adjust・delta=0・note「価格変更」で残す（RPC は使わない）。
async function applyPriceChange(pc) {
  if (pc.applied) return true;
  if (isSupersededPriceChange(pc)) return false; // 巻き戻し防止：より新しい適用済みがある
  if (!pc.item_id) { toastError(`「${pc.item_name}」は品目と一致していないので反映できません`); return false; }
  // 現在の単価・在庫数（旧単価が未登録なら現在単価で代用する）
  let cur = items.find((it) => it.id === pc.item_id);
  let curPrice = cur ? cur.unit_price : null;
  let curQty = cur ? num(cur.stock_qty) : 0;
  if (!cur) {
    const { data } = await sb.from("inventory_items")
      .select("unit_price, stock_qty").eq("id", pc.item_id).single();
    if (!data) { toastError(`「${pc.item_name}」の品目が見つかりません`); return false; }
    curPrice = data.unit_price;
    curQty = num(data.stock_qty);
  }
  const oldPrice = (pc.old_unit_price !== null && pc.old_unit_price !== undefined)
    ? num(pc.old_unit_price) : curPrice;
  const newPrice = num(pc.new_unit_price);
  // 適用権の確保：applied=false の行だけを更新し、戻り件数を確認する
  const { data: claimed, error: cErr } = await sb.from("price_changes")
    .update({
      applied: true,
      applied_at: new Date().toISOString(),
      old_unit_price: oldPrice
    })
    .eq("id", pc.id).eq("applied", false)
    .select("id");
  if (cErr) { toastError("価格変更の記録に失敗しました：" + cErr.message); return false; }
  if (!claimed || !claimed.length) {
    // 他の画面・処理で既に適用済み。何もしない。
    pc.applied = true;
    return false;
  }
  const { error: uErr } = await sb.from("inventory_items")
    .update({ unit_price: newPrice }).eq("id", pc.item_id);
  if (uErr) {
    // 補償処理：単価を変えられなかったので、適用済みを取り消して次回また試せるようにする
    const { error: compErr } = await sb.from("price_changes")
      .update({ applied: false, applied_at: null }).eq("id", pc.id);
    if (compErr) {
      // 補償まで失敗すると「適用済みなのに単価は古いまま」になるため、強めに知らせる
      console.error("価格変更の補償処理に失敗:", compErr);
      toastError(`「${pc.item_name}」の単価反映に失敗し、状態の復旧もできませんでした。管理者に連絡してください`);
    } else {
      pc.applied = false;
      pc.applied_at = null;
      toastError("単価の反映に失敗しました。" + RETRY_HINT);
    }
    return false;
  }
  // 履歴に残す（在庫数は変えないので delta=0、before/after は現在の在庫数）。
  // 単価が既に新単価と同じ場合は、変わっていないので記録しない。
  if (curPrice === null || curPrice === undefined || num(curPrice) !== newPrice) {
    const { error: eErr } = await sb.from("stock_events").insert({
      item_id: pc.item_id, type: "adjust", delta: 0,
      before_qty: curQty, after_qty: curQty,
      note: `価格変更：単価 ${oldPrice === null || oldPrice === undefined ? "未設定" : fmtYen(oldPrice)} → ${fmtYen(newPrice)}（${pc.effective_date ? `適用日 ${pc.effective_date}` : "適用日未定・手動反映"}）`,
      created_by: null
    });
    if (eErr) toastError("履歴への記録に失敗しました：" + eErr.message);
  }
  if (cur) cur.unit_price = newPrice;
  pc.applied = true;
  pc.applied_at = new Date().toISOString();
  pc.old_unit_price = oldPrice;
  return true;
}

// 適用日が来ている未適用分をまとめて反映。反映できた件数を返す。
// 適用日未定（effective_date が null）の行は対象外（日付が入ってから反映する）。
async function applyDuePriceChanges() {
  const today = todayStr();
  let count = 0;
  for (const pc of priceChanges) {
    if (!pc.applied && pc.item_id && pc.effective_date && pc.effective_date <= today) {
      if (await applyPriceChange(pc)) count++;
    }
  }
  return count;
}

function renderPriceChanges() {
  const el = $("price-change-list");
  if (!el) return;
  if (loadErrors.priceChanges) {
    el.innerHTML = loadErrorHtml("retry-pricechanges");
    return;
  }
  if (!priceChanges.length) {
    el.innerHTML = '<div class="empty">価格変更の登録はまだありません</div>';
    return;
  }
  const pending = priceChanges.filter((p) => !p.applied);
  const done = priceChanges.filter((p) => p.applied)
    .sort((a, b) => String(b.applied_at || "").localeCompare(String(a.applied_at || "")));
  const rowHtml = (pc) => {
    const unit = pc.item_id
      ? ((items.find((it) => it.id === pc.item_id) || {}).unit || "")
      : "";
    const priceLine = `${pc.old_unit_price !== null && pc.old_unit_price !== undefined ? fmtYen(pc.old_unit_price) + " → " : ""}<span class="pc-new-price">${fmtYen(pc.new_unit_price)}</span>${unit ? ` / ${esc(unit)}` : ""}`;
    let status;
    if (pc.applied) {
      const ad = pc.applied_at ? new Date(pc.applied_at) : null;
      status = `<span class="pc-chip applied">適用済み${ad ? `（${ad.getMonth() + 1}/${ad.getDate()}）` : ""}</span>`;
    } else if (!pc.effective_date) {
      status = `<span class="pc-chip warn">適用日未定</span>`;
    } else if (!pc.item_id) {
      status = `<span class="pc-chip warn">品目と一致しません</span>`;
    } else {
      const d = daysUntil(pc.effective_date);
      const when = d > 0 ? `あと ${d} 日` : d === 0 ? "今日から" : `${-d} 日経過`;
      status = `<span class="pc-chip pending">${when}</span>`;
    }
    return `<div class="card">
      <div class="card-top">
        <div>
          <div class="item-name">${esc(pc.item_name)}</div>
          <div class="item-meta">${pc.supplier ? "仕入先: " + esc(pc.supplier) + " ・ " : ""}適用開始： ${pc.effective_date ? fmtDateJP(pc.effective_date) : "未定"}</div>
        </div>
        <div class="qty-box"><div class="pc-price">${priceLine}</div>${status}</div>
      </div>
      ${!pc.applied && !pc.item_id ? `<div class="pc-link-row">
        <select id="pc-link-sel-${pc.id}">
          <option value="">品目を選ぶ</option>
          ${sortedItems().map((it) => `<option value="${it.id}"${it.name === pc.item_name ? " selected" : ""}>${esc(it.name)}</option>`).join("")}
        </select>
        <button class="btn-small" data-act="pc-link" data-id="${pc.id}" type="button">紐づける</button>
      </div>` : ""}
      ${!pc.applied ? `<div class="pc-date-edit">
        <label>適用開始日</label>
        <input type="date" id="pc-date-${pc.id}" value="${esc(pc.effective_date || "")}">
        <button class="btn-small" data-act="pc-date" data-id="${pc.id}" type="button">日付を保存</button>
      </div>` : ""}
      <div class="pur-card-foot">
        ${!pc.applied && pc.item_id ? `<button class="btn-small" data-act="pc-apply" data-id="${pc.id}" type="button">今すぐ反映</button>` : ""}
        <button class="btn-danger-inline" data-act="pc-del" data-id="${pc.id}" type="button">削除</button>
      </div>
    </div>`;
  };
  let html = "";
  if (pending.length) html += `<div class="pc-head">適用予定（${pending.length}件）</div>` + pending.map(rowHtml).join("");
  if (done.length) html += `<div class="pc-head">適用済み</div>` + done.map(rowHtml).join("");
  el.innerHTML = html;
}

async function deletePriceChange(pc) {
  const dateText = pc.effective_date ? `${fmtDateJP(pc.effective_date)}から` : "適用日未定";
  if (!confirm(`価格変更「${pc.item_name}（${dateText} ${fmtYen(pc.new_unit_price)}）」を削除しますか？`)) return;
  const { error } = await sb.from("price_changes").delete().eq("id", pc.id);
  if (error) { toastError("削除に失敗しました：" + error.message); return; }
  if (pc.photo_path) await removePhoto(pc.photo_path);
  toast("削除しました");
  await loadPriceChanges();
  renderPriceChanges();
}

// 価格変更行の適用開始日を、一覧から後入力・変更する。
// 日付が入って適用日が来ていれば、その場で単価へ反映する。
async function savePriceChangeDate(pc) {
  const input = $("pc-date-" + pc.id);
  const value = input ? input.value : "";
  if (!value) { toastError("適用開始日を入れてください"); return; }
  const { error } = await sb.from("price_changes")
    .update({ effective_date: value }).eq("id", pc.id);
  if (error) { toastError("適用日の保存に失敗しました：" + error.message); return; }
  pc.effective_date = value;
  toast(`「${pc.item_name}」の適用開始日を ${fmtDateJP(value)} にしました`);
  const appliedCount = await applyDuePriceChanges();
  if (appliedCount > 0) {
    toast(`適用日が来ている ${appliedCount} 件を単価に反映しました`);
    await loadAll();
  } else {
    renderPriceChanges();
  }
}

// 未一致の価格変更行を、選んだ品目に紐づける。紐づけ後は通常の適用フローが効く。
async function linkPriceChangeItem(pc) {
  const sel = $("pc-link-sel-" + pc.id);
  const itemId = sel ? Number(sel.value) : 0;
  if (!itemId) { toastError("品目を選んでください"); return; }
  const { error } = await sb.from("price_changes")
    .update({ item_id: itemId }).eq("id", pc.id);
  if (error) { toastError("紐づけに失敗しました：" + error.message); return; }
  pc.item_id = itemId;
  toast(`「${pc.item_name}」を品目に紐づけました`);
  const appliedCount = await applyDuePriceChanges();
  if (appliedCount > 0) {
    toast(`適用日が来ている ${appliedCount} 件を単価に反映しました`);
    await loadAll();
  } else {
    renderPriceChanges();
  }
}

// ----- 価格変更登録フォーム -----
function addPcRow(data) {
  const d = data || {};
  const row = document.createElement("div");
  row.className = "pur-row";
  const matched = matchItem(d.name);
  row.innerHTML = `
    <input class="pc-name" type="text" placeholder="品名" value="${esc(d.name ?? "")}">
    <div class="pur-row-nums">
      <input class="pc-old" type="number" inputmode="decimal" step="any" min="0" placeholder="旧単価" value="${d.old_unit_price ?? ""}">
      <input class="pc-new" type="number" inputmode="decimal" step="any" min="0" placeholder="新単価" value="${d.new_unit_price ?? ""}">
      <button class="pr-del" type="button" title="この行を消す">×</button>
    </div>
    <div class="pc-date-row">
      <label>適用開始日（未定なら空欄）</label>
      <input class="pc-date" type="date" value="${esc(d.effective_date ?? "")}">
    </div>
    <div class="pr-match">${matched ? `既存の品目「${esc(matched.name)}」と一致しています` : ""}</div>`;
  row.querySelector(".pr-del").addEventListener("click", () => row.remove());
  const refresh = () => {
    const m = matchItem(row.querySelector(".pc-name").value);
    row.querySelector(".pr-match").textContent =
      m ? `既存の品目「${m.name}」と一致しています` : "";
    row.dataset.itemId = m ? String(m.id) : "";
  };
  row.querySelector(".pc-name").addEventListener("input", refresh);
  refresh();
  $("pc-items").appendChild(row);
}
function openPcForm(statusText) {
  $("pc-photo-preview").style.display = "none";
  $("pc-status").textContent = statusText || "";
  $("pc-supplier").value = "";
  $("pc-notice-date").value = todayStr();
  $("pc-items").innerHTML = "";
  addPcRow();
  $("pc-modal").style.display = "";
}
function closePc() {
  $("pc-modal").style.display = "none";
  // 「やめる」で閉じた場合は、アップロード済みの写真を Storage に残さない
  if (purPhotoPath) { const p = purPhotoPath; purPhotoPath = null; removePhoto(p); }
}

async function submitPc(ev) {
  ev.preventDefault();
  const btn = $("pc-save");
  if (!guardStart("pc", btn)) return;
  try { await submitPcInner(); } finally { guardEnd("pc", btn); }
}
async function submitPcInner() {
  const supplier = $("pc-supplier").value.trim() || null;
  const rows = [];
  let invalid = false;
  let badNumName = null;
  document.querySelectorAll("#pc-items .pur-row").forEach((row) => {
    const name = row.querySelector(".pc-name").value.trim();
    if (!name) return;
    const oldP = parseNumField(row.querySelector(".pc-old").value);
    const newP = parseNumField(row.querySelector(".pc-new").value);
    const eff = row.querySelector(".pc-date").value;
    // 新単価だけ必須。適用開始日は空欄（未定）でも登録でき、一覧から後で入れる。
    // 1行の日付が読めなかったために通知全体が登録できない、という状態にしない。
    if (newP === null) { invalid = true; return; }
    if (oldP === "invalid" || newP === "invalid") { badNumName = name; return; }
    rows.push({
      item_id: row.dataset.itemId ? Number(row.dataset.itemId) : null,
      item_name: name,
      supplier,
      old_unit_price: oldP,
      new_unit_price: newP,
      effective_date: eff || null,
      photo_path: purPhotoPath,
      created_by: null
    });
  });
  if (invalid) { toastError("新単価は必ず入れてください（適用開始日は空欄でも登録できます）"); return; }
  if (badNumName) { toastError(`「${badNumName}」の単価は0以上の数値で入れてください`); return; }
  if (!rows.length) { toastError("品目を入れてください"); return; }
  const { error } = await sb.from("price_changes").insert(rows);
  if (error) { toastError("価格変更の登録に失敗しました：" + error.message); return; }
  toast("価格変更を登録しました");
  purPhotoPath = null; // 登録済みの写真は closePc の掃除対象にしない
  closePc();
  await loadPriceChanges();
  const appliedCount = await applyDuePriceChanges();
  if (appliedCount > 0) toast(`適用日が来ている ${appliedCount} 件を単価に反映しました`);
  await loadAll();
}

// ---------- イベント ----------
document.querySelectorAll(".tabbtn").forEach((b) => {
  b.addEventListener("click", () => {
    document.querySelectorAll(".tabbtn").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    $("tab-" + b.dataset.tab).classList.add("active");
  });
});
$("search").addEventListener("input", renderStock);
$("btn-add").addEventListener("click", () => openEdit(null));
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  if (btn.dataset.act === "pur-del") {
    const p = purchases.find((x) => x.id === Number(btn.dataset.id));
    if (p) deletePurchase(p);
    return;
  }
  if (btn.dataset.act === "pc-del") {
    const pc = priceChanges.find((x) => x.id === Number(btn.dataset.id));
    if (pc) deletePriceChange(pc);
    return;
  }
  if (btn.dataset.act === "pc-link") {
    const pc = priceChanges.find((x) => x.id === Number(btn.dataset.id));
    if (pc) linkPriceChangeItem(pc);
    return;
  }
  if (btn.dataset.act === "pc-date") {
    const pc = priceChanges.find((x) => x.id === Number(btn.dataset.id));
    if (pc) savePriceChangeDate(pc);
    return;
  }
  if (btn.dataset.act === "pc-apply") {
    const pc = priceChanges.find((x) => x.id === Number(btn.dataset.id));
    if (pc) {
      if (isSupersededPriceChange(pc)) {
        toastError(`「${pc.item_name}」には、適用日がより新しい価格変更が既に適用されています。古い価格には戻しません`);
        return;
      }
      applyPriceChange(pc).then(async (ok) => {
        if (ok) {
          toast(`「${pc.item_name}」の単価を ${fmtYen(pc.new_unit_price)} に反映しました`);
          await loadAll();
        }
      });
    }
    return;
  }
  if (btn.dataset.act === "list-toggle") {
    const row = orderList.find((x) => x.id === Number(btn.dataset.id));
    if (row) toggleListDone(row, btn.checked);
    return;
  }
  if (btn.dataset.act === "list-toggle-row") {
    // 行の主要部分タップでも完了/未完了を切り替える（チェックボックスと同じ動作）
    const row = orderList.find((x) => x.id === Number(btn.dataset.id));
    if (row) toggleListDone(row, !row.done);
    return;
  }
  if (btn.dataset.act === "retry-list") {
    loadList().then(renderList);
    return;
  }
  if (btn.dataset.act === "retry-purchases") {
    loadPurchases().then(renderPurchases);
    return;
  }
  if (btn.dataset.act === "retry-pricechanges") {
    loadPriceChanges().then(renderPriceChanges);
    return;
  }
  if (btn.dataset.act === "list-del") {
    const row = orderList.find((x) => x.id === Number(btn.dataset.id));
    if (row) deleteListRow(row);
    return;
  }
  const item = items.find((it) => it.id === Number(btn.dataset.id));
  if (!item) return;
  if (btn.dataset.act === "in") openQty(item, "in");
  else if (btn.dataset.act === "out") openQty(item, "out");
  else if (btn.dataset.act === "edit") openEdit(item);
  else if (btn.dataset.act === "count") submitCount(item, $("count-" + item.id), btn);
  else if (btn.dataset.act === "list-add-order") addToListFromOrder(item, btn);
});
$("pur-prev").addEventListener("click", () => shiftPurMonth(-1));
$("pur-next").addEventListener("click", () => shiftPurMonth(1));
$("btn-photo").addEventListener("click", () => { $("photo-input").value = ""; $("photo-input").click(); });
$("photo-input").addEventListener("change", (e) => handlePhotoFile(e.target.files[0]));
$("btn-manual").addEventListener("click", () => openPurchaseForm("手入力で登録します。"));
$("purchase-form").addEventListener("submit", submitPurchase);
$("pur-cancel").addEventListener("click", closePurchase);
$("pur-add-row").addEventListener("click", () => addPurRow());
$("purchase-modal").addEventListener("click", (e) => { if (e.target === $("purchase-modal")) closePurchase(); });
$("btn-pc-manual").addEventListener("click", () => { purPhotoPath = null; openPcForm("手入力で登録します。"); });
$("pc-form").addEventListener("submit", submitPc);
$("pc-cancel").addEventListener("click", closePc);
$("pc-add-row").addEventListener("click", () => addPcRow());
$("pc-modal").addEventListener("click", (e) => { if (e.target === $("pc-modal")) closePc(); });
$("qty-minus").addEventListener("click", () => { $("qty-input").value = Math.max(0, num($("qty-input").value) - 1); });
$("qty-plus").addEventListener("click", () => { $("qty-input").value = num($("qty-input").value) + 1; });
document.querySelectorAll(".quick-btn").forEach((b) =>
  b.addEventListener("click", () => { $("qty-input").value = b.dataset.q; }));
$("qty-cancel").addEventListener("click", closeQty);
$("qty-ok").addEventListener("click", submitQty);
$("edit-form").addEventListener("submit", submitEdit);
$("edit-cancel").addEventListener("click", closeEdit);
$("edit-archive").addEventListener("click", archiveItem);
$("qty-modal").addEventListener("click", (e) => { if (e.target === $("qty-modal")) closeQty(); });
$("edit-modal").addEventListener("click", (e) => { if (e.target === $("edit-modal")) closeEdit(); });

$("btn-history-more").addEventListener("click", (e) => loadMoreHistory(e.currentTarget));

// ---------- リストタブの操作 ----------
$("list-prev").addEventListener("click", () => shiftListDate(-1));
$("list-next").addEventListener("click", () => shiftListDate(1));
$("list-today").addEventListener("click", gotoListToday);
$("list-copy").addEventListener("click", (e) => copyListText(e.currentTarget));
$("list-clear-done").addEventListener("click", (e) => clearDoneList(e.currentTarget));
$("list-add").addEventListener("click", (e) => submitListAdd(e.currentTarget));
$("list-kind-order").addEventListener("click", () => setListKind("order"));
$("list-kind-shopping").addEventListener("click", () => setListKind("shopping"));
// 品名が既存の品目と完全一致したら、単位・仕入先を自動で入れる
// （自動で入れた値をスタッフが手で直した場合は、その入力を上書きしない）
let listAutoUnit = "", listAutoSupplier = "";
$("list-name").addEventListener("input", () => {
  const m = matchItem($("list-name").value);
  const unitEl = $("list-unit"), supEl = $("list-supplier");
  if (m) {
    if (!unitEl.value || unitEl.value === listAutoUnit) {
      unitEl.value = m.unit || "";
      listAutoUnit = m.unit || "";
    }
    if (!supEl.value || supEl.value === listAutoSupplier) {
      supEl.value = m.supplier || "";
      listAutoSupplier = m.supplier || "";
    }
    $("list-match").textContent = `既存の品目「${m.name}」と一致しています`;
  } else {
    $("list-match").textContent = "";
  }
});

// ---------- 起動（ログインなしで即表示） ----------
// 読み込みに失敗したら、画面に失敗表示と「再読み込み」ボタンを出す。
async function boot() {
  const errBox = $("load-error");
  try {
    await loadAll();
    if (errBox) errBox.style.display = "none";
  } catch (e) {
    console.error(e);
    if (errBox) errBox.style.display = "";
  }
}
$("load-retry").addEventListener("click", boot);
boot();
})();
