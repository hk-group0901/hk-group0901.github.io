/* ============================================================
辛麺屋 物語 在庫管理アプリ
- ログインなしで即起動（通信は Supabase の anon キーで行う）
- 在庫 / 発注 / 棚卸し / 履歴 / 仕入れ の5タブ
- 仕入れは写真（納品書・領収書）を Edge Function 経由で AI 読み取りして登録
- 仕入れ登録時、品目に紐づいた明細行は在庫へ自動加算（行ごとに「在庫に足す」ON/OFF 可）
  仕入れを削除すると、加算した分は在庫から差し戻される（0未満にはならない）
- 品目マスタに無い明細行は「品目として登録する」（デフォルトON）で品目を自動作成して紐付け、
  そのまま納品数量が初期在庫として加算される。同名の品目があれば作らず既存に紐付ける
- 価格変更のお知らせの写真も同じ入口で読み取り、適用開始日に単価へ自動反映
- 在庫数の変更は必ず stock_events への記録とセットで行う
  （in=入庫 / out=使用 / stocktake=棚卸し / adjust=直接設定）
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
let qtyTarget = null; // 数量モーダルの対象 {item, type}
let editTarget = null; // 編集モーダルの対象（null=新規）
let purchases = [];   // purchases（表示中の月）+ items をぶら下げた形
let purMonth = null;  // 仕入れタブの表示月 'YYYY-MM'
let purPhotoPath = null; // 登録フォームに添付中の写真（Storage パス）
let priceChanges = []; // price_changes（全件。適用待ち・適用済み）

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
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2600);
}
const isLow = (it) => it.reorder_point !== null && it.reorder_point !== undefined && num(it.stock_qty) <= num(it.reorder_point);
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
    sb.from("stock_events").select("*, inventory_items(name, unit)").order("created_at", { ascending: false }).limit(200)
  ]);
  if (ri.error) { toast("品目の読み込みに失敗しました：" + ri.error.message); throw ri.error; }
  if (re.error) { toast("履歴の読み込みに失敗しました：" + re.error.message); throw re.error; }
  items = ri.data || [];
  events = re.data || [];
  if (!purMonth) purMonth = monthOf(new Date());
  // 価格変更：読み込んで、適用日が来ているものを単価へ自動反映する
  await loadPriceChanges();
  const appliedCount = await applyDuePriceChanges();
  if (appliedCount > 0) {
    const { data } = await sb.from("inventory_items").select("*").eq("active", true).order("sort_order", { ascending: true });
    if (data) items = data;
    const { data: ev } = await sb.from("stock_events").select("*, inventory_items(name, unit)").order("created_at", { ascending: false }).limit(200);
    if (ev) events = ev;
    toast(`価格変更を ${appliedCount} 件、単価に反映しました`);
  }
  await loadPurchases();
  renderAll();
}

// 在庫数の変更＋イベント記録（必ずセット。片方でも失敗したらエラー表示）
async function applyStockChange(item, type, afterQty, note) {
  const before = num(item.stock_qty);
  const after = num(afterQty);
  const { error: eErr } = await sb.from("stock_events").insert({
    item_id: item.id, type, delta: after - before,
    before_qty: before, after_qty: after,
    note: note || null, created_by: null
  });
  if (eErr) { toast("記録に失敗しました：" + eErr.message); return false; }
  const { error: uErr } = await sb.from("inventory_items")
    .update({ stock_qty: after }).eq("id", item.id);
  if (uErr) { toast("在庫数の更新に失敗しました：" + uErr.message); return false; }
  item.stock_qty = after;
  return true;
}

// ---------- 描画：在庫 ----------
function itemCard(it) {
  const low = isLow(it);
  const meta = [];
  if (it.supplier) meta.push("仕入先: " + esc(it.supplier));
  if (it.reorder_point !== null && it.reorder_point !== undefined) meta.push(`発注点 ${fmtQty(it.reorder_point)}${esc(it.unit || "")}`);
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
  const q = $("search").value.trim();
  let list = sortedItems();
  if (q) list = list.filter((it) => it.name.includes(q) || (it.supplier || "").includes(q));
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
  const lows = sortedItems().filter(isLow);
  const badge = $("order-badge");
  badge.style.display = lows.length ? "" : "none";
  badge.textContent = lows.length;
  if (!lows.length) { $("order-list").innerHTML = '<div class="empty">発注が必要な品目はありません</div>'; return; }
  $("order-list").innerHTML = lows.map((it) => {
    const short = num(it.reorder_point) - num(it.stock_qty);
    const shortText = short > 0 ? `あと ${fmtQty(short)}${esc(it.unit || "")} 不足` : "在庫が発注点以下です";
    return `<div class="card">
      <div class="card-top">
        <div>
          <div class="item-name">${esc(it.name)}</div>
          <div class="item-meta">仕入先: ${esc(it.supplier || "—")} ・ 発注点 ${fmtQty(it.reorder_point)}${esc(it.unit || "")}</div>
        </div>
        <div class="qty-box"><span class="qty-num low">${fmtQty(it.stock_qty)}</span><span class="qty-unit">${esc(it.unit || "")}</span></div>
      </div>
      <div class="order-short">${shortText}</div>
      <div class="card-actions">
        <button class="btn-in" data-act="in" data-id="${it.id}" type="button">入庫 ＋</button>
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

function renderAll() { renderStock(); renderOrder(); renderCount(); renderHistory(); renderPurchases(); renderPriceChanges(); }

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
  if (!qtyTarget) return;
  const q = num($("qty-input").value);
  if (!(q > 0)) { toast("数量を入れてください"); return; }
  const { item, type } = qtyTarget;
  const after = type === "in" ? num(item.stock_qty) + q : num(item.stock_qty) - q;
  const ok = await applyStockChange(item, type, after, null);
  if (ok) {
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
  const name = $("edit-name").value.trim();
  if (!name) { toast("品目名を入れてください"); return; }
  const rpRaw = $("edit-rp").value;
  const priceRaw = $("edit-price").value;
  const fields = {
    name,
    category: $("edit-category").value,
    unit: $("edit-unit").value.trim(),
    supplier: $("edit-supplier").value.trim(),
    reorder_point: rpRaw === "" ? null : num(rpRaw),
    unit_price: priceRaw === "" ? null : num(priceRaw)
  };
  const newStock = num($("edit-stock").value);
  if (editTarget) {
    const { error } = await sb.from("inventory_items").update(fields).eq("id", editTarget.id);
    if (error) { toast("保存に失敗しました：" + error.message); return; }
    Object.assign(editTarget, fields);
    if (newStock !== num(editTarget.stock_qty)) {
      const ok = await applyStockChange(editTarget, "adjust", newStock, "在庫数を直接設定");
      if (!ok) return;
    }
    toast("保存しました");
  } else {
    const maxSort = items.reduce((m, it) => Math.max(m, it.sort_order || 0), 0);
    const { data, error } = await sb.from("inventory_items")
      .insert({ ...fields, stock_qty: 0, sort_order: maxSort + 1 })
      .select().single();
    if (error) { toast("追加に失敗しました：" + error.message); return; }
    if (newStock !== 0) {
      const ok = await applyStockChange(data, "adjust", newStock, "初期在庫");
      if (!ok) return;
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
  if (error) { toast("アーカイブに失敗しました：" + error.message); return; }
  toast("アーカイブしました");
  closeEdit();
  await loadAll();
}

// ---------- 棚卸し保存 ----------
async function submitCount(item, inputEl) {
  const raw = inputEl.value;
  if (raw === "") { toast("実数を入れてください"); return; }
  const counted = num(raw);
  const before = num(item.stock_qty);
  const ok = await applyStockChange(item, "stocktake", counted, "棚卸し");
  if (!ok) return;
  const diff = counted - before;
  await loadAll();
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
  if (error) { toast("仕入れの読み込みに失敗しました：" + error.message); purchases = []; return; }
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
function matchItem(name) {
  const n = (name || "").trim();
  if (!n) return null;
  return items.find((it) => it.name === n) || null;
}
function addPurRow(data) {
  const d = data || {};
  const row = document.createElement("div");
  row.className = "pur-row";
  const matched = matchItem(d.name);
  row.innerHTML = `
    <input class="pr-name" type="text" placeholder="品名" value="${esc(d.name ?? "")}">
    <div class="pur-row-nums">
      <input class="pr-qty" type="number" inputmode="decimal" step="any" min="0" placeholder="数量" value="${d.qty ?? ""}">
      <input class="pr-price" type="number" inputmode="decimal" step="any" min="0" placeholder="単価" value="${d.unit_price ?? ""}">
      <input class="pr-amount" type="number" inputmode="numeric" step="1" min="0" placeholder="金額" value="${d.amount ?? ""}">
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
        <input class="pr-reg-unit" type="text" placeholder="単位" value="個">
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
function closePurchase() { $("purchase-modal").style.display = "none"; purPhotoPath = null; }

// 読み取り失敗時の表示。AIキー未設定なら管理者への連絡を案内する。
function showAiError(rawMsg) {
  const msg = String(rawMsg || "");
  if (msg.includes("AIキーが未設定")) {
    $("pur-status").textContent =
      "AIキーが未設定です。管理者に連絡してください（手入力での登録もできます）。";
    toast("AIキーが未設定です。管理者に連絡してください");
  } else {
    $("pur-status").textContent = "読み取りに失敗しました：" + msg + "　手入力で登録できます。";
  }
}

// 写真 → Storage アップロード → Edge Function で読み取り
async function handlePhotoFile(file) {
  if (!file) return;
  openPurchaseForm("写真をアップロードしています…");
  const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
  const path = `app/${Date.now()}.${ext}`;
  const { error: upErr } = await sb.storage.from("purchase-photos")
    .upload(path, file, { contentType: file.type || "image/jpeg" });
  if (upErr) {
    $("pur-status").textContent = "アップロードに失敗しました：" + upErr.message;
    toast("写真のアップロードに失敗しました");
    return;
  }
  purPhotoPath = path;
  const prev = $("pur-photo-preview");
  prev.src = URL.createObjectURL(file);
  prev.style.display = "";
  $("pur-status").textContent = "AIが読み取っています…（少し待ちます）";
  const { data, error } = await sb.functions.invoke("read-purchase-photo", {
    body: { photo_path: path },
  });
  if (error) {
    // 関数の応答ボディ（{ error: ... }）が取れればそちらを優先する
    let msg = error.message || String(error);
    try {
      const j = await error.context.json();
      if (j && j.error) msg = j.error;
    } catch (_) { /* 取れなければ error.message のまま */ }
    showAiError(msg);
    return;
  }
  if (data && data.error) {
    showAiError(data.error);
    return;
  }
  // 価格変更のお知らせだった場合は、価格変更フォームへ切り替える
  if (data.doc_type === "price_change") {
    const path = purPhotoPath;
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
}

async function submitPurchase(ev) {
  ev.preventDefault();
  const date = $("pur-date").value;
  if (!date) { toast("日付を入れてください"); return; }
  const supplier = $("pur-supplier").value.trim();
  const totalRaw = $("pur-total").value;
  const lines = [];
  document.querySelectorAll("#pur-items .pur-row").forEach((row) => {
    const name = row.querySelector(".pr-name").value.trim();
    if (!name) return;
    const q = row.querySelector(".pr-qty").value;
    const pr = row.querySelector(".pr-price").value;
    const am = row.querySelector(".pr-amount").value;
    lines.push({
      name,
      qty: q === "" ? null : num(q),
      unit_price: pr === "" ? null : num(pr),
      amount: am === "" ? null : num(am),
      item_id: row.dataset.itemId ? Number(row.dataset.itemId) : null,
      applyPrice: row.querySelector(".pr-apply-check").checked,
      addStock: row.querySelector(".pr-stock-check").checked,
      registerItem: row.querySelector(".pr-reg-check").checked,
      newUnit: row.querySelector(".pr-reg-unit").value.trim(),
      newCategory: row.querySelector(".pr-reg-cat").value
    });
  });
  const total = totalRaw === ""
    ? lines.reduce((s, l) => s + num(l.amount), 0)
    : num(totalRaw);
  // 未登録品目の自動登録：チェックされた未登録行は品目マスタに新規作成し、
  // その id を明細に紐付ける。同名の品目が既にあれば作らず既存に紐付ける（二重登録防止）。
  for (const l of lines) {
    if (l.item_id || !l.registerItem) continue;
    let found = items.find((it) => it.name === l.name) || null;
    if (!found) {
      const { data } = await sb.from("inventory_items")
        .select("*").eq("active", true).eq("name", l.name).limit(1);
      if (data && data.length) found = data[0];
    }
    if (found) {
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
      unit_price: null,
      stock_qty: 0,
      sort_order: maxSort + 1
    }).select().single();
    if (cErr) { toast(`「${l.name}」の品目登録に失敗しました：` + cErr.message); continue; }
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
  if (error) { toast("仕入れの登録に失敗しました：" + error.message); return; }
  let addedCount = 0;
  if (lines.length) {
    const { error: liErr } = await sb.from("purchase_items").insert(lines.map((l) => ({
      purchase_id: pur.id, name: l.name, qty: l.qty,
      unit_price: l.unit_price, amount: l.amount, item_id: l.item_id,
      stock_added: !!(l.addStock && l.item_id && l.qty !== null && l.qty > 0)
    })));
    if (liErr) { toast("明細の登録に失敗しました：" + liErr.message); return; }
    // 単価の反映（チェックされた行だけ。自動では上書きしない）
    for (const l of lines) {
      if (l.applyPrice && l.item_id && l.unit_price !== null) {
        const { error: pErr } = await sb.from("inventory_items")
          .update({ unit_price: l.unit_price }).eq("id", l.item_id);
        if (pErr) toast("単価の反映に失敗しました：" + pErr.message);
      }
    }
    // 在庫への自動加算（「在庫に足す」ONで品目に紐づき、数量がある行だけ）
    const stockNote = supplier ? `仕入れ（${supplier}）` : "仕入れ";
    for (const l of lines) {
      if (!l.addStock || !l.item_id || l.qty === null || !(l.qty > 0)) continue;
      const item = items.find((it) => it.id === l.item_id);
      if (!item) continue;
      const ok = await applyStockChange(item, "in", num(item.stock_qty) + l.qty, stockNote);
      if (ok) addedCount++;
    }
  }
  toast(addedCount ? `仕入れを登録しました（${addedCount}件を在庫に加算しました）` : "仕入れを登録しました");
  closePurchase();
  purMonth = date.slice(0, 7);
  await loadAll();
}

async function deletePurchase(p) {
  if (!confirm(`「${p.supplier || "仕入れ"} ${fmtYen(p.total_amount)}」を削除しますか？\nこの仕入れで加算した在庫も差し戻されます。`)) return;
  // 明細は purchases を消すと cascade で一緒に消えるので、消す前に読んでおく
  let lines = p.purchase_items || [];
  const { data: freshLines, error: liErr } = await sb.from("purchase_items")
    .select("*").eq("purchase_id", p.id);
  if (!liErr && freshLines) lines = freshLines;
  const { error } = await sb.from("purchases").delete().eq("id", p.id);
  if (error) { toast("削除に失敗しました：" + error.message); return; }
  // 加算した分を在庫から差し戻す（在庫がマイナスになる場合は 0 で止める）
  // 差し戻すのは保存時に実際に加算した行（stock_added）だけ
  for (const l of lines) {
    if (!l.stock_added || !l.item_id || l.qty === null || l.qty === undefined || !(num(l.qty) > 0)) continue;
    let item = items.find((it) => it.id === l.item_id);
    if (!item) {
      // 一覧に無い品目（アーカイブ済み等）は DB から取り直す
      const { data: row } = await sb.from("inventory_items")
        .select("*").eq("id", l.item_id).single();
      if (!row) continue;
      item = row;
    }
    const after = Math.max(0, num(item.stock_qty) - num(l.qty));
    if (after !== num(item.stock_qty)) {
      await applyStockChange(item, "out", after, "仕入れ削除");
    }
  }
  toast("削除しました");
  await loadAll();
}

// ---------- 価格変更 ----------
async function loadPriceChanges() {
  const { data, error } = await sb.from("price_changes")
    .select("*")
    .order("effective_date", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) { toast("価格変更の読み込みに失敗しました：" + error.message); priceChanges = []; return; }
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

// 価格変更を品目の単価へ反映する。在庫数は変えない。
// 単価の変更は stock_events に type=adjust・delta=0・note「価格変更」で残す。
async function applyPriceChange(pc) {
  if (pc.applied) return true;
  if (!pc.item_id) { toast(`「${pc.item_name}」は品目と一致していないので反映できません`); return false; }
  // 現在の単価（旧単価が未登録なら、ここで控えておく）
  let cur = items.find((it) => it.id === pc.item_id);
  let curPrice = cur ? cur.unit_price : null;
  let curQty = cur ? num(cur.stock_qty) : 0;
  if (!cur) {
    const { data } = await sb.from("inventory_items")
      .select("unit_price, stock_qty").eq("id", pc.item_id).single();
    if (!data) { toast(`「${pc.item_name}」の品目が見つかりません`); return false; }
    curPrice = data.unit_price;
    curQty = num(data.stock_qty);
  }
  const oldPrice = (pc.old_unit_price !== null && pc.old_unit_price !== undefined)
    ? num(pc.old_unit_price) : curPrice;
  const { error: uErr } = await sb.from("inventory_items")
    .update({ unit_price: num(pc.new_unit_price) }).eq("id", pc.item_id);
  if (uErr) { toast("単価の反映に失敗しました：" + uErr.message); return false; }
  const { error: aErr } = await sb.from("price_changes")
    .update({
      applied: true,
      applied_at: new Date().toISOString(),
      old_unit_price: oldPrice
    })
    .eq("id", pc.id).eq("applied", false);
  if (aErr) { toast("価格変更の記録に失敗しました：" + aErr.message); return false; }
  // 履歴に残す（在庫数は変えないので delta=0、before/after は現在の在庫数）
  const { error: eErr } = await sb.from("stock_events").insert({
    item_id: pc.item_id, type: "adjust", delta: 0,
    before_qty: curQty, after_qty: curQty,
    note: `価格変更：単価 ${oldPrice === null || oldPrice === undefined ? "未設定" : fmtYen(oldPrice)} → ${fmtYen(pc.new_unit_price)}（適用日 ${pc.effective_date}）`,
    created_by: null
  });
  if (eErr) toast("履歴への記録に失敗しました：" + eErr.message);
  if (cur) cur.unit_price = num(pc.new_unit_price);
  pc.applied = true;
  pc.applied_at = new Date().toISOString();
  pc.old_unit_price = oldPrice;
  return true;
}

// 適用日が来ている未適用分をまとめて反映。反映できた件数を返す。
async function applyDuePriceChanges() {
  const today = todayStr();
  let count = 0;
  for (const pc of priceChanges) {
    if (!pc.applied && pc.item_id && pc.effective_date <= today) {
      if (await applyPriceChange(pc)) count++;
    }
  }
  return count;
}

function renderPriceChanges() {
  const el = $("price-change-list");
  if (!el) return;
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
          <div class="item-meta">${pc.supplier ? "仕入先: " + esc(pc.supplier) + " ・ " : ""}適用開始： ${fmtDateJP(pc.effective_date)}</div>
        </div>
        <div class="qty-box"><div class="pc-price">${priceLine}</div>${status}</div>
      </div>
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
  if (!confirm(`価格変更「${pc.item_name}（${fmtDateJP(pc.effective_date)}から ${fmtYen(pc.new_unit_price)}）」を削除しますか？`)) return;
  const { error } = await sb.from("price_changes").delete().eq("id", pc.id);
  if (error) { toast("削除に失敗しました：" + error.message); return; }
  toast("削除しました");
  await loadPriceChanges();
  renderPriceChanges();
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
      <label>適用開始日</label>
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
function closePc() { $("pc-modal").style.display = "none"; }

async function submitPc(ev) {
  ev.preventDefault();
  const supplier = $("pc-supplier").value.trim() || null;
  const rows = [];
  let invalid = false;
  document.querySelectorAll("#pc-items .pur-row").forEach((row) => {
    const name = row.querySelector(".pc-name").value.trim();
    if (!name) return;
    const oldRaw = row.querySelector(".pc-old").value;
    const newRaw = row.querySelector(".pc-new").value;
    const eff = row.querySelector(".pc-date").value;
    if (newRaw === "" || !eff) { invalid = true; return; }
    rows.push({
      item_id: row.dataset.itemId ? Number(row.dataset.itemId) : null,
      item_name: name,
      supplier,
      old_unit_price: oldRaw === "" ? null : num(oldRaw),
      new_unit_price: num(newRaw),
      effective_date: eff,
      photo_path: purPhotoPath,
      created_by: null
    });
  });
  if (invalid) { toast("新単価と適用開始日は必ず入れてください"); return; }
  if (!rows.length) { toast("品目を入れてください"); return; }
  const { error } = await sb.from("price_changes").insert(rows);
  if (error) { toast("価格変更の登録に失敗しました：" + error.message); return; }
  toast("価格変更を登録しました");
  closePc();
  purPhotoPath = null;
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
  if (btn.dataset.act === "pc-apply") {
    const pc = priceChanges.find((x) => x.id === Number(btn.dataset.id));
    if (pc) {
      applyPriceChange(pc).then(async (ok) => {
        if (ok) {
          toast(`「${pc.item_name}」の単価を ${fmtYen(pc.new_unit_price)} に反映しました`);
          await loadAll();
        }
      });
    }
    return;
  }
  const item = items.find((it) => it.id === Number(btn.dataset.id));
  if (!item) return;
  if (btn.dataset.act === "in") openQty(item, "in");
  else if (btn.dataset.act === "out") openQty(item, "out");
  else if (btn.dataset.act === "edit") openEdit(item);
  else if (btn.dataset.act === "count") submitCount(item, $("count-" + item.id));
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

// ---------- 起動（ログインなしで即表示） ----------
loadAll().catch((e) => console.error(e));
})();
