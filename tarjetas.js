// ----- Tarjetas de credito: control mensual a partir de la foto del estado de cuenta -----
// La foto se lee DENTRO del celular (Tesseract): no se envia a ningun servidor ni se guarda.
// El lector puede confundir digitos, por eso nada se guarda sin que el usuario lo revise.

const CARDS_KEY = 'mis-finanzas-tarjetas';
const CARD_CATEGORY = 'Tarjeta de crédito';
const TESS = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/';
const TESS_CORE = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1';
const TESS_LANG = 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/spa@1.0.0/4.0.0_best_int';

let statements = [];

// ===== Lectura del texto =====
const MONTHS = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'];
const MONTHS_EN = {JAN:1, APR:4, AUG:8, DEC:12};
// El banco siempre imprime centavos: "$638" es "$6.38" con el punto perdido
const MONEY_RE = /\d{1,3}(?:[,.]\d{3})+[.,]\d{2}(?!\d)|\d+[.,]\d{2}(?!\d)|(?<=\$ ?)\d{3,}(?![\d.,])/g;

const toDigits = s => s.toUpperCase().replace(/[OQ]/g, '0').replace(/[IL|]/g, '1').replace(/S/g, '5');
const toLetters = s => s.toUpperCase().replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S').replace(/7/g, 'T').replace(/8/g, 'B');
const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Mes aunque una letra este mal leida ("0CT", "N0V", "007" -> OCT, NOV, OCT)
function readMonth(raw){
  const m = toLetters(raw);
  if(MONTHS_EN[m]) return MONTHS_EN[m];
  if(m.length !== 3) return 0;
  const near = MONTHS.map((x, i) => [i + 1, [...x].filter((c, k) => c !== m[k]).length]).filter(x => x[1] <= 1);
  const exact = near.find(x => x[1] === 0);
  return exact ? exact[0] : near.length === 1 ? near[0][0] : 0;
}

function isoDate(y, m, d){
  const t = new Date(y, m - 1, d);
  if(!m || t.getMonth() !== m - 1 || t.getDate() !== d) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// Fecha completa: 15/OCT/2026 o 15/10/2026
function readFullDate(text){
  const m = /([0-9OQILS]{2})\s?[\/\-.]\s?([A-Z0-9]{2,3})\s?[\/\-.]\s?(20\d{2})/i.exec(text || '');
  if(!m) return '';
  const month = /^\d{2}$/.test(m[2]) ? Number(m[2]) : readMonth(m[2]);
  return isoDate(Number(m[3]), month, Number(toDigits(m[1])));
}

function readMoney(text){
  return (text.match(MONEY_RE) || []).map(s => Number(s.replace(/\D/g, '')) / 100);
}

// Lee una vez el texto del estado de cuenta
function parseStatement(text){
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const r = {items: [], deferred: []};
  const after = (re) => {
    for(const l of lines){
      const m = re.exec(plain(l));
      if(m) { const v = readMoney(plain(l).slice(m.index + m[0].length)); if(v.length) return v[v.length - 1]; }
    }
    return null;
  };
  const dateAfter = (re) => {
    for(const l of lines){
      const m = re.exec(plain(l));
      if(m){ const d = readFullDate(plain(l).slice(m.index + m[0].length)); if(d) return d; }
    }
    return '';
  };
  r.cut = dateAfter(/fecha de corte|fecha de emision/i);
  r.from = dateAfter(/periodo desde|desde:/i);
  r.due = dateAfter(/fecha max\w* de pago|pagar hasta|pague hasta/i);
  r.prev = after(/saldo anterior/i);
  r.payments = after(/creditos ?\/ ?pagos|pagos ?\/ ?creditos/i);
  r.charges = after(/consumos ?\/ ?debitos[^:$]*/i);
  r.total = after(/total a pagar/i);
  r.min = after(/pago minimo[^$]*(?=\$)/i);

  const flat = plain(lines.join(' '));
  const known = [[/guayaquil/i, 'Banco Guayaquil'], [/produbanco/i, 'Produbanco'], [/pichincha/i, 'Banco Pichincha'],
    [/pacifico/i, 'Banco del Pacífico'], [/diners/i, 'Diners Club'], [/bolivariano/i, 'Banco Bolivariano']];
  r.bank = (known.find(([re]) => re.test(flat)) || [, ''])[1];
  const num = /\b(\d{4,6})\s?[X*]{4,}\s?(\d{3,4})\b/i.exec(flat);
  r.last = num ? num[2] : '';

  let section = '';
  lines.forEach(line => {
    const p = plain(line);
    const money = readMoney(p);
    // Fila "minimo | total | fecha maxima"
    if(money.length === 2 && readFullDate(p) && !r.box){ r.box = true; r.min = money[0]; r.total2 = money[1]; r.due = r.due || readFullDate(p); }
    // Fila "autorizado | utilizado | extracupo | disponible"
    if(money.length === 4 && r.limit == null && cents(money[0]) + cents(money[2]) - cents(money[1]) === cents(money[3])){
      r.limit = money[0]; r.used = money[1];
    }
    if(/meses de gracia/i.test(p)) section = 'gracia';
    else if(/cargos fin/i.test(p)) section = 'cargos';
    else if(/consumos (rotativ|diferid)/i.test(p)) section = 'consumos';
    else if(/^\W*pagos ?\/ ?creditos/i.test(p)) section = 'pagos';

    // Movimiento: empieza con MES/DIA
    const m = /^(?:\S{1,2}\s+)?([A-Z0-9]{3})(?:\s?\/\s?|[IL|1](?=[0-9OQS]{2}\s))?([0-9OQILS]{1,3})\s+(?:(\d{4,})\s+)?(.+)$/i.exec(p);
    const month = m ? readMonth(m[1]) : 0;
    if(!m || !month || !/[A-Z]/i.test(m[1]) || !money.length || !section) return;
    // El banco siempre imprime el dia con 2 digitos: si llego uno solo, se perdio el otro
    const rawDay = toDigits(m[2]).replace(/^0(?=\d\d$)/, '');
    const cy = Number((r.cut || todayISO()).slice(0, 4)), cm = Number((r.cut || todayISO()).slice(5, 7));
    const date = rawDay.length === 2 ? isoDate(month > cm ? cy - 1 : cy, month, Number(rawDay)) : '';
    const desc = m[4].replace(/^[^A-Z0-9]+/i, '').split(/\s{3,}|\s+(?:PAGO|CONS\.?|N\/D|N\/C)(?=\s|$)|\s*\$/)[0].trim();
    if((desc.match(/[A-Z]/gi) || []).length < 3) return;
    if(section === 'gracia'){
      const n = /\bDIF\.?\s?(\d+)\s?\/\s?(\d+)/i.exec(p);
      r.deferred.push({date, desc, amount: money[0], cuota: money[1] || 0, cuotas: n ? Number(n[2]) : 0});
      return;
    }
    const kind = /\sPAGO\s/.test(p) || (section === 'pagos' && !/\s(CONS|N\/D)\b/.test(p)) ? 'pago' : /^INTER/i.test(desc) ? 'interes'
      : section === 'cargos' || /COBRANZA|COMISION|MORA|SEGURO|MANTENIMIENTO/i.test(desc) ? 'cargo' : 'consumo';
    const conIva = /\bN\/D\b/i.test(p) && money.length > 1;
    r.items.push({ref: m[3] || '', date, desc, kind, financial: section === 'cargos', amount: money[0], iva: conIva ? money[1] : 0});
  });
  return r;
}

const sumC = (list, f) => list.reduce((s, x) => s + cents(f(x)), 0);

// Une varias lecturas de la misma foto y usa las cuentas del propio estado para corregir digitos
function mergeReadings(list){
  const pick = k => {
    const vals = list.map(r => r[k]).filter(v => v != null && v !== '');
    if(!vals.length) return typeof list[0][k] === 'string' ? '' : null;
    return vals.slice().sort((a, b) => vals.filter(v => v === b).length - vals.filter(v => v === a).length)[0];
  };
  const out = {fixed: []};
  ['bank','last','cut','from','due','min','prev','payments','charges','limit','used'].forEach(k => out[k] = pick(k));
  const totals = list.flatMap(r => [r.total, r.total2]).filter(v => v != null);
  out.total = totals.sort((a, b) => totals.filter(v => v === b).length - totals.filter(v => v === a).length)[0] ?? null;

  // Movimientos: se parte de la lectura mas completa y se completa con las otras
  const sig = it => plain(it.desc).replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const same = (a, b) => sig(a) === sig(b) || (!!a.ref && a.ref === b.ref);
  const listDiff = items => out.charges == null ? 0
    : Math.abs(cents(out.charges) - sumC(items.filter(i => i.kind !== 'pago' && !i.financial), i => i.amount + i.iva));
  ['items', 'deferred'].forEach(key => {
    const base = list.slice().sort((a, b) => (key === 'items' ? listDiff(a.items) - listDiff(b.items) : 0) || b[key].length - a[key].length)[0];
    out[key] = base[key].map(it => ({...it}));
    list.filter(r => r !== base).forEach(r => {
      const free = [...out[key]];  // cada movimiento se empareja una sola vez (puede haber dos compras iguales)
      r[key].forEach(x => {
        const i = free.findIndex(it => same(it, x));
        if(i >= 0){
          const it = free.splice(i, 1)[0];
          it.date = it.date || x.date;
          if(key === 'items') it.iva = it.iva || x.iva;
          else { it.cuota = it.cuota || x.cuota; it.cuotas = it.cuotas || x.cuotas; }
        }else if(!out[key].some(it => it.amount === x.amount)) out[key].push({...x});
      });
    });
  });
  out.items.forEach(it => { it.desc = it.desc.replace(/[_\s]+$/, '').replace(/^INTERES(?=[A-Z])/i, 'INTERES '); });

  out.interest = sumC(out.items.filter(i => i.financial), i => i.amount + i.iva) / 100;

  // Corregir solo con respaldo en la misma hoja; nunca inventar un monto para que las cuentas cierren.
  // "+$67.32" a veces se lee "4567.32": las cifras finales deben coincidir con el valor corregido.
  const endsLike = (read, v) => v > 0 && read != null && cents(read) !== v && String(cents(read)).endsWith(String(v));
  const fix = (k, v) => { out[k] = v / 100; out.fixed.push(k); };
  const byItems = {
    charges: sumC(out.items.filter(i => i.kind !== 'pago' && !i.financial), i => i.amount + i.iva),
    payments: sumC(out.items.filter(i => i.kind === 'pago'), i => i.amount)
  };
  ['charges', 'payments'].forEach(k => { if(endsLike(out[k], byItems[k])) fix(k, byItems[k]); });
  ['charges', 'payments'].forEach(k => {  // no se leyo: usar la suma de movimientos solo si ademas cierra el total
    if(out[k] == null && byItems[k] > 0 && statementDiff({...out, [k]: byItems[k] / 100}) === 0) fix(k, byItems[k]);
  });
  const d = statementDiff(out);
  if(d){
    if(endsLike(out.prev, cents(out.prev) + d)) fix('prev', cents(out.prev) + d);
    else if(endsLike(out.total, cents(out.total) - d)) fix('total', cents(out.total) - d);
  }
  return out;
}

// Diferencia en centavos entre el total impreso y la suma; null si falta algun dato
function statementDiff(s){
  if([s.prev, s.payments, s.charges, s.interest, s.total].some(v => v == null || isNaN(v))) return null;
  return cents(s.total) - (cents(s.prev) - cents(s.payments) + cents(s.charges) + cents(s.interest));
}

// Todas las comprobaciones que se muestran al revisar
function statementChecks(s){
  const out = [];
  const d = statementDiff(s);
  out.push(d === null ? {ok: false, main: true, text: 'Faltan montos para comprobar el total.'}
    : d === 0 ? {ok: true, main: true, text: 'Saldo anterior − pagos + consumos + intereses = total a pagar.'}
    : {ok: false, main: true, text: `Las cuentas no cierran: hay ${fmt(Math.abs(d) / 100)} de diferencia. Revisa los montos con el papel.`});
  const its = s.items.filter(i => i.kind !== 'pago' && !i.financial);
  if(its.length && s.charges != null){
    const dif = cents(s.charges) - sumC(its, i => i.amount + i.iva);
    out.push({ok: dif === 0, text: dif === 0 ? 'Los movimientos suman igual que los consumos.'
      : `Los movimientos leídos no suman igual que los consumos (diferencia ${fmt(Math.abs(dif) / 100)}): puede faltar uno.`});
  }
  const before = previousStatement(s);
  if(before && s.prev != null){
    const same = cents(before.total) === cents(s.prev);
    out.push({ok: same, text: same ? 'El saldo anterior coincide con el estado del corte pasado.'
      : `El saldo anterior (${fmt(s.prev)}) no coincide con el total del estado guardado antes (${fmt(before.total)}). Puede faltar un mes.`});
  }
  return out;
}

const cardId = s => `${s.bank}|${s.last}`;
function previousStatement(s){
  return statements.filter(x => cardId(x) === cardId(s) && x.id !== s.id && x.cut < s.cut)
    .sort((a, b) => b.cut.localeCompare(a.cut))[0] || null;
}
// Lo que costo no pagar completo: intereses, mora, cobranza y otros cargos (con IVA)
const extraCost = s => {
  const detail = sumC(s.items.filter(i => i.kind === 'interes' || i.kind === 'cargo'), i => i.amount + i.iva);
  return Math.max(detail, cents(s.interest || 0)) / 100;
};

// ===== Guardado =====
async function loadCards(){
  const raw = await storeGet('tarjetas', CARDS_KEY);
  try{ statements = (JSON.parse(raw || '[]') || []).filter(isValidStatement); }catch(e){ statements = []; }
  renderCards();
}
function saveCards(){ return storeSet('tarjetas', CARDS_KEY, JSON.stringify(statements)); }

function isValidStatement(s){
  const num = v => typeof v === 'number' && isFinite(v);
  const row = i => i && typeof i.desc === 'string' && /^(\d{4}-(0[1-9]|1[0-2])-\d{2})?$/.test(i.date) && num(i.amount);
  return !!s && num(s.id) && typeof s.bank === 'string' && typeof s.last === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(s.cut) && /^\d{4}-\d{2}-\d{2}$/.test(s.due)
    && [s.prev, s.payments, s.charges, s.interest, s.total, s.min].every(num)
    && [s.limit, s.used].every(v => v == null || num(v))
    && Array.isArray(s.items) && s.items.every(i => row(i) && num(i.iva))
    && Array.isArray(s.deferred) && s.deferred.every(i => row(i) && num(i.cuota) && num(i.cuotas));
}

// ===== Pantalla: resumen por tarjeta =====
const shortDate = iso => {
  if(!iso) return '¿fecha?';
  const [y, m, d] = iso.split('-');
  return `${d}/${MONTHS[Number(m) - 1].toLowerCase()}/${y}`;
};
const daysUntil = iso => Math.round((new Date(iso + 'T00:00:00') - new Date(todayISO() + 'T00:00:00')) / 86400000);

function dueText(s){
  if(s.paid) return ['✓ Marcado como pagado', 'ok'];
  if(cents(s.total) <= 0) return ['Sin saldo por pagar', 'ok'];
  const d = daysUntil(s.due);
  if(d < 0) return [`Venció hace ${-d} día${d === -1 ? '' : 's'}. ¿Ya lo pagaste?`, 'bad'];
  if(d === 0) return ['⚠ Vence HOY', 'bad'];
  return [`Vence en ${d} día${d === 1 ? '' : 's'}`, d <= 5 ? 'bad' : 'warn'];
}

function renderCards(){
  const groups = {};
  statements.forEach(s => (groups[cardId(s)] = groups[cardId(s)] || []).push(s));
  const box = document.getElementById('cards-list');
  box.innerHTML = Object.values(groups).map(list => {
    list.sort((a, b) => b.cut.localeCompare(a.cut));
    const s = list[0];
    const [txt, cls] = dueText(s);
    const pct = s.limit ? Math.round((s.used || 0) / s.limit * 100) : null;
    const extra = extraCost(s);
    const allExtra = list.reduce((t, x) => t + extraCost(x), 0);
    const line = (k, v, c) => `<div class="cc-line"><span>${k}</span><b${c ? ` class="${c}"` : ''}>${v}</b></div>`;
    return `<div class="cc">
      <div class="cc-head"><b>${escapeHtml(s.bank)}</b><span>•••• ${escapeHtml(s.last)}</span></div>
      <div class="cc-total"><small>Total a pagar · corte ${shortDate(s.cut)}</small>${fmt(s.total)}</div>
      <div class="cc-due ${cls}">${txt}</div>
      ${line('Fecha máxima de pago', shortDate(s.due))}
      ${line('Pago mínimo', fmt(s.min))}
      ${s.limit ? line('Cupo disponible', `${fmt(s.limit - (s.used || 0))} de ${fmt(s.limit)}`) +
        `<div class="cc-bar" role="img" aria-label="${pct}% del cupo usado"><i style="width:${Math.min(pct, 100)}%"></i></div>` : ''}
      ${cents(extra) > 0 ? line('Intereses y cargos de este corte', fmt(extra), 'amt-expense') : ''}
      ${list.length > 1 && cents(allExtra) > 0 ? line(`Intereses y cargos en ${list.length} cortes`, fmt(allExtra), 'amt-expense') : ''}
      ${s.deferred.map(d => line(`Diferido por cobrar: ${escapeHtml(d.desc)}`,
        fmt(d.amount) + (d.cuotas && d.cuota ? ` (${d.cuotas} cuotas de ${fmt(d.cuota)})` : ''))).join('')}
      <div class="backup-actions cc-actions">
        ${s.paid || cents(s.total) <= 0 ? '' : `<button type="button" class="backup-primary" data-cc="pay" data-id="${s.id}">Registrar pago</button>`}
        <button type="button" class="backup-secondary" data-cc="paid" data-id="${s.id}">${s.paid ? 'Quitar "pagado"' : 'Ya lo pagué'}</button>
      </div>
      ${list.map(x => `<details><summary>Corte ${shortDate(x.cut)} · ${fmt(x.total)}</summary>
        ${line('Saldo anterior', fmt(x.prev))}${line('Pagos', '-' + fmt(x.payments))}
        ${line('Consumos y débitos', fmt(x.charges))}${line('Intereses', fmt(x.interest))}
        ${x.items.map(i => `<div class="cc-line cc-item"><span>${i.date ? shortDate(i.date).slice(0, 6) : '¿fecha?'} · ${escapeHtml(i.desc)}</span>
          <b class="${i.kind === 'pago' ? 'amt-income' : i.kind === 'consumo' ? '' : 'amt-expense'}">${i.kind === 'pago' ? '-' : ''}${fmt(i.amount + i.iva)}</b></div>`).join('')}
        <button type="button" class="link-btn" data-cc="edit" data-id="${x.id}">Corregir</button>
        <button type="button" class="link-btn danger-link" data-cc="del" data-id="${x.id}">Eliminar este corte</button>
      </details>`).join('')}
    </div>`;
  }).join('');
  document.getElementById('cards-empty').style.display = statements.length ? 'none' : 'block';
  box.querySelectorAll('[data-cc]').forEach(btn => {
    const s = statements.find(x => x.id === Number(btn.dataset.id));
    const act = btn.dataset.cc;
    if(act === 'del') twoTapConfirm(btn, 'Toca otra vez para eliminar', async () => {
      statements = statements.filter(x => x !== s); await saveCards(); renderCards();
    });
    else btn.addEventListener('click', async () => {
      if(act === 'edit') openReview(JSON.parse(JSON.stringify(s)));
      if(act === 'paid'){ s.paid = !s.paid; await saveCards(); renderCards(); }
      if(act === 'pay') prefillPayment(s);
    });
  });
}

// Llena el formulario de arriba; el usuario elige el banco, confirma el monto y toca Agregar
async function prefillPayment(s){
  if(!hasCategory(CARD_CATEGORY)){
    categories.push(CARD_CATEGORY);
    await saveCategories();
    cloudQueue({t:'cats'});
  }
  setType('gasto');
  renderCategorySelect(CARD_CATEGORY);
  catNewBox.style.display = 'none';
  document.getElementById('f-amount').value = s.total.toFixed(2);
  document.getElementById('f-desc').value = `Pago ${s.bank} ${s.last} corte ${shortDate(s.cut)}`;
  document.getElementById('entry-form').scrollIntoView({behavior: 'smooth'});
  showFormMsg('Revisa el banco, la fecha y el monto, y toca Agregar movimiento. Después marca la tarjeta con "Ya lo pagué".', true);
}

// ===== Pantalla: revisar antes de guardar =====
let draft = null;
const CC_FIELDS = [
  ['bank', 'Banco', 'text'], ['last', 'Últimos dígitos', 'text'],
  ['cut', 'Fecha de corte', 'date'], ['due', 'Fecha máxima de pago', 'date'],
  ['prev', 'Saldo anterior', 'number'], ['payments', 'Pagos / créditos', 'number'],
  ['charges', 'Consumos / débitos', 'number'], ['interest', 'Intereses del mes', 'number'],
  ['total', 'Total a pagar', 'number'], ['min', 'Pago mínimo', 'number'],
  ['limit', 'Cupo autorizado', 'number'], ['used', 'Cupo utilizado', 'number']
];
const OPTIONAL = ['limit', 'used'];

function openReview(s){
  draft = s;
  document.getElementById('cc-fields').innerHTML = CC_FIELDS.map(([k, label, type]) => `
    <div class="field"><label for="cc-${k}">${label}</label>
      <input id="cc-${k}" type="${type}"${type === 'number' ? ' step="0.01" inputmode="decimal"' : ''}>
      ${(s.fixed || []).includes(k) ? '<small class="cc-fixed">Calculado por la app: compáralo con el papel</small>' : ''}</div>`).join('');
  CC_FIELDS.forEach(([k, , type]) => {
    const el = document.getElementById('cc-' + k);
    el.value = s[k] == null ? '' : type === 'number' ? s[k].toFixed(2) : s[k];
    el.addEventListener('input', () => {
      draft[k] = type === 'number' ? (el.value === '' ? null : Number(el.value)) : el.value.trim();
      renderReviewState();
    });
  });
  renderDraftItems();
  renderReviewState();
  document.getElementById('cc-review').style.display = 'block';
  document.getElementById('cc-review').scrollIntoView({behavior: 'smooth'});
}

// Movimientos leidos: se pueden corregir, agregar o quitar
function renderDraftItems(){
  const box = document.getElementById('cc-items');
  const kinds = {consumo: 'Consumo', pago: 'Pago', cargo: 'Cargo', interes: 'Interés'};
  box.innerHTML = draft.items.map((it, i) => `<div class="cc-edit${it.date ? '' : ' cc-doubt'}">
      <input type="date" data-i="${i}" data-k="date" value="${escapeHtml(it.date)}" aria-label="Fecha">
      <select data-i="${i}" data-k="kind" aria-label="Tipo">${Object.entries(kinds).map(([v, t]) => `<option value="${v}"${it.kind === v ? ' selected' : ''}>${t}</option>`).join('')}</select>
      <input type="text" data-i="${i}" data-k="desc" aria-label="Descripción">
      <input type="number" step="0.01" data-i="${i}" data-k="amount" value="${it.amount.toFixed(2)}" aria-label="Valor">
      <input type="number" step="0.01" data-i="${i}" data-k="iva" value="${it.iva.toFixed(2)}" aria-label="IVA" title="IVA">
      <button type="button" class="del-btn" data-rm="${i}" aria-label="Quitar movimiento">${TRASH_ICON}</button>
    </div>`).join('');
  box.querySelectorAll('[data-k]').forEach(el => {
    const it = draft.items[Number(el.dataset.i)], k = el.dataset.k;
    if(k === 'desc') el.value = it.desc;
    el.addEventListener('input', () => {
      it[k] = k === 'amount' || k === 'iva' ? Number(el.value) || 0 : el.value;
      if(k === 'kind') it.financial = it.kind === 'interes';
      if(k === 'date') el.parentElement.classList.toggle('cc-doubt', !it.date);
      renderReviewState();
    });
  });
  box.querySelectorAll('[data-rm]').forEach(b => b.addEventListener('click', () => {
    draft.items.splice(Number(b.dataset.rm), 1); renderDraftItems(); renderReviewState();
  }));
}

function missingFields(s){
  return CC_FIELDS.filter(([k]) => !OPTIONAL.includes(k) && (s[k] == null || s[k] === '' || Number.isNaN(s[k]))).map(f => f[1]);
}

function renderReviewState(){
  const checks = statementChecks(draft);
  const missing = missingFields(draft);
  if(missing.length) checks.push({ok: false, text: 'No pude leer: ' + missing.join(', ') + '. Escríbelo tú.'});
  const noDate = draft.items.filter(i => !i.date).length;
  if(noDate) checks.push({ok: false, text: `Hay ${noDate} movimiento${noDate === 1 ? '' : 's'} con fecha dudosa (en rojo).`});
  document.getElementById('cc-checks').innerHTML = checks.map(c =>
    `<div class="${c.ok ? 'cc-ok' : 'cc-warn'}">${c.ok ? '✓' : '⚠'} ${escapeHtml(c.text)}</div>`).join('');
}

function closeReview(){
  draft = null;
  document.getElementById('cc-review').style.display = 'none';
  const img = document.getElementById('cc-photo');
  if(img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
  img.removeAttribute('src');
  img.style.display = 'none';
}

async function saveDraft(){
  const missing = missingFields(draft);
  if(missing.length){ showBlock('Faltan datos', 'Completa: ' + missing.join(', ') + '.'); return; }
  if(statementDiff(draft) !== 0){
    showBlock('Las cuentas no cierran', 'Saldo anterior − pagos + consumos + intereses debe dar el total a pagar. Compara los montos con el papel y corrígelos.');
    return;
  }
  const same = statements.find(x => x.id !== draft.id && cardId(x) === cardId(draft) && x.cut === draft.cut);
  if(same){
    showBlock('Ese corte ya está guardado', `Ya tienes el corte ${shortDate(draft.cut)} de esta tarjeta. Usa "Corregir" en ese corte, o elimínalo primero.`);
    return;
  }
  const {fixed, ...clean} = draft;
  clean.id = clean.id || Date.now();
  clean.paid = !!clean.paid;
  statements = statements.filter(x => x.id !== clean.id).concat(clean);
  await saveCards();
  closeReview();
  renderCards();
  showCardMsg('Estado de cuenta guardado.', true);
}

function showCardMsg(text, ok){
  const m = document.getElementById('cc-msg');
  m.textContent = text;
  m.style.color = ok ? 'var(--income)' : 'var(--danger)';
}

// ===== Lector de fotos =====
function loadTesseract(){
  if(window.Tesseract) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = TESS + 'tesseract.min.js';
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(new Error('No se pudo descargar el lector')); };
    document.head.appendChild(s);
  });
}

// Tamano adecuado para leer letra pequena sin agotar la memoria del celular
async function photoToCanvas(file){
  const bmp = await createImageBitmap(file, {imageOrientation: 'from-image'});
  const k = 2800 / Math.max(bmp.width, bmp.height);
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c;
}

// Quita sombras y arrugas: compara cada punto con el tono del papel a su alrededor
function removeShadows(src){
  const w = src.width, h = src.height;
  const small = document.createElement('canvas');  // achicar y agrandar = desenfoque (funciona tambien en iPhone)
  small.width = Math.max(1, Math.round(w / 60)); small.height = Math.max(1, Math.round(h / 60));
  const sg = small.getContext('2d');
  sg.imageSmoothingQuality = 'high';
  sg.drawImage(src, 0, 0, small.width, small.height);
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const g = out.getContext('2d', {willReadFrequently: true});
  g.imageSmoothingQuality = 'high';
  g.drawImage(small, 0, 0, w, h);
  const paper = g.getImageData(0, 0, w, h).data;
  g.drawImage(src, 0, 0);
  const img = g.getImageData(0, 0, w, h), d = img.data;
  const gray = (a, i) => .3 * a[i] + .59 * a[i + 1] + .11 * a[i + 2];
  for(let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = Math.min(255, gray(d, i) / Math.max(gray(paper, i), 1) * 230);
  g.putImageData(img, 0, 0);
  return out;
}

async function readPhoto(file){
  await loadTesseract();
  const canvas = await photoToCanvas(file);
  let pass = 0;
  const worker = await window.Tesseract.createWorker('spa', 1, {
    workerPath: TESS + 'worker.min.js', corePath: TESS_CORE, langPath: TESS_LANG,
    logger: m => { if(m.status === 'recognizing text') showCardMsg(`Leyendo la foto… ${Math.round((pass + m.progress) * 50)}%`, true); }
  });
  try{
    const readings = [];
    await worker.setParameters({tessedit_pageseg_mode: '6', preserve_interword_spaces: '1'});
    for(const prepare of [c => c, removeShadows]){  // foto normal y sin sombras: una acierta donde la otra falla
      const {data} = await worker.recognize(prepare(canvas));
      readings.push(parseStatement(data.text));
      pass++;
    }
    return mergeReadings(readings);
  }finally{
    await worker.terminate();
  }
}

const emptyStatement = () => ({bank: '', last: '', cut: '', due: '', prev: null, payments: null, charges: null, interest: null,
  total: null, min: null, limit: null, used: null, items: [], deferred: []});

const ccFile = document.getElementById('cc-file');
const ccScan = document.getElementById('cc-scan');
ccScan.addEventListener('click', () => { ccFile.value = ''; ccFile.click(); });
ccFile.addEventListener('change', async () => {
  const file = ccFile.files && ccFile.files[0];
  if(!file) return;
  closeReview();
  ccScan.disabled = true;
  showCardMsg('Preparando el lector (la primera vez descarga unos MB)…', true);
  try{
    const s = await readPhoto(file);
    const img = document.getElementById('cc-photo');
    img.src = URL.createObjectURL(file);
    img.style.display = 'block';
    const empty = s.total == null && !s.items.length;
    showCardMsg(empty ? 'No pude leer esta foto. Prueba con más luz, la hoja plana y completa, o escribe los datos.'
      : 'Listo. Compara cada dato con tu papel antes de guardar.', !empty);
    openReview(s);
  }catch(err){
    console.error(err);
    showCardMsg('No se pudo leer la foto. La primera vez necesitas internet; también puedes escribir los datos a mano.');
  }finally{
    ccScan.disabled = false;
  }
});
document.getElementById('cc-manual').addEventListener('click', () => { closeReview(); showCardMsg(''); openReview(emptyStatement()); });
document.getElementById('cc-save').addEventListener('click', saveDraft);
document.getElementById('cc-cancel').addEventListener('click', () => { closeReview(); showCardMsg(''); });
document.getElementById('cc-add-item').addEventListener('click', () => {
  draft.items.push({ref: '', date: '', desc: '', kind: 'consumo', financial: false, amount: 0, iva: 0});
  renderDraftItems(); renderReviewState();
});

// Hojas para el reporte de Excel
function cardRows(){
  const list = [...statements].sort((a, b) => a.cut.localeCompare(b.cut));
  const res = [['Tarjeta', 'Corte', 'Pagar hasta', 'Saldo anterior', 'Pagos', 'Consumos', 'Intereses', 'Total a pagar', 'Pago mínimo', 'Intereses y cargos', 'Pagado']];
  const det = [['Tarjeta', 'Corte', 'Fecha', 'Tipo', 'Descripción', 'Valor', 'IVA']];
  list.forEach(s => {
    const name = `${s.bank} ${s.last}`;
    res.push([name, s.cut, s.due, s.prev, s.payments, s.charges, s.interest, s.total, s.min, extraCost(s), s.paid ? 'Sí' : 'No']);
    s.items.forEach(i => det.push([name, s.cut, i.date, i.kind, i.desc, i.amount, i.iva]));
  });
  return {res, det};
}
