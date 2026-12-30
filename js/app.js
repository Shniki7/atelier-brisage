/* Atelier de brisage — application
   Données : Firebase (connexion Google + Firestore)
     profiles/{uid}                 pseudo, serveur, code, createdAt
     profiles/{uid}/data/prix       { p: {idRessource: prix}, m: {idRessource: "AAAA-MM-JJ"}, ph: {idRessource: {"AAAA-MM-JJ": prix}} }
     profiles/{uid}/data/suivi      { items: [{ id, brk, r? }] }
     profiles/{uid}/data/brisages   { items: [{ _id, d, item, nom, src, q, c (coût d'un item), coef (taux %), r (valeur totale des runes), tx (taxe HDV %) }] }
     profiles/{uid}/data/journal    toutes les séries : items [{_id, item, nom, qte, cout, achat, brisage, runes, vente, encaisse, src, dest,
                                     frais (taxes de mise en vente), lv (valeur en vente), mev [{d,q,p,v,f}], ventes [{d,q,p,k}], fini}]
     (les anciennes versions rangeaient une série par document dans profiles/{uid}/journal : converti automatiquement)
*/
"use strict";
const $ = s => document.querySelector(s);
const fmt = n => n == null || isNaN(n) ? "–" : Math.round(n).toLocaleString("fr-FR");
const isoD = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const today = () => isoD(new Date());
const fdate = d => d ? d.split("-").reverse().join("/") : "–";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const pD = s => { const [y, m, d] = (s || "").split("-").map(Number); return y ? new Date(y, m - 1, d) : null; };
let t0; function toast(m) { const e = $("#toast"); e.textContent = m; e.classList.add("show"); clearTimeout(t0); t0 = setTimeout(() => e.classList.remove("show"), 2200); }
const timers = {}; function later(k, fn, ms = 600) { clearTimeout(timers[k]); timers[k] = setTimeout(fn, ms); }
const LS = "atelier-brisage";
const lsGet = k => { try { return localStorage.getItem(LS + "-" + k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(LS + "-" + k, v); } catch (e) { } };

// ---------------------------------------------------------------- état
let D = null; const ITEMS = new Map();     // recettes
let ME = null, MYPROFILE = null;            // utilisateur connecté
const MEMBERS = new Map();                  // uid -> { p, prix, maj, suivi, journal, loaded }
let VIEW = null;                            // uid du profil affiché
let S = blank();                            // données du profil affiché
let open = new Set(), tab = "calc", rfilter = "";
let gran = lsGet("gran") || "semaine", ggran = lsGet("ggran") || "semaine", demoOn = true, charts = {};
const pendingPrix = new Set();

function blank() { return { p: {}, prix: {}, maj: {}, ph: {}, rp: {}, rm: {}, rpt: {}, rec: {}, xp: {}, xw: {}, xws: "", pl: [], cfg: { taxe: 2, recolte: "hdv" }, suivi: [], journal: [], bris: [], loaded: false }; }
function member(uid) { if (!MEMBERS.has(uid)) MEMBERS.set(uid, blank()); return MEMBERS.get(uid); }
const isMe = () => VIEW === ME;
const ro = () => !isMe();
function membersSorted() {
  return [...MEMBERS.entries()].filter(([, m]) => m.p && m.p.pseudo)
    .sort((a, b) => (a[1].p.createdAt?.seconds ?? 9e12) - (b[1].p.createdAt?.seconds ?? 9e12));
}
function colorOf(uid) { const i = membersSorted().findIndex(([u]) => u === uid); return `var(--s${(Math.max(0, i) % 12) + 1})`; }
function colorHex(uid) { const i = membersSorted().findIndex(([u]) => u === uid); return css(`--s${(Math.max(0, i) % 12) + 1}`); }
const initials = s => (s || "?").trim().slice(0, 2).toUpperCase();

// ---------------------------------------------------------------- calculs
function recipeOf(s) { if (s.r) return s.r.map(o => [o.i, o.q]); const it = ITEMS.get(s.id); return it ? it.ing : []; }
const taxe = (M = S) => Math.min(50, Math.max(0, +(M.cfg?.taxe ?? 2))) / 100;
const GROUP_DAYS = 14;
const ageDays = d => { const x = pD(d); return x ? Math.floor((Date.now() - x) / 864e5) : 1e9; };
function median(a) { if (!a.length) return null; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; }
// Prix proposé par le groupe : médiane des prix saisis par les autres membres du même serveur ces 14 derniers jours
function groupPrice(field, dateField, id, M = S) {
  const srv = norm(M.p?.serveur || "").trim(); const vals = [];
  for (const [, m] of MEMBERS) {
    if (m === M) continue;
    if (srv && m.p?.serveur && norm(m.p.serveur).trim() !== srv) continue;
    const v = +m[field]?.[id]; if (v > 0 && ageDays(m[dateField]?.[id]) <= GROUP_DAYS) vals.push(v);
  }
  return vals.length ? { v: Math.round(median(vals)), n: vals.length } : null;
}
function priceInfo(rid, M = S) {
  if (M.rec?.[rid] && M.cfg?.recolte === "gratuit") return { v: 0, src: "récolte" };
  const p = +M.prix[rid]; if (p > 0) return { v: p, src: "moi" };
  const g = groupPrice("prix", "maj", rid, M); return g ? { v: g.v, src: "groupe", n: g.n } : { v: null, src: null };
}
// « attention tu achètes plus cher » : compare mon prix à mes prix d'avant (médiane), sinon à celui du groupe
function priceAlert(rid) {
  const v = +S.prix[rid]; if (!(v > 0)) return null;
  const since = S.maj[rid] || today(), prev = (S.ph?.[rid] || []).filter(([d]) => d < since && ageDays(d) <= 60).map(x => +x[1]).filter(x => x > 0).sort((a, b) => a - b);
  let ref = null, from = "";
  if (prev.length) { const k = prev.length >> 1; ref = prev.length % 2 ? prev[k] : (prev[k - 1] + prev[k]) / 2; from = prev.length > 1 ? "ton prix habituel" : "ton dernier prix"; }
  else { const g = groupPrice("prix", "maj", rid); if (g) { ref = g.v; from = "le prix du groupe"; } }
  if (!ref) return null;
  const d = v / ref - 1; if (Math.abs(d) < 0.15) return null;
  return { up: d > 0, pct: Math.round(Math.abs(d) * 100), ref, from };
}
function runePriceInfo(a, M = S) {
  const p = +M.rp?.[a]; if (p > 0) return { v: p, src: "moi" };
  const g = groupPrice("rp", "rm", a, M); return g ? { v: g.v, src: "groupe", n: g.n } : { v: null, src: null };
}
function unitPrice(rid, M = S) { return priceInfo(rid, M).v; }
function costOf(s, M = S) {
  const r = recipeOf(s); let c = 0, miss = 0;
  for (const [id, q] of r) { const p = unitPrice(id, M); if (p == null) miss++; else c += p * q; }
  return { cost: c, miss };
}
// Estimation du brisage (formule communautaire) :
// runes de base = (jet moyen × poids de la carac × niveau × 0,015 + 1) × coefficient ÷ poids d'une rune de base
// poids d'une rune de base = points apportés par la rune × poids de la carac
function runeLines(s, M = S) {
  const it = ITEMS.get(s.id), fx = D.fx?.[s.id]; if (!it || !fx) return [];
  if (s.coef == null || s.coef === "") return null; // coefficient pas encore saisi : pas d'estimation
  const coef = Math.max(0, +s.coef || 0) / 100;
  return fx.map(([a, lo, hi]) => {
    const st = D.stats[a]; if (!st) return null;
    const [nom, poids, ptsDef] = st; const pts = +M.rpt?.[a] || ptsDef;
    const jet = (lo + hi) / 2;
    const runes = (jet * poids * it.l * 0.015 + 1) * coef / (pts * poids);
    const pi = runePriceInfo(a, M), prix = pi.v;
    return { a, nom, lo, hi, jet, pts, runes, prix, psrc: pi.src, pn: pi.n, val: prix != null ? runes * prix : null };
  }).filter(Boolean);
}
function estBrk(s, M = S) {
  const L = runeLines(s, M);
  if (L === null) return { val: null, miss: 0, part: 0, needCoef: true, lines: [] };
  if (!L.length) return { val: null, miss: 0, none: true, lines: L };
  const miss = L.filter(l => l.prix == null).length; const part = L.reduce((a, l) => a + (l.val || 0), 0);
  // trier les runes : d'abord celles qui pèsent le plus (valeur connue, sinon nombre de runes × poids)
  L.sort((x, y) => (y.val ?? -1) - (x.val ?? -1) || (y.runes * y.pts) - (x.runes * x.pts));
  return { val: miss ? null : part, part, miss, lines: L };
}
// Les 4 stratégies pour un item : d'où il vient (craft ou achat) × ce qu'on en fait (brisage ou revente HDV)
const STRATS = [
  { k: "cb", src: "craft", dest: "brisage", label: "Craft → Brisage" },
  { k: "cv", src: "craft", dest: "revente", label: "Craft → Revente HDV" },
  { k: "ab", src: "achat", dest: "brisage", label: "Achat → Brisage" },
  { k: "av", src: "achat", dest: "revente", label: "Achat → Revente HDV" }
];
const stratOf = (src, dest) => STRATS.find(x => x.src === (src || "craft") && x.dest === (dest || "brisage"));
function statsOf(s, M = S) {
  const { cost, miss } = costOf(s, M); const est = estBrk(s, M); const t = taxe(M);
  const manual = +s.brk || 0; const gross = manual > 0 ? manual : (est.val || 0);
  const brk = gross * (1 - t); const src = manual > 0 ? "manuel" : est.val ? "estimé" : null;
  const pa = +s.pa || 0, pv = +s.pv || 0, pvNet = pv * (1 - t);
  const IN = { craft: !miss && cost > 0 ? cost : null, achat: pa > 0 ? pa : null };
  const OUT = { brisage: brk > 0 ? brk : null, revente: pv > 0 ? pvNet : null };
  const opts = STRATS.map(o => {
    const i = IN[o.src], x = OUT[o.dest], ok = i != null && x != null;
    return { ...o, in: i, out: x, ok, benef: ok ? x - i : null, roi: ok ? (x - i) / i : null };
  });
  const best = opts.filter(o => o.ok).sort((p, q) => q.benef - p.benef)[0] || null;
  return { cost, miss, brk, gross, src, est, pa, pv, pvNet, opts, best, ok: !!best, benef: best ? best.benef : null, roi: best ? best.roi : null };
}
const pillCls = r => r == null ? "p-na" : r < 0 ? "p-neg" : r >= 1.5 ? "p-great" : r >= .6 ? "p-ok" : "p-low";
const pillTxt = r => (r >= 0 ? "+" : "") + Math.round(r * 100) + " %";
// Une série est « terminée » quand ses kamas sont revenus (Vendu, montant encaissé).
// Des runes brisées mais pas vendues restent « en cours » : leur valeur estimée est un gain latent, pas un bénéfice.
function seriesActs(e, attr) {
  if (isDone(e)) return "";
  const rev = stratOf(e.src, e.dest).dest === "revente", b = (k, t, tip) => `<button class="quick own-only" ${attr}="${k}" data-jid="${e._id}" type="button"${tip ? ` title="${tip}"` : ""}>${t}</button>`;
  if (!rev && !(+e.runes > 0)) return b("brise", "Brisé", "Raccourci : B");
  return b("mev", (+e.lv > 0 ? "Baisser le prix" : "Mettre en vente"), "Chaque mise en vente ou baisse de prix repaie la taxe HDV") + b("vendu", "Vendu…", "Raccourci : V");
}
function seriesStep(e) {
  const rev = stratOf(e.src, e.dest).dest === "revente", q = vendusQ(e), n = e.qte || 1;
  if (isDone(e)) return ["s-done", "Vendu"];
  if (rev && q > 0) return ["s-brk", `${q}/${n} vendu${q > 1 ? "s" : ""}`];
  if (!rev && (e.ventes || []).length) return ["s-brk", "Runes en partie vendues"];
  if (+e.lv > 0) return ["s-brk", "En vente"];
  return +e.runes > 0 ? ["s-brk", "Brisé, runes à vendre"] : rev ? ["s-run", "Pas encore en vente"] : ["s-run", "À briser"];
}
// Une série est terminée quand tout est vendu (e.fini). Anciennes séries : dès qu'un montant encaissé est saisi.
function isDone(e) { return e.fini === true || (e.fini === undefined && !e.ventes && +e.encaisse > 0); }
function realize(e) { return isDone(e) ? { date: e.vente || e.brisage || e.achat, ventes: +e.encaisse || 0 } : null; }
// coût total = achat ou craft + runes ajoutées en forgemagie + taxes de mise en vente payées (chaque remise en vente repaie la taxe)
function coutT(e) { return (+e.cout || 0) + (+e.fm || 0) + (+e.frais || 0); }
const vendusQ = e => (e.ventes || []).reduce((a, v) => a + (+v.q || 0), 0);
function latent(e, M = S) { return !isDone(e) && +e.runes > 0 ? Math.round(+e.runes * (1 - taxe(M))) : null; }
function byItem(list) {
  const by = new Map();
  for (const e of list) {
    const R = realize(e); if (!R) continue;
    const o = by.get(e.nom) || { k: e.nom, item: e.item, n: 0, inv: 0, rn: 0, rows: [] };
    o.n++; o.inv += coutT(e); o.rn += R.ventes; o.rows.push({ d: R.date, roi: coutT(e) > 0 ? (R.ventes - coutT(e)) / coutT(e) : 0 }); by.set(e.nom, o);
  }
  return [...by.values()].map(o => ({ ...o, roi: o.inv ? (o.rn - o.inv) / o.inv : null })).sort((a, b) => (b.roi ?? -9) - (a.roi ?? -9));
}

// ---------------------------------------------------------------- Firebase
let fb = null, auth = null, db = null; const unsubs = [];
function configOk() { const c = window.FIREBASE_CONFIG; return c && c.apiKey && !/A_REMPLIR/.test(JSON.stringify(c)); }
function show(id) { ["screen-setup", "screen-login", "screen-onboard", "app"].forEach(x => $("#" + x).hidden = x !== id); }

function boot() {
  if (!window.firebase || !configOk()) { show("screen-setup"); return; }
  fb = firebase.initializeApp(window.FIREBASE_CONFIG);
  auth = firebase.auth(); db = firebase.firestore();
  try { db.enablePersistence({ synchronizeTabs: true }).catch(() => { }); } catch (e) { }
  auth.getRedirectResult().catch(e => loginError(e));
  auth.onAuthStateChanged(async u => {
    unsubs.splice(0).forEach(f => f()); MEMBERS.clear();
    if (!u) { ME = null; show("screen-login"); return; }
    ME = u.uid;
    try {
      const snap = await db.doc(`profiles/${ME}`).get();
      if (!snap.exists) { $("#oPseudo").value = (u.displayName || "").split(" ")[0].slice(0, 24); show("screen-onboard"); return; }
      startApp(snap.data());
    } catch (e) { console.error(e); show("screen-login"); loginError(e); }
  });
}
function loginError(e) {
  if (!e || e.code === "auth/popup-closed-by-user" || e.code === "auth/cancelled-popup-request") return;
  const msg = {
    "auth/unauthorized-domain": "Ce site n'est pas autorisé dans Firebase. Ajoute son adresse dans Authentication > Paramètres > Domaines autorisés.",
    "auth/operation-not-allowed": "La connexion Google n'est pas activée dans Firebase (Authentication > Méthode de connexion).",
    "permission-denied": "Accès refusé par les règles Firestore. Vérifie que les règles du README sont publiées."
  }[e.code] || ("Connexion impossible : " + (e.message || e.code));
  const el = $("#loginErr"); el.textContent = msg; el.hidden = false;
}
$("#btnLogin").addEventListener("click", async () => {
  $("#loginErr").hidden = true;
  const prov = new firebase.auth.GoogleAuthProvider();
  try { await auth.signInWithPopup(prov); }
  catch (e) { if (e.code === "auth/popup-blocked") auth.signInWithRedirect(prov); else loginError(e); }
});
$("#btnLogout").addEventListener("click", () => auth.signOut());
$("#btnLogout2").addEventListener("click", () => auth.signOut());
$("#fOnboard").addEventListener("submit", async e => {
  e.preventDefault(); const err = $("#onbErr"); err.hidden = true;
  const pseudo = $("#oPseudo").value.trim(), serveur = $("#oServeur").value.trim(), code = $("#oCode").value.trim();
  if (!pseudo) { err.textContent = "Choisis un pseudo."; err.hidden = false; return; }
  if (!code) { err.textContent = "Saisis le code du groupe."; err.hidden = false; return; }
  const p = { pseudo, serveur, code, createdAt: firebase.firestore.FieldValue.serverTimestamp() };
  try { await db.doc(`profiles/${ME}`).set(p); startApp({ ...p, createdAt: { seconds: Date.now() / 1000 } }); }
  catch (x) { err.textContent = x.code === "permission-denied" ? "Code du groupe incorrect. Demande-le à la personne qui t'a invité." : "Impossible de créer le profil : " + (x.message || x.code); err.hidden = false; }
});

function startApp(profile) {
  MYPROFILE = profile; show("app");
  member(ME).p = profile;
  VIEW = ME; S = member(ME);
  $("#meName").textContent = profile.pseudo; $("#meAv").textContent = initials(profile.pseudo);
  // tous les membres du groupe
  unsubs.push(db.collection("profiles").onSnapshot(snap => {
    const seen = new Set();
    snap.docs.forEach(d => { seen.add(d.id); const m = member(d.id); const first = !m.p.pseudo, wasPriv = !!m.p.prive; m.p = d.data();
      if (d.id === ME) MYPROFILE = { ...MYPROFILE, ...m.p };
      if (first || !m.subscribed) subscribeMember(d.id);
      else if (d.id !== ME && wasPriv !== !!m.p.prive) subPrivate(d.id);   // un membre a changé sa visibilité
      if (isHidden(d.id)) { m.suivi = []; m.journal = []; m.bris = []; }
    });
    if (isHidden(VIEW)) setView(ME);
    for (const uid of [...MEMBERS.keys()]) if (!seen.has(uid) && uid !== ME) MEMBERS.delete(uid);
    if (!MEMBERS.has(VIEW)) setView(ME);
    $("#meAv").style.background = colorOf(ME);
    renderHeader(); liveRender();
  }, e => { console.error(e); toast("Lecture du groupe impossible : vérifie les règles Firestore"); }));
  subscribeMember(ME);
  loadRecipes();
}
function subscribeMember(uid) {
  const m = member(uid); if (m.subscribed) return; m.subscribed = true;
  const base = db.doc(`profiles/${uid}`);
  unsubs.push(base.collection("data").doc("prix").onSnapshot(snap => {
    const d = snap.data() || {};
    const nx = { prix: { ...(d.p || {}) }, maj: { ...(d.m || {}) }, ph: phFromDb(d.ph), rp: { ...(d.rp || {}) }, rm: { ...(d.rm || {}) }, rpt: { ...(d.rpt || {}) }, rec: { ...(d.r || {}) }, xp: { ...(d.xp || {}) }, xw: { ...(d.xw || {}) }, xws: d.xws || "", pl: [...(d.pl || [])], cfg: { taxe: 2, recolte: "hdv", ...(d.cfg || {}) } };
    if (uid === ME) for (const k of pendingPrix) {           // garder les saisies pas encore enregistrées
      const [f, id] = k.split(":");
      if (f === "cfg") { nx.cfg = { ...m.cfg }; continue; }
      if (f === "pl") { nx.pl = [...m.pl]; continue; }
      if (f === "xw") { nx.xw = { ...m.xw }; nx.xws = m.xws; continue; }
      if (f === "prix") { if (m.ph?.[id]) nx.ph[id] = m.ph[id]; else delete nx.ph[id]; }
      const date = f === "prix" ? "maj" : f === "rp" ? "rm" : null;
      if (m[f][id] != null && m[f][id] !== false && m[f][id] !== 0) nx[f][id] = m[f][id]; else delete nx[f][id];
      if (date) nx[date][id] = m[date][id];
    }
    Object.assign(m, nx); m.loaded = true; liveRender();
  }, onErr));
  if (uid === ME) unsubs.push(base.collection("data").doc("panier").onSnapshot(snap => {
    let items = (snap.data() || {}).items || [];
    // reprise d'un panier gardé dans le navigateur (ancienne version)
    if (!snap.exists) { try { const old = JSON.parse(lsGet("cart-" + ME) || "[]"); if (old.length) { items = old; base.collection("data").doc("panier").set({ items }).catch(fail); } } catch (e) { } }
    lsSet("cart-" + ME, ""); m.cart = items.map(x => ({ ...x })); if (tab === "home" && D && VIEW) renderHome(); if (D && VIEW && $("#cPrevN")) { $("#cPrevN").textContent = items.length; if (tab === "prev") renderPrev(); }
  }, onErr));
  subPrivate(uid);
}
// Profil privé : les autres membres ne lisent plus ses items suivis ni ses séries (ses prix restent partagés pour les prix du groupe)
const isHidden = uid => uid !== ME && !!MEMBERS.get(uid)?.p?.prive;
function subPrivate(uid) {
  const m = member(uid), base = db.doc(`profiles/${uid}`);
  (m.unsubP || []).forEach(f => f()); m.unsubP = []; m.legacy = false;
  if (isHidden(uid)) { m.suivi = []; m.journal = []; m.bris = []; return; }
  const errP = e => { if (e.code === "permission-denied" && uid !== ME) { m.suivi = []; m.journal = []; liveRender(); return; } onErr(e); };
  m.unsubP.push(base.collection("data").doc("suivi").onSnapshot(snap => {
    if (uid === ME && timers.suivi) return; // modification locale en attente d'enregistrement
    if (isHidden(uid)) return;
    const d = snap.data() || {}; m.suivi = (d.items || []).map(x => ({ ...x })); liveRender();
  }, errP));
  m.unsubP.push(base.collection("data").doc("brisages").onSnapshot(snap => {
    if (isHidden(uid)) return;
    m.bris = ((snap.data() || {}).items || []).map(x => ({ ...x })); m.brisLoaded = true; liveRender();
  }, errP));
  // Journal : un seul document par membre (data/journal) au lieu d'un document par série.
  // À 10 joueurs, relire chaque série de chaque membre à chaque ouverture dépassait le quota gratuit de Firebase en ~3 mois.
  m.unsubP.push(base.collection("data").doc("journal").onSnapshot(async snap => {
    if (uid === ME && timers.journal) return; // modification locale en attente d'enregistrement
    if (isHidden(uid)) return;
    if (!snap.exists) {
      // ancienne version : séries rangées une par une ; lecture unique, puis conversion par le propriétaire
      if (m.legacy) return; m.legacy = true;
      try {
        const old = await base.collection("journal").get(); const items = old.docs.map(d => ({ _id: d.id, ...d.data() }));
        m.journal = items; if (uid === ME && items.length) base.collection("data").doc("journal").set({ items }).catch(fail);
      } catch (e) { onErr(e); }
      liveRender(); return;
    }
    m.journal = ((snap.data() || {}).items || []).map(x => ({ ...x })); liveRender();
  }, errP));
}
function onErr(e) { console.error(e); showError(e.code === "permission-denied" ? "Lecture refusée par Firebase : vérifie que les règles Firestore sont bien publiées." : "Lecture impossible : " + (e.code || e.message)); }
function fail(e) {
  console.error(e);
  const msg = e?.code === "permission-denied" ? "Enregistrement refusé par Firebase : vérifie que les règles Firestore sont bien publiées."
    : e?.code === "not-found" ? "La base Firestore n'existe pas encore : crée-la dans la console Firebase."
    : "Enregistrement impossible : " + (e?.code || e?.message || "erreur inconnue");
  showError(msg);
}
function showError(msg) {
  let b = $("#errBar");
  if (!b) { b = document.createElement("div"); b.id = "errBar"; b.className = "err"; b.setAttribute("role", "alert"); b.style.cssText = "display:flex;gap:10px;justify-content:space-between;align-items:center"; $(".content").prepend(b); }
  b.innerHTML = `<span>${esc(msg)}</span><button class="ghost x" type="button" aria-label="Fermer">×</button>`;
  b.querySelector("button").onclick = () => b.remove();
}
// Historique des prix : listes [[date, prix]] dans l'outil, objets { date: prix } dans Firebase,
// car Firestore refuse un tableau dans un tableau (et rejetait alors TOUT l'enregistrement des prix).
function phToDb(ph) { return Object.fromEntries(Object.entries(ph || {}).map(([id, h]) => [id, Object.fromEntries(h)])); }
function phFromDb(ph) { return Object.fromEntries(Object.entries(ph || {}).map(([id, h]) => [id, Object.entries(h || {}).sort((a, b) => a[0] < b[0] ? -1 : 1)])); }
// Écriture : Firestore signale les données invalides par une erreur immédiate, que .catch() seul ne voit pas
function put(name, data) { try { db.doc(`profiles/${ME}/data/${name}`).set(data).catch(fail); return true; } catch (e) { fail(e); return false; } }
const Store = {
  savePrix() {
    if (!isMe()) return; timers.prix = null;
    if (!S.loaded) { later("prix", () => Store.savePrix()); return; } // prix pas encore lus : ne pas les écraser
    if (put("prix", { p: { ...S.prix }, m: { ...S.maj }, ph: phToDb(S.ph), rp: { ...S.rp }, rm: { ...S.rm }, rpt: { ...S.rpt }, r: { ...S.rec }, xp: { ...S.xp }, xw: { ...S.xw }, xws: S.xws || "", pl: [...S.pl], cfg: { ...S.cfg } })) pendingPrix.clear();
  },
  saveSuivi() { if (!isMe()) return; timers.suivi = null; put("suivi", { items: S.suivi.map(x => ({ ...x })) }); },
  saveJournal() {
    if (!isMe()) return; timers.journal = null;
    const items = member(ME).journal.map(({ ...x }) => x), size = JSON.stringify(items).length;
    if (size > 900000) showError("Ton journal approche la taille maximale d'un document Firebase (1 Mo) : exporte une sauvegarde et préviens-moi pour l'archiver.");
    put("journal", { items });
  },
  saveBris() { return put("brisages", { items: member(ME).bris.map(x => ({ ...x })) }); },
  addJr(e) { if (!isMe()) return; member(ME).journal.push({ _id: db.collection("x").doc().id, ...e }); journalLater(); render(); },
  updJr(id, patch) { if (!isMe()) return; const e = member(ME).journal.find(j => j._id === id); if (!e) return; Object.assign(e, patch); journalLater(); },
  delJr(id) { if (!isMe()) return; const m = member(ME); m.journal = m.journal.filter(j => j._id !== id); if (S === m) S.journal = m.journal; journalLater(); render(); }
};
// page fermée ou mise en arrière-plan juste après une saisie : enregistrer tout de suite ce qui attend
function flushSaves() { if (!ME || !isMe()) return; for (const [k, f] of [["prix", "savePrix"], ["suivi", "saveSuivi"], ["journal", "saveJournal"]]) if (timers[k]) { clearTimeout(timers[k]); Store[f](); } }
window.addEventListener("pagehide", flushSaves);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushSaves(); });
function journalLater() { clearTimeout(timers.journal); timers.journal = setTimeout(() => Store.saveJournal(), 500); }
function saveSuiviLater() { clearTimeout(timers.suivi); timers.suivi = setTimeout(() => Store.saveSuivi(), 600); }

function loadRecipes() {
  if (D) { afterLoad(); return; }
  fetch("data/recettes.json").then(r => r.json()).then(d => {
    d.items = d.items.map(([id, n, l, t, j, ing]) => ({ id, n, l, t, j, ing, nn: norm(n) }));
    D = d; d.items.forEach(it => { it.nt = it.nn + " " + norm(d.types[it.t] || ""); ITEMS.set(it.id, it); });
    fetch("data/xp-table.json").then(r => r.json()).then(x => { D.xptable = x; if (tab === "pet") render(); }).catch(() => { });
    afterLoad();
  }).catch(() => { $("#loading").textContent = "Impossible de charger data/recettes.json. Ouvre l'outil depuis GitHub Pages ou un petit serveur local (voir le README)."; });
}
function afterLoad() { $("#loading").hidden = true; setTab(tab); }

// ---------------------------------------------------------------- navigation
function setView(uid) {
  VIEW = uid; S = member(uid); open.clear(); demoOn = true;
  renderHeader(); render();
}
function weekBen(m) {
  const from = GR.semaine.start(new Date()); let b = 0;
  for (const e of m.journal) { const R = realize(e); const d = R && pD(R.date); if (d && d >= from) b += R.ventes - (coutT(e)); }
  return b;
}
function renderHeader() {
  $("#members").innerHTML = membersSorted().map(([uid, m]) => { const b = weekBen(m);
    if (isHidden(uid)) return `<button class="mem locked" type="button" data-view="${uid}" title="${esc(m.p.pseudo)} a rendu son profil privé"><span class="avatar sm" style="background:${colorOf(uid)}">${esc(initials(m.p.pseudo))}</span><span class="nm">${esc(m.p.pseudo)}</span><span class="v">privé</span></button>`;
    return `<button class="mem" type="button" data-view="${uid}" aria-current="${uid === VIEW}"><span class="avatar sm" style="background:${colorOf(uid)}">${esc(initials(m.p.pseudo))}</span><span class="nm">${esc(m.p.pseudo)}${uid === ME ? " (moi)" : ""}</span><span class="v ${b > 0 ? "up" : b < 0 ? "dn" : ""}">${b ? (b > 0 ? "+" : "") + kfmt(b) : "–"}</span></button>`; }).join("");
  $("#meSrv").textContent = MYPROFILE?.serveur || "";
  const priv = !!MYPROFILE?.prive; $("#privLab").textContent = priv ? "Privé" : "Visible"; $("#btnPriv").classList.toggle("on", priv);
  $("#btnPriv").title = priv ? "Ton profil est privé : le groupe ne voit ni tes séries ni tes bilans. Clique pour le rendre visible." : "Ton profil est visible par le groupe. Clique pour le rendre privé.";
  $("#roName").textContent = S.p?.pseudo || "";
  renderPTabs();
  document.body.classList.toggle("ro", ro());
  $("#cGrp").textContent = membersSorted().length;
}
$("#members").addEventListener("click", e => { const b = e.target.closest("[data-view]"); if (!b) return; if (isHidden(b.dataset.view)) { toast("Ce profil est privé"); return; } setView(b.dataset.view); });
$("#btnBackMe").addEventListener("click", () => setView(ME));
// onglets de profils (Mes crafts, Résultats) : passer de moi à un copain en un clic
const PT_TABS = ["hist", "dash", "bris"];
function renderPTabs() {
  const on = PT_TABS.includes(tab) && membersSorted().length > 1;
  $("#pTabs").hidden = !on; $("#roBanner").hidden = isMe() || on;
  const grpOn = tab === "hist" && histGrp;
  if (grpOn) { $("#pageTitle").textContent = "Crafts du groupe"; $("#pageSub").textContent = "Qui vend quoi, et pour combien"; $("#roBanner").hidden = true; }
  else if (PT_TABS.includes(tab)) { const nm = S.p?.pseudo || "?", t = TITLES[tab]; $("#pageTitle").textContent = isMe() ? t[0] : `${{ hist: "Crafts", bris: "Brisages" }[tab] || "Résultats"} de ${nm}`; $("#pageSub").textContent = isMe() ? t[1] : `Profil de ${nm}, en lecture seule`; }
  if (!on) return;
  const L = membersSorted().sort(([a], [b]) => (b === ME) - (a === ME));
  $("#pTabs").innerHTML = L.map(([uid, m]) => { const lock = isHidden(uid);
    return `<button type="button" role="tab" class="ptab${lock ? " locked" : ""}" data-pview="${uid}" aria-selected="${!grpOn && uid === VIEW}" ${lock ? `title="${esc(m.p.pseudo)} a rendu son profil privé"` : ""}><span class="avatar sm" style="background:${colorOf(uid)}">${esc(initials(m.p.pseudo))}</span>${uid === ME ? "Moi" : esc(m.p.pseudo)}${lock ? " · privé" : ""}</button>`; }).join("") + (tab === "hist" ? `<button type="button" role="tab" class="ptab" data-pview="__grp" aria-selected="${grpOn}"><span class="avatar sm grp-av">${membersSorted().length}</span>Tout le groupe</button>` : "");
}
$("#pTabs").addEventListener("click", e => { const b = e.target.closest("[data-pview]"); if (!b) return;
  if (b.dataset.pview === "__grp") { histGrp = true; lsSet("histGrp", "1"); setView(ME); return; }
  histGrp = false; lsSet("histGrp", "0"); if (isHidden(b.dataset.pview)) { toast("Ce profil est privé"); return; } setView(b.dataset.pview); });
const TITLES = {
  calc: ["Calculer un craft", "L'item → les prix en HDV → combien j'en crafte et ce que je gagne"],
  hist: ["Mes crafts", "Tout ce que tu as crafté, avec la date"],
  bris: ["Brisages", "Le coût, le taux, les runes obtenues → est-ce que ça valait le coup"],
  prev: ["Prévision", "Plusieurs items à crafter → toutes les ressources à acheter"],
  home: ["Mes kamas", "Ce que j'engage, où je le place, ce que je gagne"],
  dash: ["Résultats", "Ce que tu as vraiment gagné : par jour, semaine, mois, année"],
  grp: ["Le groupe", "Bilans et classement des membres"],
  pet: ["Familiers", "Monter un familier au meilleur prix"],
  cat: ["Catalogue", "Tout ce qui se fabrique dans Dofus 3 : cherche, filtre, puis suis un item ou mets-le au panier"],
  crafts: ["Opportunités", "Quoi crafter ou acheter, et quoi en faire, pour gagner le plus"],
  res: ["Prix du marché", "Tous tes prix au même endroit"],
  jr: ["Mes séries", "Ce que tu as lancé, de l'achat jusqu'à la vente"]
};
function setTab(t) {
  if (t !== tab && t === "res") missDirty();
  tab = t; lsSet("tab", t);
  $("#pageTitle").textContent = TITLES[t][0]; $("#pageSub").textContent = TITLES[t][1];
  if (typeof renderPTabs === "function" && $("#pTabs")) setTimeout(renderPTabs);
  document.querySelectorAll("nav [data-tab]").forEach(x => x.setAttribute("aria-selected", x.dataset.tab === t));
  if (t === "jr") t = tab = "hist"; // « Mes séries » est fusionné dans « Mes crafts »
  ["calc", "prev", "hist", "bris", "home", "dash", "grp", "cat", "crafts", "res", "jr", "pet"].forEach(x => $("#v-" + x).hidden = x !== t);
  if (!["calc", "hist", "bris"].includes(t)) navMore(true);
  if (t === "dash") lsSet("lastDash", today());
  render();
}
document.querySelector("nav").addEventListener("click", e => { const b = e.target.closest("[data-tab]"); if (b) setTab(b.dataset.tab); });
// menu « Plus » : les onglets moins utilisés, repliés par défaut
function navMore(open) { $("#navSub").hidden = !open; $("#navMore").setAttribute("aria-expanded", open); lsSet("navMore", open ? "1" : "0"); }
navMore(lsGet("navMore") === "1");
$("#navMore").addEventListener("click", () => navMore($("#navSub").hidden));

// ---------------------------------------------------------------- rendu
function render() {
  if (!D || !VIEW) return;
  liveWait = false;
  renderHeader();
  $("#cCrafts").textContent = S.suivi.length;
  const nMiss = neededRes().filter(([rid]) => priceInfo(rid).v == null).length + neededRunes().filter(([a]) => runePriceInfo(a).v == null).length;
  if ($("#cRes")) $("#cRes").textContent = nMiss || "✓"; if ($("#cRes")) $("#cRes").title = nMiss ? `${nMiss} prix à compléter` : "Tous les prix sont renseignés";
  const nRun = S.journal.filter(e => !isDone(e)).length;
  $("#cHistN").textContent = nRun; $("#cHistN").title = `${nRun} en cours (pas encore vendu${nRun > 1 ? "s" : ""})`;
  if (tab === "home") renderHome();
  if (tab === "calc") renderCalc();
  if (tab === "hist") renderCalcHist();
  if (tab === "prev") renderPrev();
  if (tab === "bris") renderBris();
  if ($("#cPrevN")) $("#cPrevN").textContent = isMe() ? cartGet().filter(l => ITEMS.has(l.id)).length : 0;
  if (tab === "pet") renderPet();
  if (tab === "dash") renderDash();
  if (tab === "grp") renderGroup();
  if (tab === "crafts") renderCrafts();
  if (tab === "cat") renderCat();
  if (tab === "res") renderRes();
  if (tab === "jr") renderJr();
  applyRO();
}
function applyRO() {
  const r = ro();
  document.querySelectorAll("#v-crafts input, #v-crafts select, #v-res input, #v-res select, #v-jr input, #v-jr select, #v-pet tbody input").forEach(x => { if (!x.classList.contains("keep")) x.disabled = r; });
  document.querySelectorAll("#v-crafts .x, #v-jr .x, [data-rreset]").forEach(x => x.hidden = r);
}
// Case en cours de frappe : tant qu'on n'en est pas sorti, on ne la redessine pas et on ne resélectionne pas son contenu
let typing = null, liveWait = false;
document.addEventListener("input", e => { if (e.target.matches?.("input")) typing = e.target; }, true);
document.addEventListener("focusout", e => {
  if (document.activeElement === e.target) return;       // simple changement de fenêtre (retour au jeu) : la saisie continue au retour
  if (typing === e.target) typing = null;
  if (liveWait) deferRender();
});
const isTyping = () => !!typing && typing.isConnected && document.activeElement === typing;
// rendu demandé par Firebase (enregistrement terminé, prix d'un copain…) : attend la fin de la saisie en cours
function liveRender() { if (isTyping()) liveWait = true; else render(); }
function keepFocus(fn) {
  const a = document.activeElement, id = a?.id, busy = isTyping(), v = a?.value, ss = a?.selectionStart, se = a?.selectionEnd; fn();
  if (!id) return; const el = document.getElementById(id); if (!el || el === a) return;
  if (busy) { typing = el; if (el.type !== "number") el.value = v; }
  el.focus(); try { if (ss != null && el.type !== "number") el.setSelectionRange(ss, se); } catch (e) { }
}

// ----- tri par colonne : clic sur un en-tête (un 2e clic inverse) ; les valeurs vides restent en bas
const SORTS = (() => { try { return JSON.parse(lsGet("sorts") || "{}"); } catch (e) { return {}; } })();
const SORT_DEF = { cat: ["lvl", -1], pet: ["per", 1], opp: ["benef", -1], res: ["auto", 1], runes: ["auto", 1] }; // auto : prix manquants d'abord, puis par nom
function sortCmp(t, get) {
  const [k, d] = SORTS[t] || SORT_DEF[t]; const g = get[k] || (() => null);
  return (a, b) => {
    const x = g(a), y = g(b), nx = x == null || x === "" || Number.isNaN(x), ny = y == null || y === "" || Number.isNaN(y);
    if (nx || ny) return nx === ny ? 0 : nx ? 1 : -1;
    return (typeof x === "string" ? x.localeCompare(y, "fr") : x - y) * d;
  };
}
function markSort(t) {
  const [k, d] = SORTS[t] || SORT_DEF[t];
  document.querySelectorAll(`th[data-st="${t}"]`).forEach(th => { const on = th.dataset.sk === k; th.classList.toggle("on", on); th.setAttribute("aria-sort", on ? (d > 0 ? "ascending" : "descending") : "none"); th.dataset.dir = on ? (d > 0 ? "▲" : "▼") : ""; });
}
document.addEventListener("click", e => {
  const th = e.target.closest("th[data-st]"); if (!th) return;
  const t = th.dataset.st, k = th.dataset.sk, cur = SORTS[t] || SORT_DEF[t];
  const textCol = ["name", "strat", "used"].includes(k);
  SORTS[t] = [k, cur[0] === k ? -cur[1] : (textCol ? 1 : (k === "per" || k === "cost" || k === "in" || k === "price" || k === "qty" ? 1 : -1))];
  lsSet("sorts", JSON.stringify(SORTS)); Object.keys(frozen).forEach(x => delete frozen[x]); render();
});

// ----- ordre des lignes figé pendant la saisie (sinon Tab sauterait de ligne en ligne au gré du tri)
const frozen = {};
function stableOrder(key, rows, idOf, cmp) {
  const editing = document.activeElement && document.activeElement.closest?.(`[data-freeze="${key}"]`) && document.activeElement.matches("input,select");
  if (editing && frozen[key]) {
    const pos = new Map(frozen[key].map((id, i) => [id, i]));
    rows.sort((a, b) => (pos.get(idOf(a)) ?? 1e9) - (pos.get(idOf(b)) ?? 1e9));
  } else rows.sort(cmp);
  frozen[key] = rows.map(idOf);
  return rows;
}

// ----- cases de prix : mon prix, prix du groupe (gris, à confirmer), récolte, ou manquant (orange)
const phCls = (pi, own) => own > 0 ? "" : pi.src === "groupe" ? "grp" : pi.src === "récolte" ? "" : "miss";
const phTxt = pi => pi.src === "groupe" ? fmt(pi.v) : pi.src === "récolte" ? "0 (récoltée)" : "prix";
const phTitle = pi => pi.src === "groupe" ? `Prix proposé par le groupe : médiane de ${pi.n || "plusieurs"} membre(s) de ton serveur, saisi(s) ces ${GROUP_DAYS} derniers jours. Tape ton propre prix pour le remplacer.` : pi.src === "moi" ? "Ton prix" : "";

// ----- Opportunités
const VERB = { craft: "Crafter", achat: "Acheter", brisage: "briser", revente: "revendre" };
const stratTxt = o => `${VERB[o.src]} puis ${VERB[o.dest]}`;
// Fiabilité de l'estimation (3 = tes prix récents et un brisage connu, 1 = beaucoup d'incertitude)
function reliability(s, st, M = S) {
  if (!st.best) return { score: 0, why: [] };
  const why = new Set(); let pen = 0; const b = st.best;
  const age = (d, label) => { const a = ageDays(d); if (a > 14) { why.add(`${label} de plus de 14 jours`); pen += 2; } else if (a > 7) { why.add(`${label} de plus de 7 jours`); pen += 1; } };
  if (b.src === "craft") for (const [rid] of recipeOf(s)) { const pi = priceInfo(rid, M); if (pi.src === "groupe") why.add("prix de ressources du groupe"); else if (pi.src === "moi") age(M.maj[rid], "prix de ressources"); }
  if (b.src === "achat") age(s.ma, "prix d'achat");
  if (b.dest === "revente") age(s.mv, "prix de revente");
  if (b.dest === "brisage") {
    if (!(+s.brk > 0)) why.add("brisage estimé par formule");
    for (const l of st.est.lines) { const pi = runePriceInfo(l.a, M); if (pi.src === "groupe") why.add("prix de runes du groupe"); else if (pi.src === "moi") age(M.rm[l.a], "prix de runes"); }
  }
  if ([...why].some(w => w.includes("groupe"))) pen += 1;
  if (why.has("brisage estimé par formule")) pen += 1;
  const score = pen === 0 ? 3 : pen <= 1 ? 2 : 1;
  return { score, why: [...why] };
}
const dots = r => r.score ? `<span class="dots d${r.score}" title="${r.why.length ? "À vérifier : " + esc(r.why.join(", ")) : "Tes prix, récents"}">${"●".repeat(r.score)}${"○".repeat(3 - r.score)}</span>` : "";
function missingFor(s, st) {
  // ce qu'il manque pour avoir au moins une option chiffrée
  const out = [];
  if (st.miss) out.push({ seg: "res", txt: `${st.miss} prix de ressource${st.miss > 1 ? "s" : ""}` });
  if (!st.brk && !(+s.pv > 0)) out.push(st.est.none ? { seg: "items", txt: "valeur de brisage ou de revente" } : st.est.needCoef ? { seg: "items", txt: "coefficient de brisage" } : { seg: "runes", txt: `${st.est.miss} prix de rune${st.est.miss > 1 ? "s" : ""}` });
  return out;
}
function realOf(itemId, M = S) {
  const L = M.journal.filter(e => e.item === itemId && realize(e)); if (!L.length) return null;
  const inv = L.reduce((a, e) => a + (coutT(e)), 0), rn = L.reduce((a, e) => a + realize(e).ventes, 0);
  return { n: L.length, roi: inv ? (rn - inv) / inv : null, ben: rn - inv };
}
function renderStart() {
  const st = S.suivi.map(s => statsOf(s)), hasItem = S.suivi.length > 0, hasPrice = st.some(x => x.best), hasSerie = S.journal.length > 0;
  const el = $("#startCard"); el.hidden = true;
  const step = (ok, n, t, d) => `<li class="${ok ? "ok" : ""}"><span class="n">${ok ? "✓" : n}</span><span><b>${t}</b><small>${d}</small></span></li>`;
  $("#startSteps").innerHTML = step(hasItem, 1, "Suis un item", "Tape son nom dans « Mes items », ex. Bottes de la Reine des Voleurs.")
    + step(hasPrice, 2, "Complète ses prix", "Clique le bouton orange « Compléter » : tes prix de ressources, et ceux des runes ou de revente.")
    + step(hasSerie, 3, "Lance une série", "Clique « Lancer », indique combien tu en fais (ex. 5) et valide. Puis Brisé / Vendu dans Mes séries.");
}
function renderCrafts() {
  renderStart();
  const cmp = sortCmp("opp", { name: r => r.it?.n || "", strat: r => r.best ? stratTxt(r.best) : null, in: r => r.best?.in, out: r => r.best?.out, benef: r => r.benef, roi: r => r.roi, rel: r => reliability(r.s, r).score || null });
  markSort("opp");
  const rows = stableOrder("crafts", S.suivi.map(s => ({ s, it: ITEMS.get(s.id), ...statsOf(s) })), r => r.s.id, cmp);
  keepFocus(() => {
    $("#crafts").innerHTML = rows.length ? rows.map(r => {
      const nm = r.it ? r.it.n : "Item retiré du jeu", isOpen = open.has(r.s.id), rel = reliability(r.s, r);
      const miss = missingFor(r.s, r);
      const advice = r.best
        ? `<span class="advice ${r.benef > 0 ? "" : "bad"}"><b>${stratTxt(r.best)}</b>${r.benef <= 0 ? "<small>aucune option rentable</small>" : ""}</span>`
        : `<button class="fix own-only" data-fix="${r.s.id}" data-seg="${miss[0]?.seg || "res"}" type="button" title="Ouvrir les prix à compléter pour cet item">Compléter : ${esc(miss.map(m => m.txt).join(" + "))}</button><span class="note ro-only">prix manquants</span>`;
      let html = `<tr class="item ${isOpen ? "open" : ""} ${r.best && r.benef <= 0 ? "dim" : ""}" data-id="${r.s.id}">
        <td class="l"><div class="iname"><span class="chev">›</span><span>${esc(nm)}<small>${r.it ? `Niv. ${r.it.l} · ${esc(D.types[r.it.t] || "")}` : ""}</small></span></div></td>
        <td class="l">${advice}</td>
        <td class="m">${r.best ? fmt(r.best.in) : "–"}</td>
        <td class="m">${r.best ? fmt(r.best.out) : "–"}</td>
        <td class="m ${r.benef < 0 ? "neg" : r.benef > 0 ? "pos" : ""}"><b>${r.best ? (r.benef > 0 ? "+" : "") + fmt(r.benef) : "–"}</b></td>
        <td>${r.best ? `<span class="pill ${pillCls(r.roi)}">${pillTxt(r.roi)}</span>` : ""}</td>
        <td class="l">${dots(rel)}</td>
        <td class="acts"><button class="ghost own-only" data-serie="${r.s.id}" title="Enregistrer une série : combien, et de quelle façon">Lancer</button><button class="ghost x own-only" data-del="${r.s.id}" title="Ne plus suivre" aria-label="Ne plus suivre ${esc(nm)}">×</button></td></tr>`;
      if (isOpen) html += `<tr class="detail"><td colspan="8">${oppDetail(r, rel)}</td></tr>`;
      return html;
    }).join("") : `<tr><td colspan="8" class="empty">${isMe() ? "Aucun item suivi. Cherche un item ci-dessus pour le suivre (raccourci : /)." : "Ce membre ne suit encore aucun item."}</td></tr>`;
  });
}
function oppDetail(r, rel) {
  const tx = taxe(); const real = realOf(r.s.id);
  const cell = (o, side) => side === "in"
    ? (o.in != null ? fmt(o.in) : `<button class="linkish own-only" data-fix="${r.s.id}" data-seg="${o.src === "achat" ? "items" : "res"}" type="button">${o.src === "achat" ? "prix d'achat ?" : "prix ressources ?"}</button>`)
    : (o.out != null ? fmt(o.out) : `<button class="linkish own-only" data-fix="${r.s.id}" data-seg="${o.dest === "revente" ? "items" : (r.est.none ? "items" : "runes")}" type="button">${o.dest === "revente" ? "prix de revente ?" : "prix des runes ?"}</button>`);
  const rec = recipeOf(r.s);
  return `<div class="opp-detail">
    <section class="dcard d-cmp"><header><span class="dc-t">Les 4 façons de gagner avec cet item</span><span class="note">pour 1 exemplaire · taxe HDV ${Math.round(tx * 1000) / 10} % déduite</span></header>
      <div class="tbl-wrap" style="margin:0;padding:0 14px 6px"><table class="t-cmp"><thead><tr><th class="l">Option</th><th>Tu paies</th><th>Tu récupères</th><th>Bénéfice</th><th>Rendement</th></tr></thead><tbody>
      ${r.opts.map(o => `<tr class="${r.best && r.best.k === o.k ? "is-best" : ""}"><td class="l">${r.best && r.best.k === o.k ? "★ " : ""}${stratTxt(o)}</td><td class="m">${cell(o, "in")}</td><td class="m">${cell(o, "out")}</td>
        <td class="m ${o.benef < 0 ? "neg" : o.benef > 0 ? "pos" : ""}">${o.ok ? fmt(o.benef) : "–"}</td><td>${o.ok ? `<span class="pill ${pillCls(o.roi)}">${pillTxt(o.roi)}</span>` : ""}</td></tr>`).join("")}
      </tbody></table></div></section>
    <div class="detail-grid">
      <section class="dcard d-in"><header><span class="dc-t"><span class="dc-ic">−</span>Craft : la recette</span><span class="dc-v">${r.miss ? (r.cost ? "≥ " + fmt(r.cost) : "?") : fmt(r.cost)}</span></header>
        <ul class="kv">${rec.map(([rid, q]) => { const pi = priceInfo(rid); return `<li><span>${q} × ${esc(D.res[rid] || "Ressource " + rid)}${pi.src === "groupe" ? ' <span class="grp-tag">groupe</span>' : pi.src === "récolte" ? ' <span class="tag">récoltée</span>' : ""}</span><b class="mono">${pi.v != null ? fmt(pi.v * q) : '<span class="miss-t">prix ?</span>'}</b></li>`; }).join("")}</ul>
        ${r.s.r ? `<p class="note" style="padding:0 14px 12px">Recette modifiée à la main. <button class="linkish own-only" data-rreset="${r.s.id}" type="button">Revenir à la recette du jeu</button></p>` : ""}
      </section>
      <section class="dcard d-out"><header><span class="dc-t"><span class="dc-ic">+</span>Brisage : les runes</span><span class="dc-v">${+r.s.brk > 0 ? fmt(r.s.brk) + " (saisi)" : r.est.val ? fmt(r.est.val) : r.est.part ? "≥ " + fmt(r.est.part) : "?"}</span></header>
        ${r.est.lines.length || r.est.needCoef ? `<ul class="kv">${r.est.lines.map(l => `<li><span>${l.runes.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} × rune ${esc(l.nom)}${l.psrc === "groupe" ? ' <span class="grp-tag">groupe</span>' : ""}</span><b class="mono">${l.val != null ? fmt(l.val) : '<span class="miss-t">prix ?</span>'}</b></li>`).join("")}</ul>
        <p class="note" style="padding:0 14px 12px">${r.est.needCoef ? "Saisis le coefficient de brisage affiché en jeu (Prix du marché › Items) pour estimer les runes." : `Au coefficient ${r.s.coef} %, avec le jet moyen de chaque caractéristique.`} ${+r.s.brk > 0 ? "Tu as saisi une valeur de brisage : elle remplace cette estimation." : "Estimation par formule : compare-la à ton premier vrai brisage."}</p>`
        : `<p class="note" style="padding:12px 14px">Pas d'effets connus : saisis sa valeur de brisage dans Prix du marché › Items.</p>`}
      </section>
    </div>
    <div class="opp-foot">
      ${real ? `<span class="hint">Ton réel sur ${real.n} série${real.n > 1 ? "s" : ""} : <b>${pillTxt(real.roi)}</b> (${fmt(real.ben)} de bénéfice)${r.best ? ` · estimé aujourd'hui : ${pillTxt(r.roi)}` : ""}</span>` : ""}
      ${rel.why.length ? `<span class="note">À vérifier : ${esc(rel.why.join(", "))}.</span>` : ""}
      <button class="own-only" data-fix="${r.s.id}" data-seg="items" type="button">Modifier les prix de cet item</button>
    </div>
  </div>`;
}
// ----- Plan optimal : quels crafts faire, et combien, pour le plus gros bénéfice avec un budget donné
// Problème du sac à dos borné : chaque exemplaire est un « objet » (coût, gain). Avec une baisse de coefficient,
// chaque exemplaire supplémentaire du même item rapporte un peu moins, ce que le calcul prend en compte.
function optimizePlan(cands, budget, maxq, drop) {
  const units = [];
  for (const c of cands) for (let k = 0; k < maxq; k++) {
    const gain = c.brk * Math.pow(1 - drop, k) - c.cost; if (gain <= 0) break;
    units.push({ c, cost: c.cost, gain });
  }
  if (!units.length || budget <= 0) return { picks: [], inv: 0, ben: 0 };
  units.sort((x, y) => y.gain / y.cost - x.gain / x.cost); units.splice(3000);
  const step = Math.max(1, Math.ceil(budget / 2000)), W = Math.floor(budget / step);
  const dp = new Float64Array(W + 1), keep = new Uint8Array(units.length * (W + 1));
  units.forEach((u, i) => {
    const w = Math.ceil(u.cost / step); if (w > W) return;
    for (let cap = W; cap >= w; cap--) { const v = dp[cap - w] + u.gain; if (v > dp[cap]) { dp[cap] = v; keep[i * (W + 1) + cap] = 1; } }
  });
  const count = new Map(); let cap = W;
  for (let i = units.length - 1; i >= 0; i--) if (keep[i * (W + 1) + cap]) { const u = units[i]; count.set(u.c, (count.get(u.c) || 0) + 1); cap -= Math.ceil(u.cost / step); }
  const picks = [...count].map(([c, q]) => { let g = 0; for (let k = 0; k < q; k++) g += c.brk * Math.pow(1 - drop, k) - c.cost; return { ...c, q, gain: g }; }).sort((a, b) => b.gain - a.gain);
  return { picks, inv: picks.reduce((a, p) => a + p.q * p.cost, 0), ben: picks.reduce((a, p) => a + p.gain, 0) };
}
function greedyPlan(cands, budget, maxq, drop) {
  let left = budget, ben = 0;
  for (const c of [...cands].sort((a, b) => b.roi - a.roi)) for (let k = 0; k < maxq; k++) {
    const g = c.brk * Math.pow(1 - drop, k) - c.cost; if (g <= 0 || c.cost > left) break; left -= c.cost; ben += g;
  }
  return ben;
}
// ----- Aujourd'hui : le cycle Préparer → Décider → Exécuter → Analyser
function planFor(rows, forced) {
  const budget = forced != null ? forced : Math.max(0, +lsGet("budget") || 0), maxq = Math.max(1, Math.min(50, Math.floor(+(lsGet("maxq") || $("#maxq").value) || 1)));
  const drop = Math.min(50, Math.max(0, +(lsGet("dropPct") || 0))) / 100;
  const cands = rows.filter(r => r.ok && r.benef > 0).map(r => ({ ...r, cost: r.best.in, brk: r.best.out }));
  return { budget, ...optimizePlan(cands, budget, maxq, drop) };
}
function cycleState() {
  const st = S.suivi.map(s => ({ s, it: ITEMS.get(s.id), ...statsOf(s) }));
  const res = neededRes(), runes = neededRunes();
  const miss = res.filter(([rid]) => priceInfo(rid).v == null).length + runes.filter(([a]) => runePriceInfo(a).v == null).length;
  const stale = res.filter(([rid]) => +S.prix[rid] > 0 && ageDays(S.maj[rid]) > 7).length + runes.filter(([a]) => +S.rp[a] > 0 && ageDays(S.rm[a]) > 7).length;
  const plan = planFor(st);
  const open = S.journal.filter(e => !isDone(e));
  const toBreak = open.filter(e => stratOf(e.src, e.dest).dest === "brisage" && !(+e.runes > 0));
  const toSell = open.filter(e => !toBreak.includes(e));
  const launchedToday = S.journal.filter(e => e.achat === today()).length;
  const week = weekBen(S);
  return { st, miss, stale, plan, open, toBreak, toSell, launchedToday, week, hasItems: S.suivi.length > 0 };
}
let homePer = lsGet("homePer") || "mois";
function renderHome() {
  const c = cycleState(), me = isMe();
  // 1. mes kamas
  const cap = Math.max(0, +lsGet("budget") || 0);
  if (document.activeElement !== $("#homeCap")) $("#homeCap").value = cap || "";
  const engaged = c.open.reduce((a, e) => a + (coutT(e)), 0), free = cap; // kamas que j'ai : les séries en cours sont déjà payées
  $("#homeCapKv").innerHTML = `<li><span>Déjà dépensés dans des ventes en cours</span><b class="mono">${fmt(engaged)}</b></li>`;
  // 2. mon panier
  renderCart(free);
  // idées : le plan optimal pour les kamas disponibles (moins ce qui est déjà dans le panier)
  const plan = planFor(c.st, Math.max(0, free - cartTotals().inv));
  $("#ideasSub").textContent = plan.picks.length ? `(+${kfmt(plan.ben)} possibles)` : "";
  $("#homePlan").innerHTML = plan.picks.length ? plan.picks.slice(0, 8).map(p => `<tr><td class="l"><b>${esc(p.it.n)}</b><small class="strat">${stratTxt(p.best)}</small></td><td class="m"><b>${p.q}</b> ex.</td><td class="m">${fmt(p.q * p.cost)}</td><td class="m pos"><b>+${fmt(p.gain)}</b></td>
      <td class="acts">${me ? `<button class="ghost" data-cart-add="${p.it.id}" data-q="${p.q}" data-k="${p.best.k}" type="button">+ panier</button>` : ""}</td></tr>`).join("") + (me ? `<tr><td colspan="5" class="r"><button type="button" class="ghost" id="ideasAll">Tout mettre dans le panier</button></td></tr>` : "")
    : `<tr><td class="empty">${!cap ? "Indique d'abord combien de kamas tu veux engager (étape 1)." : !c.hasItems ? "Ajoute d'abord des items au panier ou dans Opportunités : l'outil cherche parmi eux." : !free ? "Tous tes kamas sont déjà engagés." : "Aucune idée chiffrée avec tes prix actuels."}</td></tr>`;
  $("#homePlanNote").innerHTML = c.miss ? `<button class="linkish" data-goto="res" type="button">Il manque ${c.miss} prix : les compléter</button> pour de meilleures idées.` : "";
  // 3. en cours
  const todo = [...c.open].sort((a, b) => (a.achat || "").localeCompare(b.achat || ""));
  $("#homeTodo").innerHTML = todo.length ? todo.slice(0, 12).map(e => {
    const sg = stratOf(e.src, e.dest), brk = c.toBreak.includes(e), age = ageDays(e.achat);
    return `<tr><td class="l"><b>${e.qte || 1} × ${esc(e.nom)}</b><small class="strat">${stratTxt(sg)} · lancé ${age === 0 ? "aujourd'hui" : age === 1 ? "hier" : `il y a ${age} jours`}${age > 7 ? ' <span class="miss-t">· kamas qui dorment</span>' : ""}</small></td>
      <td class="m">${fmt(coutT(e))}</td>
      <td class="l"><span class="status ${seriesStep(e)[0]}">${seriesStep(e)[1]}</span></td>
      <td class="acts">${me ? seriesActs(e, "data-hquick") : ""}</td></tr>`;
  }).join("") + (todo.length > 12 ? `<tr><td colspan="4" class="note"><button class="linkish" data-goto="hist" type="button">Voir les ${todo.length} séries</button></td></tr>` : "")
    : `<tr><td class="empty">Rien en cours. Clique « Lancer » sur une ligne de l'étape 2.</td></tr>`;
  // 4. ligne d'arrivée
  document.querySelectorAll("#homePer [data-hp]").forEach(b => b.setAttribute("aria-pressed", b.dataset.hp === homePer));
  const from = homePer === "tout" ? null : GR[homePer].start(new Date());
  let inv = 0, back = 0, n = 0;
  for (const e of S.journal) { const R = realize(e); if (!R) continue; const d = pD(R.date); if (from && !(d && d >= from)) continue; inv += coutT(e); back += R.ventes; n++; }
  const ben = back - inv, lat = { n: 0, g: 0 };
  for (const e of S.journal) { const v = latent(e); if (v != null) { lat.n++; lat.g += v - (coutT(e)); } }
  $("#homeBen").textContent = (ben > 0 ? "+" : "") + fmt(ben); $("#homeBen").style.color = ben < 0 ? "var(--bad)" : ben > 0 ? "var(--good)" : "var(--fg)";
  $("#homeBenKv").innerHTML = `<li><span>Kamas engagés</span><b class="mono">${fmt(inv)}</b></li><li><span>Kamas récupérés</span><b class="mono">${fmt(back)}</b></li>
    <li><span>Rendement</span><b class="mono">${inv ? pillTxt(ben / inv) : "–"}</b></li><li><span>Séries vendues</span><b class="mono">${n}</b></li>
    ${lat.n ? `<li><span title="Runes brisées pas encore vendues, valeur estimée moins la taxe, moins leur coût">Runes à vendre (gain estimé)</span><b class="mono">${lat.g > 0 ? "+" : ""}${fmt(lat.g)}</b></li>` : ""}
    <li><span></span><button class="linkish" data-goto="dash" type="button">Voir les graphiques</button></li>`;
}
// ----- panier : la liste de ce que je veux faire, avant de lancer les séries
// enregistré dans le profil (data/panier) : on le retrouve sur n'importe quel PC
function cartGet() { return (member(ME).cart || []).map(x => ({ ...x })); }
function cartSet(c) { member(ME).cart = c; db.doc(`profiles/${ME}/data/panier`).set({ items: c }).catch(fail); }
function cartLine(l) {
  const s = S.suivi.find(x => x.id === l.id) || { id: l.id, brk: 0 }, st = statsOf(s);
  const o = st.opts.find(x => x.k === l.k) || st.best || st.opts[0];
  return { ...l, it: ITEMS.get(l.id), st, o, inv: o.in != null ? o.in * l.q : null, back: o.out != null ? o.out * l.q : null };
}
function cartTotals() {
  const L = isMe() ? cartGet().filter(l => ITEMS.has(l.id)).map(cartLine) : [];
  return { L, inv: L.reduce((a, x) => a + (x.inv || 0), 0), back: L.reduce((a, x) => a + (x.back || 0), 0), unknown: L.filter(x => x.inv == null || x.back == null) };
}
function cartAdd(id, q, k) {
  if (!isMe() || !ITEMS.has(id)) return;
  if (!S.suivi.some(x => x.id === id)) { S.suivi.push({ id, brk: 0 }); Store.saveSuivi(); }
  const c = cartGet(), ex = c.find(l => l.id === id);
  if (!k) { const st = statsOf(S.suivi.find(x => x.id === id)); k = (st.best || STRATS[0]).k; }
  if (ex) { ex.q += q || 1; if (k) ex.k = k; } else c.push({ id, q: q || 1, k });
  cartSet(c);
}
function renderCart(free) {
  const me = isMe(), T = cartTotals();
  $("#cart").innerHTML = !me ? `<tr><td class="empty">Le panier est personnel : reviens sur ton profil.</td></tr>`
    : T.L.length ? T.L.map(x => `<tr>
      <td class="l"><b>${esc(x.it.n)}</b><small class="strat">Niv. ${x.it.l}${x.st.best && x.st.best.k !== x.o.k ? ` · meilleur moyen : ${stratTxt(x.st.best).toLowerCase()}` : ""}</small></td>
      <td class="l"><select data-cart-k="${x.id}" aria-label="Moyen pour ${esc(x.it.n)}">${STRATS.map(o => `<option value="${o.k}" ${o.k === x.o.k ? "selected" : ""}>${stratTxt(o)}</option>`).join("")}</select></td>
      <td><input class="num" id="cq-${x.id}" data-cart-q="${x.id}" data-col="cq" type="number" min="1" value="${x.q}" aria-label="Quantité de ${esc(x.it.n)}" style="width:70px"></td>
      <td class="m">${x.inv != null ? fmt(x.inv) : `<button class="linkish miss-t" data-fixm="${x.id}" data-seg="${x.o.src === "achat" ? "items" : "res"}" type="button">prix ?</button>`}</td>
      <td class="m">${x.back != null ? fmt(x.back) : (x.o.dest === "brisage" && x.st.est.needCoef && !(+x.st.brk > 0) ? `<button class="linkish miss-t" data-fixm="${x.id}" data-seg="items" type="button" title="Saisis le coefficient de brisage affiché en jeu">coef ?</button>` : `<button class="linkish miss-t" data-fixm="${x.id}" data-seg="${x.o.dest === "revente" ? "items" : "runes"}" type="button">prix ?</button>`)}</td>
      <td class="m">${x.inv != null && x.back != null ? `<b class="${x.back - x.inv < 0 ? "neg" : "pos"}">${x.back - x.inv > 0 ? "+" : ""}${fmt(x.back - x.inv)}</b>` : "–"}</td>
      <td class="acts"><button class="ghost x" data-cart-del="${x.id}" type="button" aria-label="Retirer ${esc(x.it.n)} du panier">×</button></td></tr>`).join("")
    : `<tr><td class="empty">Ton panier est vide. Cherche un item ci-dessus, ou ouvre les idées en dessous.</td></tr>`;
  const left = free - T.inv, gain = T.back - T.inv;
  $("#cartFoot").innerHTML = me && T.L.length ? `
    <div class="tot"><span>J'engage</span><b>${fmt(T.inv)}</b></div>
    <div class="tot"><span>Il me restera</span><b class="${left < 0 ? "neg" : ""}">${fmt(left)}</b></div>
    <div class="tot big"><span>Je gagne</span><b style="color:${gain < 0 ? "var(--bad)" : "var(--good)"}">${gain > 0 ? "+" : ""}${fmt(gain)}</b></div>
    <div class="cart-go">${T.unknown.length ? `<small class="note">${T.unknown.length} ligne${T.unknown.length > 1 ? "s" : ""} incomplète${T.unknown.length > 1 ? "s" : ""} : clique « prix ? » ou « coef ? » pour compléter.</small>` : left < 0 ? `<small class="neg">Le panier dépasse tes kamas disponibles.</small>` : ""}
      <button class="primary" type="button" id="cartGo" ${T.unknown.length ? "disabled" : ""}>Lancer le panier</button></div>` : "";
}
$("#cq").addEventListener("input", e => {
  const f = norm(e.target.value.trim()), box = $("#cqres"); if (f.length < 2) { box.hidden = true; return; }
  const toks = f.split(/\s+/), H = D.items.filter(it => toks.every(t => it.nt.includes(t))).slice(0, 14);
  box.innerHTML = H.length ? H.map((it, i) => `<li data-cadd="${it.id}" class="${i === 0 ? "hl" : ""}"><span>${esc(it.n)}</span><small>Niv. ${it.l} · ${esc(D.types[it.t] || "")}</small></li>`).join("") : `<li class="note">Aucun item craftable trouvé</li>`;
  box.hidden = false;
});
$("#cq").addEventListener("keydown", e => {
  const box = $("#cqres"), li = [...box.querySelectorAll("[data-cadd]")]; if (box.hidden || !li.length) return;
  let h = li.findIndex(x => x.classList.contains("hl"));
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); h = (h + (e.key === "ArrowDown" ? 1 : li.length - 1)) % li.length; li.forEach((x, i) => x.classList.toggle("hl", i === h)); }
  if (e.key === "Enter") { e.preventDefault(); li[Math.max(0, h)].dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); }
  if (e.key === "Escape") box.hidden = true;
});
$("#cqres").addEventListener("mousedown", e => { const li = e.target.closest("[data-cadd]"); if (!li) return; e.preventDefault(); const id = +li.dataset.cadd; cartAdd(id, 1); $("#cq").value = ""; $("#cqres").hidden = true; renderHome(); toast(`${ITEMS.get(id).n} ajouté au panier`); setTimeout(() => { const q = document.getElementById("cq-" + id); q?.focus(); q?.select(); }, 0); });
$("#cq").addEventListener("blur", () => setTimeout(() => $("#cqres").hidden = true, 120));
document.addEventListener("change", e => {
  const t = e.target; if (!isMe()) return;
  if (t.dataset.cartQ || t.dataset.cartK) { const id = +(t.dataset.cartQ || t.dataset.cartK), c = cartGet(), l = c.find(x => x.id === id); if (!l) return;
    if (t.dataset.cartQ) l.q = Math.max(1, Math.round(+t.value || 1)); else l.k = t.value; cartSet(c); setTimeout(() => keepFocus(renderHome), 0); }
});
document.addEventListener("click", e => {
  const t = e.target; if (!isMe()) return;
  const d = t.closest("[data-cart-del]"); if (d) { cartSet(cartGet().filter(l => l.id !== +d.dataset.cartDel)); renderHome(); return; }
  const a = t.closest("[data-cart-add]"); if (a) { cartAdd(+a.dataset.cartAdd, +a.dataset.q || 1, a.dataset.k); renderHome(); toast("Ajouté au panier"); return; }
  if (t.closest("#ideasAll")) { document.querySelectorAll("#homePlan [data-cart-add]").forEach(b => cartAdd(+b.dataset.cartAdd, +b.dataset.q || 1, b.dataset.k)); $("#ideasBox").open = false; renderHome(); toast("Idées ajoutées au panier"); return; }
  const m = t.closest("[data-fixm]"); if (m) { openMarketFor(+m.dataset.fixm, m.dataset.seg); return; }
  if (t.closest("#cartGo")) {
    const T = cartTotals(); if (!T.L.length || T.unknown.length) return;
    for (const x of T.L) Store.addJr({ item: x.id, nom: x.it.n, qte: x.q, cout: Math.round(x.inv), achat: today(), brisage: "", runes: 0, vente: "", encaisse: 0, src: x.o.src, dest: x.o.dest });
    cartSet([]); toast(`${T.L.length} série${T.L.length > 1 ? "s" : ""} lancée${T.L.length > 1 ? "s" : ""} : elles sont dans « En cours »`); renderHome();
  }
});
$("#homeCap").addEventListener("change", e => { const v = Math.max(0, +e.target.value || 0); lsSet("budget", String(v)); deferRender(); });
document.addEventListener("click", e => { const b = e.target.closest("[data-hp]"); if (!b) return; homePer = b.dataset.hp; lsSet("homePer", homePer); renderHome(); });

// ----- cases de nombres : un clic sélectionne tout, ce qu'on tape remplace la valeur (comme dans un tableur)
// (sinon, chiffres alignés à droite, le curseur se plaçait au début et la saisie s'ajoutait devant : 150 → 200150)
let selOnUp = null;
document.addEventListener("focusin", e => { const t = e.target; if (t !== typing && t.matches?.("input.num, input.lot") && !t.disabled) { selOnUp = t; setTimeout(() => { if (t !== typing) try { t.select(); } catch (x) { } }, 0); } });
document.addEventListener("mouseup", e => { if (selOnUp && e.target === selOnUp) { e.preventDefault(); } selOnUp = null; });

// ----- Calculer un craft : mes kamas → prix HDV des ressources → prix de vente → combien et quel bénéfice
let calcId = +lsGet("calcItem") || null; const calcLot = (() => { try { return JSON.parse(lsGet("calcLot") || "{}") || {}; } catch (e) { return {}; } })(); // lot choisi par ressource, retenu
function calcState(id = calcId) {
  const it = ITEMS.get(id); if (!it) return null;
  const s = S.suivi.find(x => x.id === id) || { id };
  let cost = 0, miss = 0; const lines = recipeOf(s).map(([rid, q]) => { const pi = priceInfo(rid); if (pi.v == null) miss++; else cost += pi.v * q; return { rid, q, pi }; });
  const fm = +s.fm || 0; // runes ajoutées sur chaque item avant la vente (forgemagie)
  const pv = +s.pv || 0, net = pv * (1 - taxe()), ben = miss || !pv ? null : net - cost - fm;
  const bud = +lsGet("budget") || 0, free = bud; // les kamas que j'ai en poche : les ventes en cours sont déjà payées
  return { it, s, lines, cost, fm, miss, pv, net, ben, bud, free, canDo: !miss && cost + fm > 0 ? Math.floor(free / (cost + fm)) : null };
}
// liste de tout ce que j'ai crafté (séries obtenues en craftant), la plus récente en haut
let calcHistF = lsGet("calcHistF") || "all";
const jrWhen = e => e.ts ? new Date(e.ts) : pD(e.achat);
document.addEventListener("click", e => { const b = e.target.closest("[data-gview]"); if (b) { histGrp = false; lsSet("histGrp", "0"); setView(b.dataset.gview); setTab("hist"); window.scrollTo({ top: 0 }); } });
// bénéfice d'une série : réel si tout est vendu, sinon estimé (prix en HDV, ou prix de vente du calculateur, ou runes à vendre)
function benOf(e, M = S) {
  const c = coutT(e), enc = +e.encaisse || 0;
  if (isDone(e)) return { v: enc - c, real: true };
  if (stratOf(e.src, e.dest).dest === "revente") {
    if (+e.lv > 0) return { v: enc + (+e.lv) - c, real: false, why: "si ce qui est en HDV part à ce prix" };
    const pv = +M.suivi.find(x => x.id === e.item)?.pv || 0, rem = Math.max(0, (+e.qte || 1) - vendusQ(e));
    if (pv) return { v: enc + rem * pv * (1 - taxe()) - c, real: false, why: "au prix de vente du calculateur, taxe déduite" };
    return null;
  }
  const lt = latent(e, M); return lt != null ? { v: enc + lt - c, real: false, why: "valeur estimée des runes" } : null;
}
const benCell = b => !b ? `<td class="m note">–</td>` : `<td class="m ben ${b.v < 0 ? "neg" : b.v > 0 ? "pos" : ""}${b.real ? "" : " est"}" title="${b.real ? "Bénéfice réel : encaissé moins tout ce que ça a coûté" : "Estimé " + b.why}">${b.real ? "" : "≈ "}${b.v > 0 ? "+" : ""}${fmt(Math.round(b.v))}${b.real ? "" : "<small>estimé</small>"}</td>`;
// Mes crafts : qui vend quoi et pour combien. Vue d'un profil, ou de tout le groupe mélangé.
let histGrp = lsGet("histGrp") === "1";
const priceCell = e => { const enc = +e.encaisse || 0, lv = +e.lv || 0;
  if (isDone(e)) return `<td class="m"><b>${fmt(enc)}</b><small class="note" style="display:block">vendu</small></td>`;
  return `<td class="m">${lv ? `${fmt(lv)}<small class="note" style="display:block">en HDV</small>` : "–"}${enc ? `<small class="note" style="display:block">${fmt(enc)} déjà encaissés</small>` : ""}</td>`; };
function renderCalcHist() {
  if (calcHistF === "moi" || calcHistF === "autre") calcHistF = "all";
  const grp = histGrp, me = !grp && isMe();
  const src = grp ? membersSorted().filter(([u]) => !isHidden(u)).flatMap(([uid, m]) => (m.journal || []).map(e => ({ e, uid, m }))) : S.journal.map(e => ({ e, uid: VIEW, m: S }));
  const all = src.sort((a, b) => (jrWhen(b.e)?.getTime() || 0) - (jrWhen(a.e)?.getTime() || 0));
  const L = calcHistF === "open" ? all.filter(x => !isDone(x.e)) : calcHistF === "done" ? all.filter(x => isDone(x.e)) : all;
  $("#cHistT").textContent = grp ? "Crafts du groupe" : isMe() ? "Mes crafts" : `Crafts de ${S.p?.pseudo || "?"}`;
  const benR = list => list.filter(x => isDone(x.e)).reduce((a, x) => a + (+x.e.encaisse || 0) - coutT(x.e), 0), sg = v => (v > 0 ? "+" : "") + fmt(v);
  $("#cHistSub").textContent = !all.length ? "" : grp
    ? "Bénéfice réel · " + membersSorted().filter(([u]) => !isHidden(u)).map(([u, m]) => `${m.p.pseudo} ${sg(benR(all.filter(x => x.uid === u)))}`).join(" · ")
    : `Bénéfice réel : ${sg(benR(all))} · ${fmt(all.length)} série${all.length > 1 ? "s" : ""} · ${fmt(all.filter(x => !isDone(x.e)).length)} en cours`;
  document.querySelectorAll("[data-chf]").forEach(b => b.classList.toggle("on", b.dataset.chf === calcHistF));
  $("#cHistHead").innerHTML = `<tr>${grp ? '<th class="l">Qui</th>' : ""}<th class="l">Date</th><th class="l">Item</th><th>Qté</th><th>Coût</th><th>Prix de vente</th><th>Bénéfice</th><th class="l">Où ça en est</th>${me ? '<th><span class="sr-only">Supprimer</span></th>' : ""}</tr>`;
  const nc = 7 + (grp ? 1 : 0) + (me ? 1 : 0);
  $("#cHist").innerHTML = L.length ? L.map(({ e, uid, m }) => { const d = jrWhen(e); return `<tr>
    ${grp ? `<td class="l"><button type="button" class="gmem" data-gview="${uid}" title="Voir les crafts de ${esc(m.p.pseudo)}"><span class="avatar sm" style="background:${colorOf(uid)}">${esc(initials(m.p.pseudo))}</span>${uid === ME ? "Moi" : esc(m.p.pseudo)}</button></td>` : ""}
    <td class="l m">${d ? d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: grp ? undefined : "numeric" }) + (e.ts ? " · " + d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : "") : "–"}</td>
    <td class="l"><b>${esc(e.nom || ITEMS.get(e.item)?.n || "?")}</b>${(e.src || "craft") !== "craft" || (e.dest && e.dest !== "revente") ? `<small class="note" style="display:block">${stratTxt(stratOf(e.src, e.dest))}</small>` : ""}</td>
    <td class="m">${fmt(+e.qte || 0)}</td>
    <td class="m">${fmt(+e.cout || 0)}${+e.fm > 0 ? `<small class="fmc" title="Runes ajoutées sur l'item (forgemagie)">+ ${fmt(+e.fm)} runes</small>` : ""}${+e.frais > 0 ? `<small class="taxc" title="Taxe HDV payée à la mise en vente : comptée dans le bénéfice">+ ${fmt(+e.frais)} taxe HDV</small>` : ""}${me && fmOpen.has(e._id) ? `<span class="fmedit"><input class="num" data-fmin="${e._id}" type="text" inputmode="decimal" placeholder="ex. 1,2m" value="${+e.fm > 0 ? lotFmt(+e.fm) : ""}" aria-label="Coût total des runes ajoutées"><button type="button" class="quick fmq" data-fmok="${e._id}">OK</button></span>` : ""}</td>
    ${priceCell(e)}
    ${benCell(benOf(e, m))}
    <td class="l hsell"><span class="status ${seriesStep(e)[0]}">${seriesStep(e)[1]}</span>${me && !isDone(e) && !fmOpen.has(e._id) ? `<button type="button" class="quick fmq" data-fm="${e._id}" title="Runes ajoutées sur l'item avant la vente : leur coût s'ajoute au coût du craft">${+e.fm > 0 ? "Runes…" : "+ Runes"}</button>` : ""}${me ? seriesActs(e, "data-quick") : ""}</td>
    ${me ? `<td><button type="button" class="delx" data-hdel="${e._id}" title="Supprimer cette ligne (en cas d'erreur)" aria-label="Supprimer ${esc(e.nom || "")}">×</button></td>` : ""}</tr>`; }).join("")
    : `<tr><td class="l note" colspan="${nc}">${all.length ? "Rien avec ce filtre." : "Rien pour l'instant : chaque craft lancé avec « C'est parti » apparaîtra ici."}</td></tr>`;
}
document.addEventListener("click", e => { const b = e.target.closest("[data-chf]"); if (!b) return; calcHistF = b.dataset.chf; lsSet("calcHistF", calcHistF); renderCalcHist(); });
$("#cHist").addEventListener("click", e => {
  const q = e.target.closest("[data-quick]"); if (q && isMe()) { quickJr(q.dataset.jid, q.dataset.quick); return; }
  const f = e.target.closest("[data-fm]"); if (f && isMe()) { fmOpen.add(f.dataset.fm); renderCalcHist(); document.querySelector(`[data-fmin="${f.dataset.fm}"]`)?.focus(); return; }
  const ok = e.target.closest("[data-fmok]"); if (ok) { fmSave(ok.dataset.fmok); return; }
  const d = e.target.closest("[data-hdel]"); if (!d || !isMe()) return;
  if (d.dataset.armed) { Store.delJr(d.dataset.hdel); toast("Ligne supprimée"); return; }
  d.dataset.armed = "1"; d.textContent = "Supprimer ?"; d.classList.add("armed");
  setTimeout(() => { if (d.isConnected) { delete d.dataset.armed; d.textContent = "×"; d.classList.remove("armed"); } }, 3000);
});
$("#cHist").addEventListener("keydown", e => { const i = e.target.closest("[data-fmin]"); if (!i) return; if (e.key === "Enter") { e.preventDefault(); fmSave(i.dataset.fmin); } if (e.key === "Escape") { fmOpen.delete(i.dataset.fmin); renderCalcHist(); } });
// forgemagie : coût global des runes ajoutées sur l'item avant de le vendre (compté dans le coût de la série)
const fmOpen = new Set();
function fmSave(id) {
  const e = S.journal.find(j => j._id === id), i = document.querySelector(`[data-fmin="${id}"]`); fmOpen.delete(id);
  if (e && i && isMe()) { const v = Math.max(0, Math.round(lotParse(i.value) || 0)); e.fm = v; Store.updJr(id, { fm: v }); toast(v ? `Runes ajoutées : ${fmt(v)} comptés dans le coût` : "Coût des runes retiré"); }
  render();
}
// rappel sur « Calculer » : crafts lancés depuis plus de 3 jours et pas encore notés comme vendus
const REMIND_DAYS = 3;
function renderRemind() {
  const L = isMe() ? S.journal.filter(e => !isDone(e) && ageDays(e.achat) > REMIND_DAYS) : [], n = L.length, box = $("#cRemind");
  box.hidden = !n; if (!n) return;
  const k = L.reduce((a, e) => a + coutT(e), 0);
  box.innerHTML = `<span><b>${n} craft${n > 1 ? "s" : ""} pas encore noté${n > 1 ? "s" : ""} comme vendu${n > 1 ? "s" : ""}</b> depuis plus de ${REMIND_DAYS} jours (${fmt(k)} kamas engagés). Si tu les as vendus, note-le pour que ton bénéfice soit juste.</span><button type="button" class="quick" id="cRemindGo">Voir la liste</button>`;
}
document.addEventListener("click", e => { if (e.target.closest("#cRemindGo")) { calcHistF = "open"; lsSet("calcHistF", "open"); setTab("hist"); window.scrollTo({ top: 0 }); } });
document.addEventListener("change", e => {
  const t = e.target; if (!t.dataset?.moi || !isMe()) return;
  const e0 = S.journal.find(j => j._id === t.dataset.moi); if (e0) e0.moi = t.checked;
  Store.updJr(t.dataset.moi, { moi: t.checked }); renderCalcHist();
});

function renderCalc() {
  renderRemind();
  const me = isMe(), x = calcState(), bud = +lsGet("budget") || 0;
  if (document.activeElement !== $("#cBud")) $("#cBud").value = bud ? lotFmt(bud) : "";
  const rec = calcRecent().filter(id => id !== calcId && ITEMS.has(id)).slice(0, 5);
  $("#cRecent").innerHTML = rec.length ? `<span class="note">Récents :</span>` + rec.map(id => `<button type="button" class="chip" data-crec="${id}">${esc(ITEMS.get(id).n)}</button>`).join("") : "";
  $("#cItem").innerHTML = x ? `<div class="citem"><b>${esc(x.it.n)}</b><small>Niv. ${x.it.l} · ${esc(D.types[x.it.t] || "")}${x.it.j ? " · " + esc(x.it.j) : ""}</small></div>` : `<p class="note" style="margin:0">Cherche l'item dont tu regardes le prix en HDV.</p>`;
  ["cIngP", "cSellP", "cResP"].forEach(k => $("#" + k).hidden = !x);
  if (!x) { $("#cBudNote").textContent = ""; return; }
  keepFocus(() => {
    $("#cIng").innerHTML = x.lines.map(l => { const lot = calcLot[l.rid] || 1, own = +S.prix[l.rid] > 0; return `<tr>
      <td class="l"><b>${esc(resName(l.rid))}</b>${l.pi.src === "groupe" ? ' <span class="grp-tag" title="Prix proposé par ton groupe : tape le tien pour le remplacer">groupe</span>' : ""}<div class="palert" id="pa-${l.rid}"></div></td>
      <td class="m">${l.q}</td>
      <td><input class="num lot ${l.pi.v == null ? "miss" : own ? "" : "grp"}" id="cp-${l.rid}" data-cp="${l.rid}" data-col="cp" type="text" inputmode="decimal" autocomplete="off" value="${own ? lotFmt(S.prix[l.rid] * lot) : ""}" placeholder="${l.pi.v != null ? lotFmt(l.pi.v * lot) : "prix ?"}" aria-label="Prix HDV de ${esc(resName(l.rid))}"></td>
      <td class="l"><select data-clot="${l.rid}" aria-label="Le prix est pour combien d'unités">${LOTS.map(n => `<option value="${n}" ${n === lot ? "selected" : ""}>${n === 1 ? "1 unité" : fmt(n) + " unités"}</option>`).join("")}</select></td>
      <td class="m" id="cl-${l.rid}">${l.pi.v != null ? fmt(l.pi.v * l.q) : "–"}</td></tr>`; }).join("") + `<tr class="ctot"><td class="l" colspan="4"><b>Coût d'un craft</b></td><td class="m"><b id="cCost">${x.miss ? `<span class="miss-t">il manque ${x.miss} prix</span>` : fmt(x.cost)}</b></td></tr>`;
  });
  if (document.activeElement !== $("#cPv")) $("#cPv").value = x.pv ? lotFmt(x.pv) : "";
  if (document.activeElement !== $("#cfgTaxe")) $("#cfgTaxe").value = S.cfg.taxe ?? 2;
  if (document.activeElement !== $("#cFm")) $("#cFm").value = x.fm ? lotFmt(x.fm) : "";
  if (calcFmFor !== calcId) { calcFmFor = calcId; calcFmShow = x.fm > 0; }
  $("#cFmW").hidden = !calcFmShow; $("#cFmAdd").hidden = calcFmShow;
  calcTotals();
}
function calcTotals() {
  const x = calcState(); if (!x) return;
  $("#cBudNote").textContent = "";
  $("#cCost").innerHTML = x.miss ? `<span class="miss-t">il manque ${x.miss} prix</span>` : fmt(x.cost);
  x.lines.forEach(l => {
    const c = document.getElementById("cl-" + l.rid); if (c) c.textContent = l.pi.v != null ? fmt(l.pi.v * l.q) : "–";
    const a = document.getElementById("pa-" + l.rid); if (!a) return; const w = priceAlert(l.rid);
    a.className = "palert" + (w ? (w.up ? " up" : " down") : ""); const inp = document.getElementById("cp-" + l.rid); if (inp) inp.classList.toggle("dear", !!w?.up);
    a.textContent = !w ? "" : w.up ? `Attention : ${w.pct} % plus cher que ${w.from} (${fmt(w.ref)}/u)` : `Bonne affaire : ${w.pct} % moins cher que ${w.from} (${fmt(w.ref)}/u)`;
  });
  const nUp = x.lines.filter(l => priceAlert(l.rid)?.up).length;
  $("#cPvNote").textContent = x.pv ? `Après la taxe HDV de ${Math.round(taxe() * 1000) / 10} % : ${fmt(x.net)} pour toi.` : "";
  const roi = x.ben != null && x.cost + x.fm ? x.ben / (x.cost + x.fm) : null;
  $("#cSum").innerHTML = `
    <div><span>Coût d'un craft</span><b>${x.miss ? "?" : fmt(x.cost)}</b></div>${x.fm ? `
    <div class="fmrow"><span>Runes ajoutées</span><b>+ ${fmt(x.fm)}</b></div>` : ""}
    <div><span>Vente (taxe déduite)</span><b>${x.pv ? fmt(x.net) : "?"}</b></div>
    <div><span>Bénéfice par craft</span><b class="${x.ben < 0 ? "neg" : x.ben > 0 ? "pos" : ""}">${x.ben != null ? `${x.ben > 0 ? "+" : ""}${fmt(x.ben)} <small>(${pillTxt(roi)})</small>` : "?"}</b></div>
    <div><span>J'en crafte au plus</span><b>${x.canDo != null && x.bud ? fmt(x.canDo) : "?"}</b></div>`;
  const q = Math.max(1, Math.round(+$("#cQ").value || 1));
  $("#cBen").textContent = x.ben != null ? `${x.ben * q > 0 ? "+" : ""}${fmt(x.ben * q)}` : "–"; $("#cBen").style.color = x.ben == null ? "" : x.ben < 0 ? "var(--bad)" : "var(--good)";
  $("#cBen").closest(".tot").classList.toggle("is-pos", x.ben > 0); $("#cBen").closest(".tot").classList.toggle("is-neg", x.ben < 0);
  const need = x.miss ? null : (x.cost + x.fm) * q;
  $("#cGoNote").innerHTML = (nUp && !x.miss && x.pv ? `<span class="neg">${nUp} ressource${nUp > 1 ? "s" : ""} plus chère${nUp > 1 ? "s" : ""} que d'habitude (voir les ressources).</span> ` : "") + (x.miss ? "Complète d'abord les prix des ressources." : !x.pv ? "Indique le prix de vente juste au-dessus." : `Ça t'engage ${fmt(need)} kamas${x.bud && need > x.free ? ` · <span class="neg">plus que tes ${fmt(x.free)} kamas</span>` : ""}. Le craft ira dans « Mes crafts ».`);
  // le bouton reste cliquable : s'il manque quelque chose, il dit quoi et amène sur la case à remplir
  const block = x.miss ? "prix" : !x.pv ? "pv" : "";
  $("#cGo").disabled = false; $("#cGo").classList.toggle("wait", !!block);
  $("#cGo").textContent = block === "pv" ? "Indique d'abord le prix de vente" : block === "prix" ? "Complète d'abord les prix" : "C'est parti : je lance";
  $("#cPv").classList.toggle("need", block === "pv");
}
// ----- BRISAGES : je note le coût, le taux et ce que ça a rapporté en runes
let bSrc = "craft", bId = null;                       // moyen choisi, item reconnu (null : nom libre)
const bNum = id => { const t = $(id).value.replace(/%/g, ""); return t.trim() ? lotParse(t) : null; };
function brisCalc(b) {
  const cost = b.c * b.q, net = b.r * (1 - (b.tx || 0) / 100), ben = net - cost;
  return { cost, net, ben, roi: cost > 0 ? ben / cost : null, min: net > 0 && b.coef > 0 ? Math.ceil(b.coef * cost / net) : null };
}
function brisForm() {
  const q = Math.max(1, Math.round(bNum("#bQ") || 1));
  return { nom: $("#bItem").value.trim(), item: bId, src: bSrc, q, c: bNum("#bCost"), coef: bNum("#bCoef"), r: bNum("#bRunes"), tx: Math.round(taxe(member(ME)) * 1000) / 10 };
}
function brisResult() {
  const f = brisForm(), many = f.q > 1;
  $("#bCostL").textContent = `${bSrc === "craft" ? "Coût de craft" : "Prix d'achat"} (1 item)`;
  $("#bRunesL").textContent = many ? `Valeur des runes (les ${f.q})` : "Valeur des runes";
  document.querySelectorAll("[data-bsrc]").forEach(b => b.setAttribute("aria-pressed", b.dataset.bsrc === bSrc));
  const x = f.c > 0 && f.r != null ? brisCalc(f) : null;
  $("#bRes").innerHTML = `
    <div class="tot"><span>Coût total</span><b>${f.c > 0 ? fmt(f.c * f.q) : "–"}</b></div>
    <div class="tot"><span>Runes, taxe de ${String(f.tx).replace(".", ",")} % déduite</span><b>${f.r != null ? fmt(f.r * (1 - f.tx / 100)) : "–"}</b></div>
    <div class="tot"><span>Rentable dès</span><b>${x?.min ? `${fmt(x.min)} %` : "–"}</b></div>
    <div class="tot big ${x ? (x.ben > 0 ? "is-pos" : x.ben < 0 ? "is-neg" : "") : ""}"><span>Bénéfice</span><b style="color:${x ? (x.ben < 0 ? "var(--bad)" : "var(--good)") : "inherit"}">${x ? `${x.ben > 0 ? "+" : ""}${fmt(x.ben)} <small style="display:inline">(${pillTxt(x.roi)})</small>` : "–"}</b></div>`;
}
// coût déjà connu (prix des ressources, ou prix d'achat saisi) : proposé, modifiable
let bAuto = false;
function brisPrefill() {
  const el = $("#bCost"); let v = null; $("#bHint").textContent = "";
  if (bId) { const M = member(ME), s = M.suivi.find(x => x.id === bId) || { id: bId };
    if (bSrc === "craft") { const c = costOf(s, M); if (!c.miss && c.cost > 0) v = c.cost; } else if (+s.pa > 0) v = +s.pa; }
  if (el.value.trim() && !bAuto) return;              // je ne remplace pas ce que tu as tapé
  el.value = v ? lotFmt(Math.round(v)) : ""; bAuto = !!v;
  if (v) $("#bHint").textContent = bSrc === "craft" ? "Coût repris de « Calculer un craft » avec tes derniers prix. Corrige-le s'il a changé." : "Prix d'achat repris de ta dernière saisie. Corrige-le s'il a changé.";
}
function renderBris() {
  const me = isMe(), L = S.bris.map((b, i) => ({ b, i, x: brisCalc(b) })).sort((a, z) => a.b.d === z.b.d ? z.i - a.i : a.b.d < z.b.d ? 1 : -1);
  if (me) brisResult();
  $("#bT").textContent = me ? "Mes brisages" : `Brisages de ${S.p?.pseudo || "?"}`;
  const tot = L.reduce((a, l) => a + l.x.ben, 0), ok = L.filter(l => l.x.ben > 0).length;
  $("#bSub").innerHTML = L.length ? `${ok} rentable${ok > 1 ? "s" : ""} sur ${L.length} · bénéfice total <b class="${tot < 0 ? "neg" : "pos"}">${tot > 0 ? "+" : ""}${fmt(tot)}</b>` : "";
  $("#bHead").innerHTML = `<tr><th class="l">Date</th><th class="l">Item</th><th>Qté</th><th>Taux</th><th>Coût</th><th>Runes</th><th>Bénéfice</th><th>Rentable dès</th>${me ? '<th><span class="sr-only">Supprimer</span></th>' : ""}</tr>`;
  $("#bList").innerHTML = L.length ? L.map(({ b, x }) => `<tr>
    <td class="l m">${fdate(b.d)}</td>
    <td class="l">${me ? `<button type="button" class="linkish" data-bre="${esc(b._id)}" title="Reprendre cet item dans le formulaire"><b>${esc(b.nom)}</b></button>` : `<b>${esc(b.nom)}</b>`}<small class="note" style="display:block">${b.src === "achat" ? "Acheté" : "Crafté"}</small></td>
    <td class="m">${fmt(b.q)}</td><td class="m">${(+b.coef).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} %</td>
    <td class="m">${fmt(x.cost)}</td><td class="m">${fmt(x.net)}</td>
    <td class="m ben ${x.ben < 0 ? "neg" : x.ben > 0 ? "pos" : ""}">${x.ben > 0 ? "+" : ""}${fmt(x.ben)}<small>${pillTxt(x.roi)}</small></td>
    <td class="m">${x.min ? `${fmt(x.min)} %` : "–"}</td>
    ${me ? `<td><button type="button" class="delx" data-bdel="${esc(b._id)}" title="Supprimer cette ligne" aria-label="Supprimer ${esc(b.nom)}">×</button></td>` : ""}</tr>`).join("")
    : `<tr><td class="l note" colspan="9">${me ? "Rien pour l'instant : note ton premier brisage juste au-dessus." : "Aucun brisage noté."}</td></tr>`;
}
// en changeant d'item, le coût de l'item précédent ne doit pas rester
let bPrev = null;
function brisPick(id) { if (bPrev && bPrev !== id) bAuto = true; bPrev = bId = id; $("#bItem").value = ITEMS.get(id).n; $("#bResults").hidden = true; brisPrefill(); brisResult(); (bAuto ? $("#bCoef") : $("#bCost")).focus(); }
$("#bForm").addEventListener("input", e => {
  $("#bErr").textContent = "";
  if (e.target.id === "bCost") { bAuto = false; $("#bHint").textContent = ""; }
  if (e.target.id === "bItem") {
    const f = norm(e.target.value.trim()), box = $("#bResults"); bId = D.items.find(it => it.nn === f)?.id ?? null;
    if (f.length < 2) box.hidden = true; else {
      const toks = f.split(/\s+/), H = D.items.filter(it => toks.every(t => it.nt.includes(t))).slice(0, 14);
      box.innerHTML = H.map((it, i) => `<li data-bpick="${it.id}" class="${i ? "" : "hl"}"><span>${esc(it.n)}</span><small>Niv. ${it.l} · ${esc(D.types[it.t] || "")}</small></li>`).join("");
      box.hidden = !H.length;                         // item non craftable : le nom tapé est gardé tel quel
    }
  }
  brisResult();
});
$("#bItem").addEventListener("keydown", e => {
  const box = $("#bResults"), li = [...box.querySelectorAll("[data-bpick]")]; if (box.hidden || !li.length) return;
  let h = li.findIndex(x => x.classList.contains("hl"));
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); h = (h + (e.key === "ArrowDown" ? 1 : li.length - 1)) % li.length; li.forEach((x, i) => x.classList.toggle("hl", i === h)); }
  if (e.key === "Enter") { e.preventDefault(); brisPick(+li[Math.max(0, h)].dataset.bpick); }
  if (e.key === "Escape") box.hidden = true;
});
$("#bResults").addEventListener("mousedown", e => { const li = e.target.closest("[data-bpick]"); if (li) { e.preventDefault(); brisPick(+li.dataset.bpick); } });
$("#bItem").addEventListener("focus", e => { const t = e.target; setTimeout(() => { if (t !== typing) t.select(); }, 0); });
$("#bItem").addEventListener("blur", () => setTimeout(() => $("#bResults").hidden = true, 120));
$("#bForm").addEventListener("click", e => { const b = e.target.closest("[data-bsrc]"); if (!b) return; bSrc = b.dataset.bsrc; brisPrefill(); brisResult(); });
$("#bForm").addEventListener("submit", e => {
  e.preventDefault(); if (!isMe()) return;
  const f = brisForm(), bad = !f.nom ? ["#bItem", "Indique l'item brisé."] : !(f.c > 0) ? ["#bCost", "Indique ce que l'item t'a coûté."] : !(f.coef > 0) ? ["#bCoef", "Indique le taux de brisage."] : f.r == null ? ["#bRunes", "Indique la valeur des runes obtenues."] : null;
  if (bad) { $("#bErr").textContent = bad[1]; $(bad[0]).focus(); return; }
  const m = member(ME); if (!m.brisLoaded) { $("#bErr").textContent = "Tes brisages ne sont pas encore chargés : réessaie dans un instant."; return; }
  m.bris.push({ _id: db.collection("x").doc().id, d: today(), ...f });
  if (!Store.saveBris()) { m.bris.pop(); return; }
  const x = brisCalc(f); toast(`Brisage enregistré : ${x.ben > 0 ? "+" : ""}${fmt(x.ben)}`);
  $("#bCoef").value = ""; $("#bRunes").value = ""; render(); $("#bCoef").focus();
});
$("#bList").addEventListener("click", e => {
  if (!isMe()) return; const m = member(ME);
  const r = e.target.closest("[data-bre]");
  if (r) { const b = m.bris.find(x => x._id === r.dataset.bre); if (!b) return; bSrc = b.src; bPrev = bId = b.item; $("#bItem").value = b.nom; $("#bQ").value = b.q; $("#bCost").value = lotFmt(b.c); bAuto = false; $("#bHint").textContent = ""; $("#bErr").textContent = ""; $("#bCoef").value = ""; $("#bRunes").value = ""; brisResult(); $("#bForm").scrollIntoView({ block: "center" }); $("#bCoef").focus(); return; }
  const d = e.target.closest("[data-bdel]"); if (!d) return;
  if (d.dataset.armed) { m.bris = m.bris.filter(x => x._id !== d.dataset.bdel); Store.saveBris(); render(); toast("Brisage supprimé"); return; }
  d.dataset.armed = "1"; d.textContent = "Supprimer ?"; d.classList.add("armed");
  setTimeout(() => { if (d.isConnected) { delete d.dataset.armed; d.textContent = "×"; d.classList.remove("armed"); } }, 3000);
});

// ----- PRÉVISION : la liste des items que je compte crafter (même liste que le panier), et le total des ressources
const PV_CHK = "pvChk";
const pvChk = () => { try { return JSON.parse(lsGet(PV_CHK) || "{}"); } catch (e) { return {}; } };
function prevData() {
  const L = cartGet().filter(l => ITEMS.has(l.id)).map(l => ({ l, x: calcState(l.id) }));
  const res = new Map(); let cost = 0, back = 0, miss = 0, nopv = 0;
  for (const { l, x } of L) {
    for (const ln of x.lines) { const r = res.get(ln.rid) || { rid: ln.rid, q: 0, pi: ln.pi, items: [] }; r.q += ln.q * l.q; r.items.push(x.it.n); res.set(ln.rid, r); }
    if (x.miss) miss++; else cost += (x.cost + x.fm) * l.q;
    if (x.pv) back += x.net * l.q; else nopv++;
  }
  const R = [...res.values()].sort((a, b) => (b.pi.v != null ? b.pi.v * b.q : -1) - (a.pi.v != null ? a.pi.v * a.q : -1));
  return { L, R, cost, back, miss, nopv, inc: L.filter(({ x }) => x.miss || !x.pv).length };
}
function renderPrev() {
  const me = isMe(), P = prevData(), chk = pvChk(), bud = +lsGet("budget") || 0;
  $("#pvSub").textContent = P.L.length ? `${P.L.length} item${P.L.length > 1 ? "s" : ""} · ${fmt(P.L.reduce((a, x) => a + x.l.q, 0))} crafts` : "";
  $("#pvItems").innerHTML = !me ? `<tr><td class="l note" colspan="6">La prévision est personnelle : reviens sur ton profil.</td></tr>`
    : P.L.length ? P.L.map(({ l, x }) => { const c = x.miss ? null : (x.cost + x.fm) * l.q, b = x.pv ? x.net * l.q : null, g = c != null && b != null ? b - c : null; return `<tr>
      <td class="l"><button type="button" class="linkish" data-pvopen="${l.id}" title="Ouvrir dans Calculer"><b>${esc(x.it.n)}</b></button><small class="note" style="display:block">Niv. ${x.it.l}</small></td>
      <td><input class="num" type="number" min="1" value="${l.q}" data-pvq="${l.id}" style="width:70px" aria-label="Quantité de ${esc(x.it.n)}"></td>
      <td class="m">${c != null ? fmt(c) : `<button class="linkish miss-t" data-pvopen="${l.id}" type="button">prix ?</button>`}</td>
      <td class="m">${b != null ? fmt(b) : `<button class="linkish miss-t" data-pvopen="${l.id}" type="button">prix de vente ?</button>`}</td>
      <td class="m ${g < 0 ? "neg" : g > 0 ? "pos" : ""}">${g != null ? (g > 0 ? "+" : "") + fmt(g) : "–"}</td>
      <td><button type="button" class="delx" data-pvdel="${l.id}" aria-label="Retirer ${esc(x.it.n)}">×</button></td></tr>`; }).join("")
    : `<tr><td class="l note" colspan="6">Rien de prévu. Ajoute un item ci-dessus, ou depuis « Calculer » avec « + Ajouter à ma prévision ».</td></tr>`;
  const left = bud - P.cost, gain = P.back - P.cost, ok = me && P.L.length;
  $("#pvFoot").innerHTML = ok ? `
    <div class="tot"><span>Coût total</span><b>${P.miss ? "≥ " : ""}${fmt(P.cost)}</b></div>
    <div class="tot"><span>Vente prévue (taxe déduite)</span><b>${P.nopv ? "≥ " : ""}${fmt(P.back)}</b></div>
    <div class="tot"><span>Il me restera</span><b class="${left < 0 ? "neg" : ""}">${bud ? (P.miss ? "≤ " : "") + fmt(left) : "?"}</b></div>
    <div class="tot big ${!P.miss && !P.nopv ? (gain > 0 ? "is-pos" : gain < 0 ? "is-neg" : "") : ""}"><span>Bénéfice prévu</span><b style="color:${gain < 0 ? "var(--bad)" : "var(--good)"}">${P.miss || P.nopv ? "?" : (gain > 0 ? "+" : "") + fmt(gain)}</b></div>
    <div class="pv-go">${P.miss || P.nopv ? `<small class="note">${P.inc} item${P.inc > 1 ? "s" : ""} sans prix complet : clique dessus pour compléter dans Calculer.</small>` : left < 0 && bud ? `<small class="neg">Ça dépasse tes kamas de ${fmt(-left)}.</small>` : ""}
      <button class="primary" type="button" id="pvGo" ${P.miss || P.nopv ? "disabled" : ""}>Tout lancer</button></div>` : "";
  $("#pvResP").hidden = !ok;
  const nOk = P.R.filter(r => chk[r.rid]).length, rest = P.R.filter(r => !chk[r.rid] && r.pi.v != null).reduce((a, r) => a + r.pi.v * r.q, 0);
  $("#pvResSub").textContent = P.R.length ? `${nOk}/${P.R.length} achetées · reste ${fmt(rest)} kamas` : "";
  $("#pvRes").innerHTML = P.R.map(r => `<tr class="${chk[r.rid] ? "got" : ""}">
    <td class="l"><input type="checkbox" data-pvchk="${r.rid}" ${chk[r.rid] ? "checked" : ""} aria-label="J'ai ${esc(resName(r.rid))}"></td>
    <td class="l"><b>${esc(resName(r.rid))}</b></td><td class="m"><b>${fmt(r.q)}</b></td>
    <td class="m">${r.pi.v != null ? fmt(r.pi.v) : "?"}</td><td class="m">${r.pi.v != null ? fmt(r.pi.v * r.q) : "?"}</td>
    <td class="l note">${esc([...new Set(r.items)].join(", "))}</td></tr>`).join("");
}
function pvAdd(id, q) { cartAdd(id, q, "cv"); const c = cartGet(), l = c.find(x => x.id === id); if (l && l.k !== "cv") { l.k = "cv"; cartSet(c); } }
$("#cPrevAdd").addEventListener("click", () => { const x = calcState(); if (!x || !isMe()) return; const q = Math.max(1, Math.round(+$("#cQ").value || 1)); pvAdd(calcId, q); toast(`${q} × ${x.it.n} ajouté à ta prévision`); render(); });
$("#pvSearch").addEventListener("input", e => {
  const f = norm(e.target.value.trim()), box = $("#pvResults"); if (f.length < 2) { box.hidden = true; return; }
  const toks = f.split(/\s+/), H = D.items.filter(it => toks.every(t => it.nt.includes(t))).slice(0, 14);
  box.innerHTML = H.length ? H.map(it => `<li data-pvpick="${it.id}"><span>${esc(it.n)}</span><small>Niv. ${it.l} · ${esc(D.types[it.t] || "")}</small></li>`).join("") : `<li class="note">Aucun item craftable trouvé</li>`;
  box.hidden = false;
});
$("#pvResults").addEventListener("mousedown", e => { const li = e.target.closest("[data-pvpick]"); if (!li) return; e.preventDefault(); pvAdd(+li.dataset.pvpick, 1); $("#pvSearch").value = ""; $("#pvResults").hidden = true; render(); });
$("#pvSearch").addEventListener("blur", () => setTimeout(() => $("#pvResults").hidden = true, 120));
$("#v-prev").addEventListener("change", e => {
  const t = e.target; if (!isMe()) return;
  if (t.dataset.pvq) { const c = cartGet(), l = c.find(x => x.id === +t.dataset.pvq); if (l) { l.q = Math.max(1, Math.round(+t.value || 1)); cartSet(c); keepFocus(render); } }
  if (t.dataset.pvchk) { const c = pvChk(); if (t.checked) c[t.dataset.pvchk] = 1; else delete c[t.dataset.pvchk]; lsSet(PV_CHK, JSON.stringify(c)); renderPrev(); }
});
$("#v-prev").addEventListener("click", e => {
  const t = e.target;
  const o = t.closest("[data-pvopen]"); if (o) { calcPick(+o.dataset.pvopen); setTab("calc"); window.scrollTo({ top: 0 }); return; }
  if (!isMe()) return;
  const d = t.closest("[data-pvdel]"); if (d) { cartSet(cartGet().filter(l => l.id !== +d.dataset.pvdel)); render(); return; }
  if (t.closest("#pvUncheck")) { lsSet(PV_CHK, "{}"); renderPrev(); return; }
  if (t.closest("#pvCopy")) { const P = prevData(), txt = P.R.map(r => `${resName(r.rid)} x${r.q}`).join("\n"); navigator.clipboard?.writeText(txt).then(() => toast("Liste copiée"), () => toast("Copie impossible")); return; }
  if (t.closest("#pvGo")) {
    const P = prevData(); if (!P.L.length || P.miss || P.nopv) return;
    for (const { l, x } of P.L) Store.addJr({ item: l.id, nom: x.it.n, qte: l.q, cout: Math.round(x.cost * l.q), ...(x.fm ? { fm: Math.round(x.fm * l.q) } : {}), achat: today(), brisage: "", runes: 0, vente: "", encaisse: 0, src: "craft", dest: "revente", ts: new Date().toISOString() });
    toast(`${P.L.length} item${P.L.length > 1 ? "s" : ""} lancé${P.L.length > 1 ? "s" : ""} : à suivre dans « Mes crafts »`);
    cartSet([]); lsSet(PV_CHK, "{}"); setTab("hist"); return;
  }
});
function calcRecent() { try { return JSON.parse(lsGet("calcRecent") || "[]"); } catch (e) { return []; } }
document.addEventListener("click", e => { const b = e.target.closest("[data-crec]"); if (b) calcPick(+b.dataset.crec); });
function calcPick(id) { if (calcId && calcId !== id) lsSet("calcRecent", JSON.stringify([calcId, ...calcRecent().filter(x => x !== calcId && x !== id)].slice(0, 8))); calcId = id; lsSet("calcItem", String(id)); $("#cSearch").value = ""; $("#cResults").hidden = true; $("#cQ").value = 1; renderCalc(); applyRO(); setTimeout(() => (document.querySelector("#cIng input.miss") || $("#cPv")).focus(), 0); }
$("#cSearch").addEventListener("input", e => {
  const f = norm(e.target.value.trim()), box = $("#cResults"); if (f.length < 2) { box.hidden = true; return; }
  const toks = f.split(/\s+/), H = D.items.filter(it => toks.every(t => it.nt.includes(t))).slice(0, 14);
  box.innerHTML = H.length ? H.map((it, i) => `<li data-cpick="${it.id}" class="${i === 0 ? "hl" : ""}"><span>${esc(it.n)}</span><small>Niv. ${it.l} · ${esc(D.types[it.t] || "")}</small></li>`).join("") : `<li class="note">Aucun item craftable trouvé</li>`;
  box.hidden = false;
});
$("#cSearch").addEventListener("keydown", e => {
  const box = $("#cResults"), li = [...box.querySelectorAll("[data-cpick]")]; if (box.hidden || !li.length) return;
  let h = li.findIndex(x => x.classList.contains("hl"));
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); h = (h + (e.key === "ArrowDown" ? 1 : li.length - 1)) % li.length; li.forEach((x, i) => x.classList.toggle("hl", i === h)); }
  if (e.key === "Enter") { e.preventDefault(); calcPick(+li[Math.max(0, h)].dataset.cpick); }
  if (e.key === "Escape") box.hidden = true;
});
$("#cResults").addEventListener("mousedown", e => { const li = e.target.closest("[data-cpick]"); if (li) { e.preventDefault(); calcPick(+li.dataset.cpick); } });
$("#cSearch").addEventListener("blur", () => setTimeout(() => $("#cResults").hidden = true, 120));
$("#cBud").addEventListener("input", e => { const v = lotParse(e.target.value); if (v == null) return; lsSet("budget", String(Math.round(v))); if (calcState()) calcTotals(); else renderCalc(); });
$("#cBud").addEventListener("change", () => deferRender());
$("#cQ").addEventListener("input", calcTotals);
$("#v-calc").addEventListener("input", e => {
  const t = e.target; if (!isMe()) return;
  if (t.dataset.cp) { const v = lotParse(t.value); if (v == null) return; const lot = calcLot[t.dataset.cp] || 1; setPrice(t.dataset.cp, v / lot); t.classList.toggle("miss", !(v > 0)); t.classList.remove("grp"); calcTotals(); return; }
  if (t.id === "cFm") { const v = lotParse(t.value || "0"); if (v == null) return; let s = S.suivi.find(x => x.id === calcId); if (!s) { s = { id: calcId, brk: 0 }; S.suivi.push(s); } s.fm = Math.max(0, Math.round(v)); saveSuiviLater(); calcTotals(); return; }
  if (t.id === "cPv") { const v = lotParse(t.value); if (v == null) return; let s = S.suivi.find(x => x.id === calcId); if (!s) { s = { id: calcId, brk: 0 }; S.suivi.push(s); } s.pv = v; s.mv = today(); saveSuiviLater(); calcTotals(); }
});
$("#v-calc").addEventListener("change", e => {
  const t = e.target;
  if (t.dataset.clot) { calcLot[t.dataset.clot] = +t.value; lsSet("calcLot", JSON.stringify(calcLot)); renderCalc(); applyRO(); return; }
  if (t.dataset.cp || t.id === "cPv" || t.id === "cFm") deferRender();
});
// runes (forgemagie) : champ replié tant qu'il n'y en a pas pour cet item
let calcFmShow = false, calcFmFor = null;
$("#cFmAdd").addEventListener("click", () => { calcFmShow = true; $("#cFmW").hidden = false; $("#cFmAdd").hidden = true; $("#cFm").focus(); });
$("#cGo").addEventListener("click", () => {
  const x = calcState(); if (!x || !isMe()) return;
  if (x.miss) { const i = document.querySelector("#cIng input.miss"); i?.scrollIntoView({ block: "center", behavior: "smooth" }); i?.focus(); toast("Il manque des prix de ressources"); return; }
  if (!x.pv) { $("#cPv").focus(); toast("Tape le prix de vente de l'item en HDV"); return; }
  const q = Math.max(1, Math.round(+$("#cQ").value || 1));
  if (!S.suivi.some(s => s.id === calcId)) { S.suivi.push({ id: calcId, brk: 0, pv: x.pv, mv: today() }); Store.saveSuivi(); }
  Store.addJr({ item: calcId, nom: x.it.n, qte: q, cout: Math.round(x.cost * q), ...(x.fm ? { fm: Math.round(x.fm * q) } : {}), achat: today(), brisage: "", runes: 0, vente: "", encaisse: 0, src: "craft", dest: "revente", ts: new Date().toISOString() });
  toast(`${q} × ${x.it.n} lancé${q > 1 ? "s" : ""} : à suivre dans « Mes crafts »`);
});

// ----- Catalogue : toutes les recettes du jeu, avec filtres (catégorie, type, métier, niveau, nom)
const CATF = (() => { try { return JSON.parse(lsGet("catF") || "{}"); } catch (e) { return {}; } })();
let catShown = 50; const catOpen = new Set();
const catOf = it => String(D.tcat?.[it.t] ?? 0);
function catFill() {
  const fit = (skip) => D.items.filter(it => (skip === "c" || !CATF.c || catOf(it) === CATF.c) && (skip === "t" || skip === "c" || !CATF.t || String(it.t) === CATF.t) && (skip === "j" || !CATF.j || it.j === CATF.j));
  const count = (list, key) => { const m = new Map(); for (const it of list) m.set(key(it), (m.get(key(it)) || 0) + 1); return m; };
  const cc = count(fit("c"), catOf), tc = count(fit("t"), it => String(it.t)), jc = count(fit("j"), it => it.j);
  $("#catC").innerHTML = `<option value="">Toutes les catégories</option>` + Object.entries(D.cats || {}).filter(([k]) => cc.get(k)).map(([k, v]) => `<option value="${k}">${esc(v)} (${cc.get(k)})</option>`).join("");
  $("#catT").innerHTML = `<option value="">Tous les types</option>` + [...tc.entries()].map(([k, n]) => [k, D.types[k] || k, n]).sort((a, b) => a[1].localeCompare(b[1], "fr")).map(([k, v, n]) => `<option value="${k}">${esc(v)} (${n})</option>`).join("");
  $("#catJ").innerHTML = `<option value="">Tous les métiers</option>` + [...jc.entries()].filter(([k]) => k).sort((a, b) => a[0].localeCompare(b[0], "fr")).map(([k, n]) => `<option value="${esc(k)}">${esc(k)} (${n})</option>`).join("");
  $("#catC").value = CATF.c || ""; $("#catT").value = CATF.t || ""; $("#catJ").value = CATF.j || "";
  if (document.activeElement !== $("#catQ")) $("#catQ").value = CATF.q || "";
  $("#catL1").value = CATF.l1 || ""; $("#catL2").value = CATF.l2 || "";
}
function renderCat() {
  catFill();
  const toks = norm(CATF.q || "").trim().split(/\s+/).filter(Boolean), l1 = +CATF.l1 || 0, l2 = +CATF.l2 || 999;
  const list = D.items.filter(it => (!CATF.c || catOf(it) === CATF.c) && (!CATF.t || String(it.t) === CATF.t) && (!CATF.j || it.j === CATF.j) && it.l >= l1 && it.l <= l2 && toks.every(t => it.nt.includes(t)))
    .map(it => { const c = costOf({ id: it.id }); return { it, cost: c.miss ? null : c.cost, miss: c.miss }; });
  list.sort(sortCmp("cat", { name: x => x.it.n, type: x => D.types[x.it.t] || "", lvl: x => x.it.l, job: x => x.it.j || null, cost: x => x.cost }));
  markSort("cat");
  const followed = new Set(S.suivi.map(x => x.id)), me = isMe();
  $("#catInfo").textContent = `${fmt(list.length)} recette${list.length > 1 ? "s" : ""} sur ${fmt(D.items.length)}. Clique sur un nom pour voir sa recette.`;
  $("#catRows").innerHTML = list.slice(0, catShown).map(({ it, cost, miss }) => `<tr data-catid="${it.id}" class="${catOpen.has(it.id) ? "open" : ""}">
      <td class="l"><button class="linkish cat-n" type="button" data-catopen="${it.id}" aria-expanded="${catOpen.has(it.id)}"><span class="chev">›</span> ${esc(it.n)}</button></td>
      <td class="l note">${esc(D.types[it.t] || "")}</td><td class="m">${it.l}</td><td class="l note">${esc(it.j || "–")}</td>
      <td class="m">${cost != null ? fmt(cost) : `<small class="note">${miss} prix ?</small>`}</td>
      <td class="acts">${me ? `${followed.has(it.id) ? `<span class="note" title="Déjà dans Opportunités">suivi ✓</span>` : `<button class="ghost" type="button" data-catfollow="${it.id}">Suivre</button>`}<button class="ghost" type="button" data-cart-add="${it.id}" data-q="1">+ panier</button>` : ""}</td></tr>
    ${catOpen.has(it.id) ? `<tr class="cat-rec"><td colspan="6"><ul class="kv">${it.ing.map(([rid, q]) => { const pi = priceInfo(rid); return `<li><span>${q} × ${esc(resName(rid))}${ITEMS.has(rid) ? ' <span class="tag-g" title="Cet ingrédient se fabrique aussi">craftable</span>' : ""}</span><b class="mono">${pi.v != null ? fmt(pi.v * q) : '<span class="miss-t">prix ?</span>'}</b></li>`; }).join("")}</ul></td></tr>` : ""}`).join("")
    || `<tr><td colspan="6" class="empty">Aucune recette ne correspond à ces filtres.</td></tr>`;
  $("#catMore").innerHTML = list.length > catShown ? `<button type="button" class="ghost" id="catMoreBtn">Afficher ${Math.min(50, list.length - catShown)} de plus (${fmt(list.length - catShown)} restantes)</button>` : "";
}
function catSet(k, v) { if (v) CATF[k] = v; else delete CATF[k]; if (k === "c") delete CATF.t; lsSet("catF", JSON.stringify(CATF)); catShown = 50; renderCat(); applyRO(); }
$("#catQ").addEventListener("input", e => catSet("q", e.target.value));
[["catC", "c"], ["catT", "t"], ["catJ", "j"], ["catL1", "l1"], ["catL2", "l2"]].forEach(([id, k]) => $("#" + id).addEventListener("change", e => catSet(k, e.target.value)));
$("#catReset").addEventListener("click", () => { for (const k of Object.keys(CATF)) delete CATF[k]; lsSet("catF", "{}"); catShown = 50; renderCat(); applyRO(); });
$("#v-cat").addEventListener("click", e => {
  if (e.target.closest("#catMoreBtn")) { catShown += 50; renderCat(); applyRO(); return; }
  const o = e.target.closest("[data-catopen]"); if (o) { const id = +o.dataset.catopen; catOpen.has(id) ? catOpen.delete(id) : catOpen.add(id); renderCat(); applyRO(); return; }
  const f = e.target.closest("[data-catfollow]"); if (f && isMe()) { const id = +f.dataset.catfollow; if (!S.suivi.some(x => x.id === id)) { S.suivi.push({ id, brk: 0 }); Store.saveSuivi(); } render(); toast(`${ITEMS.get(id).n} ajouté à Opportunités`); }
});

// ----- Familiers : XP par ressource (moi > groupe > guide) et coût pour atteindre un niveau
const resName = id => D.allres?.[id] || D.res?.[id] || D.xptable?.names?.[id] || "Ressource " + id;
function xpInfo(id, M = S) {
  const v = +M.xp?.[id]; if (v > 0) return { v, src: "moi" };
  const vals = []; for (const [, m] of MEMBERS) { if (m === M) continue; const x = +m.xp?.[id]; if (x > 0) vals.push(x); }
  if (vals.length) return { v: median(vals), src: "groupe", n: vals.length };
  const tables = [M, ...[...MEMBERS.values()].filter(m => m !== M)];
  for (const m of tables) { const w = +m.xw?.[id]; if (w > 0) return { v: w, src: "table", from: m.xws || "table importée" }; }
  const tw = +D.xptable?.xp?.[id]; if (tw > 0) return { v: tw, src: "table", from: D.xptable.src };
  const g = +D.petxp?.[id]; return g > 0 ? { v: g, src: "guide" } : { v: null, src: null };
}
function petIds() {
  const ids = new Set([...Object.keys(D.petxp || {}), ...Object.keys(S.xp || {}), ...(S.pl || []).map(String)]);
  const table = new Set(Object.keys(D.xptable?.xp || {})); for (const [, m] of MEMBERS) { for (const k of Object.keys(m.xp || {})) ids.add(k); for (const k of Object.keys(m.xw || {})) table.add(k); }
  $("#petAllN").textContent = table.size;
  // par défaut : seulement les ressources dont on connaît le prix (sinon la table importée noierait tout)
  for (const k of table) if ($("#petAll").checked || priceInfo(k).v != null) ids.add(k);
  return [...ids];
}
function renderPet() {
  const C = D.petcurve || []; const from = Math.max(0, Math.min(99, Math.floor(+$("#petFrom").value || 0))), to = Math.max(from + 1, Math.min(100, Math.floor(+$("#petTo").value || 100)));
  const need = Math.max(0, (C[to] || 0) - (C[from] || 0));
  $("#petXp").textContent = fmt(need);
  const pf = norm($("#pf").value || "");
  const rows = stableOrder("pet", petIds().filter(id => !pf || norm(resName(id)).includes(pf)).map(id => { const xi = xpInfo(id), pi = priceInfo(id); const per = xi.v > 0 && pi.v != null ? pi.v / xi.v * 1000 : null; return { id, xi, pi, per, qty: xi.v > 0 ? Math.ceil(need / xi.v) : null }; }),
    r => r.id, sortCmp("pet", { name: r => resName(r.id), xp: r => r.xi.v, price: r => r.pi.v, per: r => r.per, qty: r => r.qty, cost: r => r.per != null ? r.per * need / 1000 : null }));
  markSort("pet");
  const best = [...rows].filter(r => r.per != null).sort((a, b) => a.per - b.per)[0];
  $("#petBest").innerHTML = best ? `${esc(resName(best.id))}<small class="note" style="display:block;font-family:var(--body);font-size:12px">${fmt(best.per * need / 1000)} kamas</small>` : "–";
  const tagOf = x => x.src === "groupe" ? `<span class="grp-tag" title="Médiane de ${x.n} membre(s)">groupe</span>` : x.src === "table" ? `<span class="tag-w" title="Source : ${esc(x.from)}">table</span>` : x.src === "guide" ? `<span class="tag-g" title="Valeur sûre">guide</span>` : "";
  keepFocus(() => {
    $("#pet").innerHTML = rows.length ? rows.map(r => { const own = S.xp[r.id], p = S.prix[r.id]; return `<tr class="${best && r.id === best.id ? "is-best" : ""}">
      <td class="l"><b>${best && r.id === best.id ? "★ " : ""}${esc(resName(r.id))}</b> ${tagOf(r.xi)}</td>
      <td><input class="num ${own > 0 ? "" : r.xi.v ? "grp" : "miss"}" id="xp-${r.id}" data-xp="${r.id}" data-col="xp" type="number" min="0" step="0.01" value="${own || ""}" placeholder="${r.xi.v ? r.xi.v.toLocaleString("fr-FR") : "XP ?"}" aria-label="XP par unité de ${esc(resName(r.id))}"></td>
      <td><input class="num ${phCls(r.pi, p)}" id="px-${r.id}" data-price="${r.id}" data-col="px" type="number" min="0" value="${p || ""}" placeholder="${phTxt(r.pi)}" title="${phTitle(r.pi)}" aria-label="Prix de ${esc(resName(r.id))}"></td>
      <td class="m"><b>${r.per != null ? fmt(r.per) : "–"}</b></td>
      <td class="m">${r.qty != null ? fmt(r.qty) : "–"}</td>
      <td class="m">${r.per != null ? fmt(r.per * need / 1000) : "–"}</td>
      <td class="acts">${(S.pl || []).map(String).includes(r.id) ? `<button class="ghost x own-only" data-pldel="${r.id}" aria-label="Retirer">×</button>` : ""}</td></tr>`; }).join("")
      : `<tr><td colspan="7" class="empty">Ajoute une ressource avec la recherche ci-dessus.</td></tr>`;
  });
}
let phits = [], phl = 0;
function petSearch(v) {
  const f = norm(v.trim()), box = $("#pqres"); if (f.length < 2) { box.hidden = true; return; }
  const toks = f.split(/\s+/); phits = Object.entries(D.allres || {}).filter(([, n]) => toks.every(t => norm(n).includes(t))).slice(0, 14); phl = 0;
  box.innerHTML = phits.length ? phits.map(([id, n], i) => `<li data-padd="${id}" class="${i ? "" : "hl"}"><span>${esc(n)}</span><small>${xpInfo(id).v ? xpInfo(id).v + " XP" : ""}</small></li>`).join("") : `<li class="note">Aucune ressource trouvée</li>`;
  box.hidden = false;
}
function petAdd(id) {
  $("#pqres").hidden = true; $("#pq").value = ""; if (!isMe()) return;
  if (!S.pl.map(String).includes(String(id))) { S.pl.push(String(id)); pendingPrix.add("pl:"); Store.savePrix(); }
  render(); setTimeout(() => document.getElementById("xp-" + id)?.focus(), 50);
}

// ----- Prix du marché
let mkSeg = lsGet("mkSeg") || "res";
// « Seulement les prix à compléter » : la liste est figée au moment où on l'ouvre,
// pour qu'une ligne ne disparaisse pas sous le curseur dès qu'on tape son prix.
let missSnap = null; const missDirty = () => { missSnap = null; };
function neededRes(onlyId) {
  const m = new Map();
  for (const s of S.suivi) { if (onlyId && s.id !== onlyId) continue; const it = ITEMS.get(s.id); for (const [rid] of recipeOf(s)) { if (!m.has(rid)) m.set(rid, []); m.get(rid).push(it ? it.n : "?"); } }
  return [...m.entries()];
}
function neededRunes(onlyId) {
  const m = new Map();
  for (const s of S.suivi) { if (onlyId && s.id !== onlyId) continue; const it = ITEMS.get(s.id); for (const [a] of D.fx?.[s.id] || []) { if (!D.stats[a]) continue; if (!m.has(a)) m.set(a, []); m.get(a).push(it ? it.n : "?"); } }
  return [...m.entries()];
}
function renderRes() {
  const f = norm(rfilter), only = +$("#mkItem").value || 0, onlyMiss = $("#mkMissing").checked;
  // sélecteur d'item
  const sel = $("#mkItem"), cur = sel.value;
  sel.innerHTML = `<option value="">Tous mes items</option>` + S.suivi.map(s => `<option value="${s.id}">${esc(ITEMS.get(s.id)?.n || s.id)}</option>`).join("");
  sel.value = S.suivi.some(s => String(s.id) === cur) ? cur : "";
  document.querySelectorAll("[data-mk]").forEach(b => b.setAttribute("aria-pressed", b.dataset.mk === mkSeg));
  ["res", "runes", "items"].forEach(k => $("#mk-" + k).hidden = k !== mkSeg);
  $("#cfgRecolte").value = S.cfg.recolte || "hdv";

  const allRes = neededRes(only).map(([rid, its]) => ({ rid, its, n: D.res[rid] || "Ressource " + rid, pi: priceInfo(rid) }));
  const allRunes = neededRunes(only).map(([a, its]) => ({ a, its, st: D.stats[a], pi: runePriceInfo(a) }));
  const items = S.suivi.filter(s => !only || s.id === only).map(s => ({ s, it: ITEMS.get(s.id), st: statsOf(s) }));
  const resMiss = allRes.filter(x => x.pi.v == null).length, runeMiss = allRunes.filter(x => x.pi.v == null).length;
  const itemMiss = items.filter(x => !x.st.best).length;
  $("#mkNres").textContent = resMiss ? resMiss : ""; $("#mkNrunes").textContent = runeMiss ? runeMiss : ""; $("#mkNitems").textContent = itemMiss ? itemMiss : "";
  $("#cRunes").textContent = allRunes.length;

  const staleR = x => x.pi.v == null || (x.pi.src === "moi" && ageDays(S.maj[x.rid]) > 7);
  const staleU = x => x.pi.v == null || (x.pi.src === "moi" && ageDays(S.rm[x.a]) > 7);
  const staleI = x => !x.st.best || (+x.s.pa > 0 && ageDays(x.s.ma) > 7) || (+x.s.pv > 0 && ageDays(x.s.mv) > 7);
  if (!missSnap) missSnap = new Set([...allRes.filter(staleR).map(x => "r" + x.rid), ...allRunes.filter(staleU).map(x => "u" + x.a), ...items.filter(staleI).map(x => "i" + x.s.id)]);
  const keepRow = (name, key) => (!f || norm(name).includes(f)) && (!onlyMiss || missSnap.has(key));
  const runes = stableOrder("runes", allRunes.filter(x => keepRow(x.st[0], "u" + x.a)), x => x.a, sortCmp("runes", { auto: x => (x.pi.v != null ? "1" : "0") + x.st[0], name: x => x.st[0], used: x => [...new Set(x.its)].join(", "), price: x => x.pi.v, date: x => +S.rp[x.a] > 0 ? -ageDays(S.rm[x.a]) : null }));
  const list = stableOrder("res", allRes.filter(x => keepRow(x.n, "r" + x.rid)), x => x.rid, sortCmp("res", { auto: x => (x.pi.v != null ? "1" : "0") + x.n, name: x => x.n, used: x => [...new Set(x.its)].join(", "), rec: x => S.rec[x.rid] ? 1 : 0, price: x => x.pi.v, date: x => +S.prix[x.rid] > 0 ? -ageDays(S.maj[x.rid]) : null }));
  markSort("res"); markSort("runes");
  const its = stableOrder("items", items.filter(x => keepRow(x.it?.n || "", "i" + x.s.id)), x => x.s.id, (a, b) => (a.it?.n || "").localeCompare(b.it?.n || "", "fr"));
  const empty = (n, what) => `<tr><td colspan="${n}" class="empty">${!S.suivi.length ? "Suis des items dans Opportunités pour voir les prix à renseigner." : onlyMiss ? `Tous les ${what} sont renseignés.` : "Rien ne correspond au filtre."}</td></tr>`;
  const upd = (own, d, pi) => own > 0 ? fdate(d) : pi.src === "groupe" ? `<span class="grp-tag">groupe</span>` : "–";
  keepFocus(() => {
    $("#res").innerHTML = list.length ? list.map(x => { const p = S.prix[x.rid], rc = !!S.rec[x.rid]; return `<tr>
      <td class="l"><b>${esc(x.n)}</b></td><td class="l note">${esc([...new Set(x.its)].join(", "))}</td>
      <td><label class="chk"><input type="checkbox" id="rec-${x.rid}" data-rec="${x.rid}" ${rc ? "checked" : ""} aria-label="Je récolte ${esc(x.n)}"><span>récoltée</span></label></td>
      ${LOTS.map(n => `<td><input class="num lot ${phCls(x.pi, p)}" id="lot${n}-${x.rid}" data-lot="${x.rid}" data-mult="${n}" data-col="lot${n}" type="text" inputmode="decimal" autocomplete="off" value="${p > 0 ? lotFmt(p * n) : ""}" placeholder="${x.pi.src === "groupe" ? lotFmt(x.pi.v * n) : x.pi.src === "récolte" ? "0" : "–"}" title="${n === 1 ? "Prix d'une unité. Astuce : pour 2 500 achetées 512 000, tape 512000/2500" : `Prix pour ${fmt(n)} unités`}${x.pi.src === "groupe" ? " · en pointillés : prix du groupe" : ""}" aria-label="Prix de ${esc(x.n)} par ${n}"></td>`).join("")}
      <td class="m note">${upd(p, S.maj[x.rid], x.pi)}</td></tr>`; }).join("") : empty(8, "prix de ressources");
    $("#runes").innerHTML = runes.length ? runes.map(x => { const p = S.rp[x.a]; return `<tr>
      <td class="l"><b>Rune ${esc(x.st[0])}</b><small class="note adv" style="display:block">poids ${x.st[1]}</small></td>
      <td class="l note">${esc([...new Set(x.its)].slice(0, 4).join(", "))}${new Set(x.its).size > 4 ? "…" : ""}</td>
      <td class="adv"><input class="num" id="rpt-${x.a}" data-runepts="${x.a}" data-col="rpt" type="number" min="1" value="${S.rpt[x.a] || x.st[2]}" aria-label="Points apportés par une rune ${esc(x.st[0])}" style="width:80px"></td>
      <td><input class="num ${phCls(x.pi, p)}" id="rup-${x.a}" data-runep="${x.a}" data-col="rup" type="number" min="0" value="${p || ""}" placeholder="${phTxt(x.pi)}" title="${phTitle(x.pi)}" aria-label="Prix de la rune ${esc(x.st[0])}"></td>
      <td class="m note">${upd(p, S.rm[x.a], x.pi)}</td></tr>`; }).join("") : empty(5, "prix de runes");
    $("#mkItems").innerHTML = its.length ? its.map(x => { const s = x.s, nm = x.it?.n || s.id; return `<tr>
      <td class="l"><b>${esc(nm)}</b><small class="note" style="display:block">${x.st.best ? "Meilleur choix : " + stratTxt(x.st.best) : "Pas encore chiffré"}</small></td>
      <td><input class="num pr-in" id="pa-${s.id}" data-ipa="${s.id}" data-col="pa" type="number" min="0" value="${s.pa || ""}" placeholder="–" aria-label="Prix d'achat de ${esc(nm)}"></td>
      <td><input class="num pr-in" id="pv-${s.id}" data-ipv="${s.id}" data-col="pv" type="number" min="0" value="${s.pv || ""}" placeholder="–" aria-label="Prix de revente HDV de ${esc(nm)}"></td>
      <td><input class="num coef-in ${s.coef == null || s.coef === "" ? "miss" : ""}" id="coef-${s.id}" data-coef="${s.id}" data-col="coef" type="number" min="0" max="4000" value="${s.coef ?? ""}" placeholder="?" aria-label="Coefficient de brisage de ${esc(nm)}"></td>
      <td><input class="num pr-in" id="brk-${s.id}" data-brk="${s.id}" data-col="brk" type="number" min="0" value="${s.brk || ""}" placeholder="${x.st.est.val ? "≈ " + fmt(x.st.est.val) : x.st.est.part ? "≥ " + kfmt(x.st.est.part) : "–"}" title="Laisse vide pour utiliser l'estimation à partir des runes" aria-label="Valeur de brisage de ${esc(nm)}"></td></tr>`; }).join("") : empty(5, "items");
  });
}
function openMarketFor(id, seg) {
  if (!isMe()) setView(ME);
  missDirty(); setTab("res"); mkSeg = seg || "res"; lsSet("mkSeg", mkSeg); missDirty();
  $("#mkItem").innerHTML = `<option value="">Tous mes items</option>` + S.suivi.map(s => `<option value="${s.id}">${esc(ITEMS.get(s.id)?.n || s.id)}</option>`).join("");
  $("#mkItem").value = String(id); $("#mkMissing").checked = seg !== "items"; renderRes(); applyRO();
  const first = document.querySelector(`#mk-${mkSeg} input.miss, #mk-${mkSeg} tbody input[type=number]`); first?.focus();
}

// ----- Journal
let jFilter = lsGet("jFilter") || "open"; const openJ = new Set();
function renderJr() {
  const sel = $("#jItem"), cur = sel.value;
  sel.innerHTML = S.suivi.length ? S.suivi.map(s => { const it = ITEMS.get(s.id); return `<option value="${s.id}">${esc(it ? it.n : s.id)}</option>`; }).join("") : `<option value="">Suis d'abord un item dans Opportunités</option>`;
  if (cur && S.suivi.some(s => String(s.id) === cur)) sel.value = cur; else prefillStrat();
  if (!$("#jBuy").value) $("#jBuy").value = today();
  if (!$("#jCost").dataset.touched) prefillCost();
  document.querySelectorAll("[data-jf]").forEach(b => b.setAttribute("aria-pressed", b.dataset.jf === jFilter));
  const all = [...S.journal].sort((a, b) => (b.achat || "").localeCompare(a.achat || ""));
  const J = all.filter(e => jFilter === "all" || (jFilter === "done" ? isDone(e) : !isDone(e)));
  keepFocus(() => {
    $("#jr").innerHTML = J.length ? J.map(e => {
      const sg = stratOf(e.src, e.dest), rev = sg.dest === "revente", R = realize(e);
      const Lt = R ? null : latent(e), ben = R ? R.ventes - (coutT(e)) : Lt != null ? Lt - (coutT(e)) : null, roi = ben != null && coutT(e) > 0 ? ben / coutT(e) : null;
      const step = seriesStep(e), act = seriesActs(e, "data-quick");
      const isOpen = openJ.has(e._id);
      const inp = (f, label, type) => `<div class="field"><label for="j${f}-${e._id}">${label}</label><input ${type === "date" ? "" : 'class="num"'} id="j${f}-${e._id}" data-j="${e._id}" data-f="${f}" type="${type}" ${type === "number" ? 'min="0"' : ""} value="${esc(e[f] || "")}"></div>`;
      return `<tr class="jrow ${isOpen ? "open" : ""}" data-jid="${e._id}">
        <td class="l"><b>${esc(e.nom)}</b><small class="strat">${stratTxt(sg)} · ${fdate(e.achat)}</small></td>
        <td class="m">${e.qte || 1}</td><td class="m">${fmt(coutT(e))}${+e.frais > 0 ? `<small class="note" style="display:block" title="Taxes de mise en vente comprises">dont ${fmt(+e.frais)} de taxes</small>` : ""}</td>
        <td class="l"><span class="status ${step[0]}">${step[1]}</span></td>
        <td class="l">${act}</td>
        <td class="m ${ben < 0 ? "neg" : ben > 0 ? "pos" : ""}">${ben != null ? `<b>${ben > 0 ? "+" : ""}${fmt(ben)}</b> ${roi != null ? `<span class="pill ${pillCls(roi)}">${pillTxt(roi)}</span>` : ""}${R ? "" : '<small class="note" style="display:block">estimé</small>'}` : +e.encaisse > 0 ? `<small class="note">${fmt(+e.encaisse)} déjà encaissés</small>` : "–"}</td>
        <td class="acts"><button class="ghost" data-jedit="${e._id}" type="button" aria-expanded="${isOpen}">${isOpen ? "Fermer" : "Détails"}</button></td></tr>
        ${isOpen ? `<tr class="detail"><td colspan="7"><div class="jedit">
          ${inp("qte", "Quantité", "number")}${inp("cout", "Coût total", "number")}${inp("achat", "Date d'achat", "date")}
          ${rev ? "" : inp("brisage", "Date de brisage", "date") + inp("runes", "Valeur des runes", "number")}
          ${inp("frais", "Taxes de mise en vente", "number")}${inp("vente", "Date de dernière vente", "date")}${inp("encaisse", "Kamas encaissés", "number")}
          ${(e.mev || []).length || (e.ventes || []).length ? `<div class="jhist">${(e.mev || []).map(m => `<span>${fdt(m.d)} · mis en vente ${m.q ? `${m.q} × ${fmt(m.p)}` : fmt(m.v)} · taxe ${fmt(m.f)}</span>`).join("")}${(e.ventes || []).map(v => `<span class="pos">${fdt(v.d)} · vendu ${v.q ? `${v.q} × ${fmt(v.p)}` : ""} = ${fmt(v.k)}</span>`).join("")}</div>` : ""}
          <div class="field"><label>&nbsp;</label><button class="ghost x own-only" data-jdel="${e._id}" type="button">Supprimer</button></div>
        </div></td></tr>` : ""}`;
    }).join("") : `<tr><td colspan="7" class="empty">${!all.length ? (isMe() ? "Aucune série. Clique « Lancer » sur un item dans Opportunités, ou ajoute-en une ci-dessus." : "Ce membre n'a encore enregistré aucune série.") : jFilter === "open" ? "Aucune série en cours." : "Aucune série terminée."}</td></tr>`;
  });
  const fin = all.filter(isDone), run = all.filter(e => !isDone(e));
  const inv = fin.reduce((a, e) => a + (coutT(e)), 0), rn = fin.reduce((a, e) => a + (+e.encaisse || 0), 0);
  const stock = run.reduce((a, e) => a + (coutT(e)), 0);
  $("#jtot").innerHTML = `<div class="tot"><span>En cours</span><b>${fmt(stock)}</b><small class="note">${run.length} série(s) pas encore vendue(s)</small></div>
    <div class="tot"><span>Encaissé</span><b>${fmt(rn)}</b><small class="note">${fin.length} série(s) vendue(s)</small></div>
    <div class="tot big"><span>Bénéfice réel</span><b>${fin.length ? (rn - inv > 0 ? "+" : "") + fmt(rn - inv) : "–"}</b></div>
    <div class="tot"><span>Rendement réel</span><b>${inv ? pillTxt((rn - inv) / inv) : "–"}</b></div>`;
  $("#jHint").hidden = !(run.length && isMe() && jFilter === "open");
  $("#jHint").innerHTML = `Pour chaque série : <b>Brisé</b> quand tu as brisé (la valeur des runes est estimée, corrige-la dans Détails), puis <b>Vendu</b> quand tu as encaissé. Pour une revente, directement <b>Vendu</b>.`;
  const bs = new Map(), bi = new Map();
  for (const e of fin) {
    const k = stratTxt(stratOf(e.src, e.dest));
    for (const [m, key] of [[bs, k], [bi, e.nom]]) { const o = m.get(key) || { k: key, n: 0, inv: 0, rn: 0 }; o.n++; o.inv += coutT(e); o.rn += +e.encaisse || 0; m.set(key, o); }
  }
  const rowsOf = m => [...m.values()].sort((a, b) => (b.rn - b.inv) - (a.rn - a.inv)).map(o => { const roi = o.inv ? (o.rn - o.inv) / o.inv : null; return `<tr><td class="l"><b>${esc(o.k)}</b></td><td class="m">${o.n}</td><td class="m">${fmt(o.inv)}</td><td class="m">${fmt(o.rn)}</td><td class="m ${o.rn - o.inv < 0 ? "neg" : "pos"}">${fmt(o.rn - o.inv)}</td><td>${roi != null ? `<span class="pill ${pillCls(roi)}">${pillTxt(roi)}</span>` : ""}</td></tr>`; }).join("");
  $("#realPanel").hidden = !fin.length;
  $("#realStrat").innerHTML = rowsOf(bs); $("#real").innerHTML = rowsOf(bi);
}
function prefillCost() {
  const s = S.suivi.find(x => String(x.id) === $("#jItem").value); const q = Math.max(1, +$("#jQty").value || 1);
  if (!s) { $("#jCost").value = ""; return; }
  if ($("#jSrc").value === "achat") { $("#jCost").value = +s.pa ? Math.round(s.pa * q) : ""; return; }
  const c = costOf(s); $("#jCost").value = c.cost && !c.miss ? Math.round(c.cost * q) : "";
}
function prefillStrat() {
  const s = S.suivi.find(x => String(x.id) === $("#jItem").value); const b = s && statsOf(s).best;
  if (b) { $("#jSrc").value = b.src; $("#jDest").value = b.dest; }
}

// ---------------------------------------------------------------- tableau de bord
const GR = {
  jour: { n: 30, start: d => new Date(d.getFullYear(), d.getMonth(), d.getDate()), add: (d, k) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + k),
    lab: d => d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" }), full: d => d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" }), prev: "hier", cur: "Aujourd'hui", unit: "jour" },
  semaine: { n: 12, start: d => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)), add: (d, k) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * k),
    lab: d => d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" }), full: d => "Semaine du " + d.toLocaleDateString("fr-FR", { day: "numeric", month: "long" }), prev: "la semaine dernière", cur: "Cette semaine", unit: "semaine" },
  mois: { n: 12, start: d => new Date(d.getFullYear(), d.getMonth(), 1), add: (d, k) => new Date(d.getFullYear(), d.getMonth() + k, 1),
    lab: d => d.toLocaleDateString("fr-FR", { month: "short", year: "2-digit" }), full: d => d.toLocaleDateString("fr-FR", { month: "long", year: "numeric" }), prev: "le mois dernier", cur: "Ce mois-ci", unit: "mois" },
  annee: { n: 5, start: d => new Date(d.getFullYear(), 0, 1), add: (d, k) => new Date(d.getFullYear() + k, 0, 1),
    lab: d => String(d.getFullYear()), full: d => String(d.getFullYear()), prev: "l'an dernier", cur: "Cette année", unit: "année" }
};
if (!GR[gran]) gran = "semaine";

function demoData() {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pool = S.suivi.length ? S.suivi.map(s => ({ id: s.id, n: ITEMS.get(s.id)?.n || "Item" })) : [{ id: 11042, n: "Cordon Père au gnon" }, { id: 1504, n: "Dagues O'Bert" }, { id: 11375, n: "Slipapier" }];
  const base = pool.map((p, i) => ({ ...p, cost: [1800, 3400, 6500, 11000, 2600, 38000, 9000, 32000, 10500, 6100, 6500, 3300, 600][i % 13], mu: [1.6, 1.9, .7, .6, 1.1, .55, .4, .3, .65, .8, .35, 2.1, 2.4][i % 13] }));
  const out = []; const now = new Date(); const day = k => isoD(new Date(now.getFullYear(), now.getMonth(), now.getDate() - k));
  for (let k = 150; k >= 0; k--) {
    const n = rnd() < .35 ? 0 : 1 + Math.floor(rnd() * 2.4);
    for (let j = 0; j < n; j++) {
      const it = base[Math.floor(rnd() * Math.min(base.length, 8))], q = 1 + Math.floor(rnd() * 5);
      const cout = Math.round(it.cost * q * (.9 + rnd() * .25));
      const decay = 1 - Math.max(0, (150 - k) / 150) * .35 * (it.mu > 1.2 ? 1 : 0);
      const roi = it.mu * decay * (.6 + rnd() * .8) - (rnd() < .08 ? .9 : 0);
      const bk = k - Math.floor(rnd() * 3), vk = bk - Math.floor(rnd() * 4);
      const e = { _id: "d" + k + "-" + j, item: it.id, nom: it.n, qte: q, cout, achat: day(k), brisage: "", runes: 0, vente: "", encaisse: 0 };
      if (bk >= 0) { e.brisage = day(bk); e.runes = Math.round(cout * (1 + roi)); if (vk >= 0 && rnd() < .85) { e.vente = day(vk); e.encaisse = Math.round(e.runes * (.93 + rnd() * .07)); } }
      out.push(e);
    }
  }
  return out;
}
function hexA(h, a) { h = (h || "").trim(); if (h.startsWith("#")) { let x = h.slice(1); if (x.length === 3) x = x.split("").map(c => c + c).join(""); const n = parseInt(x, 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; } return h; }
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const kfmt = n => { const a = Math.abs(n); return a >= 1e6 ? (n / 1e6).toLocaleString("fr-FR", { maximumFractionDigits: 1 }) + " M" : a >= 1e4 ? Math.round(n / 1e3).toLocaleString("fr-FR") + " k" : fmt(n); };
function chartBase() {
  const fg = css("--fg"), bg = css("--surface"), line = css("--line");
  Chart.defaults.font.family = css("--body") || "system-ui"; Chart.defaults.color = css("--muted");
  return { tip: { backgroundColor: fg, titleColor: bg, bodyColor: bg, padding: 10, cornerRadius: 6, displayColors: false, titleFont: { weight: "700" } }, grid: { color: hexA(line, .7), drawTicks: false }, anim: matchMedia("(prefers-reduced-motion: reduce)").matches ? false : { duration: 300 } };
}
function killChart(k) { if (charts[k]) { charts[k].destroy(); delete charts[k]; } }

function renderDash() {
  const real = S.journal.length > 0;
  const J = S.journal; // plus de données d'exemple : uniquement tes vraies séries
  $("#demoBanner").hidden = true;
  document.querySelectorAll("[data-g]").forEach(b => b.setAttribute("aria-pressed", b.dataset.g === gran));
  const G = GR[gran], now = new Date(), cur = G.start(now);
  const keys = []; for (let k = G.n - 1; k >= 0; k--) keys.push(G.add(cur, -k));
  if (gran === "annee") { const first = J.reduce((m, e) => { const d = pD(e.achat); return d && d < m ? d : m; }, now); while (keys.length > 1 && keys[0] < G.start(first)) keys.shift(); }
  const idx = new Map(keys.map((d, i) => [isoD(d), i]));
  const B = keys.map(d => ({ d, ventes: 0, cout: 0, ben: 0, n: 0 }));
  const prevKey = isoD(G.add(cur, -1)); const prev = { ventes: 0, ben: 0, cout: 0 };
  for (const e of J) {
    const R = realize(e); if (!R) continue; const rd = pD(R.date); if (!rd) continue;
    const k = isoD(G.start(rd)), i = idx.get(k), b = R.ventes - (coutT(e));
    if (i != null) { B[i].ventes += R.ventes; B[i].cout += coutT(e); B[i].ben += b; B[i].n++; }
    if (k === prevKey) { prev.ventes += R.ventes; prev.ben += b; prev.cout += coutT(e); }
  }
  const C = B[B.length - 1];
  const pend = J.filter(e => !realize(e)), stock = pend.reduce((a, e) => a + (coutT(e)), 0);
  // rien de vendu : un message utile plutôt que des graphiques à zéro
  const none = !J.some(e => realize(e));
  $("#dashEmpty").hidden = !none; $("#kpis").hidden = none; $("#dashGrid").hidden = none; $("#dashRange").hidden = none;
  document.querySelector("#v-dash .seg").hidden = none;
  if (none) { killChart("ben"); killChart("cum");
    $("#dashEmpty").innerHTML = `<div class="es-t">Rien de vendu pour l'instant</div>
      <p>${pend.length ? `${isMe() ? "Tu as" : esc(S.p?.pseudo || "") + " a"} <b>${fmt(stock)} kamas</b> engagés dans <b>${pend.length} ${pend.length > 1 ? "séries" : "série"} en cours</b>.` : "Lance ton premier craft depuis « Calculer un craft »."} ${isMe() ? "Tes bénéfices, ton rendement par item et tes graphiques s'afficheront ici dès ta première vente notée." : "Ses bénéfices et graphiques s'afficheront ici dès sa première vente notée."}</p>
      <div class="es-a">${pend.length ? `<button type="button" class="primary" data-goto="hist">${isMe() ? "Voir mes crafts en cours" : "Voir ses crafts"}</button>` : `<button type="button" class="primary" data-goto="calc">Calculer un craft</button>`}</div>`;
    return; }
  const totalBen = J.reduce((a, e) => { const R = realize(e); return R ? a + R.ventes - (coutT(e)) : a; }, 0);
  $("#dashRange").textContent = `${G.full(keys[0])} → ${G.full(keys[keys.length - 1])}`;
  $("#hBen").textContent = "Bénéfice par " + G.unit;
  const delta = (a, b) => { if (!b) return a ? `<span>Rien ${G.prev}</span>` : "–"; const r = (a - b) / Math.abs(b); return `<span class="delta ${r >= 0 ? "d-up" : "d-down"}">${r >= 0 ? "▲ +" : "▼ "}${Math.round(r * 100)} %</span>vs ${G.prev}`; };
  const marge = C.cout ? C.ben / C.cout : null, margeP = prev.cout ? prev.ben / prev.cout : null;
  $("#kpis").innerHTML = `
    <div class="kpi hero"><span class="k-l">Bénéfice · ${G.cur.toLowerCase()}</span><span class="k-v ${C.ben < 0 ? "neg" : ""}">${C.ben > 0 ? "+" : ""}${fmt(C.ben)}<small>kamas</small></span><span class="k-d">${delta(C.ben, prev.ben)}</span></div>
    <div class="kpi"><span class="k-l">Ventes encaissées</span><span class="k-v">${fmt(C.ventes)}</span><span class="k-d">${delta(C.ventes, prev.ventes)}</span></div>
    <div class="kpi"><span class="k-l">Marge sur coût</span><span class="k-v">${marge != null ? pillTxt(marge) : "–"}</span><span class="k-d">${margeP != null ? `${pillTxt(margeP)} ${G.prev}` : "&nbsp;"}</span></div>
    <div class="kpi"><span class="k-l">Capital en stock</span><span class="k-v">${fmt(stock)}</span><span class="k-d">${pend.length} série(s) à briser ou vendre</span></div>
    <div class="kpi"><span class="k-l">Bénéfice total</span><span class="k-v ${totalBen < 0 ? "neg" : ""}">${fmt(totalBen)}</span><span class="k-d">${J.length - pend.length} séries réalisées</span></div>`;
  $("#tPer").innerHTML = [...B].reverse().map(b => `<tr><td class="l">${G.full(b.d)}</td><td class="m">${fmt(b.ventes)}</td><td class="m">${fmt(b.cout)}</td><td class="m ${b.ben < 0 ? "neg" : b.ben > 0 ? "pos" : ""}">${fmt(b.ben)}</td><td class="m">${b.cout ? pillTxt(b.ben / b.cout) : "–"}</td><td class="m">${b.n}</td></tr>`).join("");
  drawDashCharts(B, G, J); renderItemBars(J); renderItemTable(J); renderHeat(J); renderAlerts(J);
}
function drawDashCharts(B, G, J) {
  killChart("ben"); killChart("cum");
  if (!window.Chart) return;
  const { tip, grid, anim } = chartBase(); const acc = css("--accent"), good = css("--good"), bad = css("--bad"), bg = css("--surface");
  charts.ben = new Chart($("#chBen"), { type: "bar",
    data: { labels: B.map(b => G.lab(b.d)), datasets: [{ data: B.map(b => Math.round(b.ben)), backgroundColor: B.map(b => b.ben < 0 ? bad : good), hoverBackgroundColor: B.map(b => b.ben < 0 ? bad : good), borderRadius: 5, borderSkipped: "start", maxBarThickness: 30, categoryPercentage: .8, barPercentage: .85 }] },
    options: { responsive: true, maintainAspectRatio: false, animation: anim,
      plugins: { legend: { display: false }, tooltip: { ...tip, callbacks: { title: it => G.full(B[it[0].dataIndex].d), label: it => { const b = B[it.dataIndex]; return [`Bénéfice : ${fmt(b.ben)}`, `Ventes : ${fmt(b.ventes)}`, `Coût : ${fmt(b.cout)}`, `${b.n} série(s)`]; } } } },
      scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkipPadding: 10 } }, y: { grid, suggestedMin: 0, suggestedMax: 1000, border: { display: false }, ticks: { padding: 8, precision: 0, callback: v => kfmt(v) } } } } });
  const ev = J.map(e => { const R = realize(e); return R ? { d: R.date, b: R.ventes - (coutT(e)) } : null; }).filter(Boolean).sort((a, b) => a.d.localeCompare(b.d));
  const pts = []; let s = 0; for (const x of ev) { s += x.b; if (pts.length && pts[pts.length - 1].d === x.d) pts[pts.length - 1].v = s; else pts.push({ d: x.d, v: s }); }
  charts.cum = new Chart($("#chCum"), { type: "line",
    data: { labels: pts.map(p => pD(p.d).toLocaleDateString("fr-FR", { day: "2-digit", month: "short" })), datasets: [{ data: pts.map(p => Math.round(p.v)), borderColor: acc, borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, pointHoverBackgroundColor: acc, pointHoverBorderColor: bg, pointHoverBorderWidth: 2, tension: .25, fill: { target: "origin", above: hexA(acc, .14), below: hexA(bad, .14) } }] },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: "index", intersect: false }, animation: false,
      plugins: { legend: { display: false }, tooltip: { ...tip, callbacks: { title: it => pD(pts[it[0].dataIndex].d).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" }), label: it => "Cumul : " + fmt(it.raw) } } },
      scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkipPadding: 24 } }, y: { grid, suggestedMin: 0, suggestedMax: 1000, border: { display: false }, ticks: { padding: 8, precision: 0, callback: v => kfmt(v) } } } } });
}
function renderItemTable(J) {
  const by = new Map();
  for (const e of J) {
    const k = e.nom || ITEMS.get(e.item)?.n || "?", o = by.get(k) || { k, n: 0, cout: 0, enc: 0, run: 0, runC: 0 };
    if (isDone(e)) { o.n++; o.cout += coutT(e); o.enc += +e.encaisse || 0; } else { o.run++; o.runC += coutT(e); }
    by.set(k, o);
  }
  const L = [...by.values()].sort((a, b) => (b.enc - b.cout) - (a.enc - a.cout) || b.runC - a.runC);
  $("#tItems").innerHTML = L.map(o => { const b = o.enc - o.cout, r = o.cout ? b / o.cout : null; return `<tr>
    <td class="l"><b>${esc(o.k)}</b></td><td class="m">${o.n || "–"}</td><td class="m">${o.n ? fmt(o.cout) : "–"}</td><td class="m">${o.n ? fmt(o.enc) : "–"}</td>
    <td class="m ${b < 0 ? "neg" : b > 0 ? "pos" : ""}">${o.n ? (b > 0 ? "+" : "") + fmt(b) : "–"}</td>
    <td>${r != null ? `<span class="pill ${pillCls(r)}">${pillTxt(r)}</span>` : "–"}</td>
    <td class="m note">${o.run ? `${o.run} · ${fmt(o.runC)}` : "–"}</td></tr>`; }).join("") || `<tr><td class="l note" colspan="7">Aucune série.</td></tr>`;
}
function renderItemBars(J) {
  const arr = byItem(J).slice(0, 8);
  if (!arr.length) { $("#itemBars").innerHTML = '<p class="empty">Aucune série brisée ou vendue pour l\'instant.</p>'; return; }
  const est = new Map(S.suivi.map(s => [s.id, statsOf(s).roi]));
  const mx = Math.max(.5, ...arr.map(o => Math.abs(o.roi || 0)), ...arr.map(o => Math.abs(est.get(o.item) ?? 0)));
  $("#itemBars").innerHTML = arr.map(o => { const e = est.get(o.item); const w = Math.min(100, Math.abs(o.roi) / mx * 100);
    return `<div class="ibar" title="${esc(o.k)} : ${o.n} série(s), ${fmt(o.rn - o.inv)} de bénéfice${e != null ? `, estimé ${pillTxt(e)}` : ""}">
      <span class="nm">${esc(o.k)}</span>
      <span class="track"><span class="fill ${o.roi < 0 ? "neg" : ""}" style="width:${w}%"></span>${e != null && e > 0 ? `<span class="est" style="left:calc(${Math.min(100, e / mx * 100)}% - 1px)"></span>` : ""}</span>
      <span class="v ${o.roi < 0 ? "neg" : ""}">${pillTxt(o.roi)}</span></div>`; }).join("");
}
function renderHeat(J) {
  const day = new Map();
  for (const e of J) { const R = realize(e); if (!R) continue; day.set(R.date, (day.get(R.date) || 0) + R.ventes - (coutT(e))); }
  const now = new Date(), end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = GR.semaine.add(GR.semaine.start(end), -25);
  const vals = [...day.values()].filter(v => v > 0).sort((a, b) => a - b);
  const q = p => vals.length ? vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] : 1;
  const th = [q(.25), q(.5), q(.75)]; const acc = css("--good"), bad = css("--bad");
  const shade = v => v < 0 ? hexA(bad, .75) : v > 0 ? hexA(acc, v <= th[0] ? .25 : v <= th[1] ? .5 : v <= th[2] ? .75 : 1) : "";
  let h = ""; const stop = GR.semaine.add(GR.semaine.start(end), 1);
  for (let d = new Date(start); d < stop; d = GR.jour.add(d, 1)) {
    if (d > end) { h += `<span class="c out"></span>`; continue; }
    const k = isoD(d), v = day.get(k);
    h += `<span class="c" data-tip="${d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" })} : ${v != null ? fmt(v) + " de bénéfice" : "aucune vente"}" ${v != null ? `style="background:${shade(v)}"` : ""}></span>`;
  }
  $("#heat").innerHTML = h;
  $("#heatLegend").innerHTML = `<span><i style="background:${hexA(bad, .75)}"></i>Perte</span><span>Moins</span>${[.25, .5, .75, 1].map(a => `<i style="background:${hexA(acc, a)};margin:0"></i>`).join("")}<span>Plus</span>`;
}
function renderAlerts(J) {
  const A = []; const now = new Date(); const days = s => { const d = pD(s); return d ? Math.floor((now - d) / 864e5) : 0; };
  const pl = (n, s, p) => n > 1 ? p : s;
  const dorm = J.filter(e => !realize(e) && !(+e.runes > 0) && days(e.achat) > 7);
  if (dorm.length) A.push(["c-warn", "Stock", `${dorm.length} ${pl(dorm.length, "série achetée", "séries achetées")} il y a plus de 7 jours ${pl(dorm.length, "attend", "attendent")} d'être ${pl(dorm.length, "brisée", "brisées")} : ${fmt(dorm.reduce((a, e) => a + (coutT(e)), 0))} kamas immobilisés.`]);
  const unsold = J.filter(e => !isDone(e) && +e.runes > 0 && days(e.brisage) > 5);
  if (unsold.length) A.push(["c-info", "Runes", `${unsold.length} ${pl(unsold.length, "brisage", "brisages")} de plus de 5 jours sans vente saisie : leurs runes ne comptent pas encore dans le bénéfice.`]);
  const est = new Map(S.suivi.map(s => [s.id, statsOf(s).roi]));
  for (const o of byItem(J)) {
    const r = o.rows.sort((a, b) => a.d.localeCompare(b.d));
    if (r.length >= 3) { const last = r[r.length - 1].roi, avg = r.slice(0, -1).reduce((a, x) => a + x.roi, 0) / (r.length - 1);
      if (avg - last > .3) { A.push(["c-bad", "Coefficient", `${o.k} : dernière série à ${pillTxt(last)} contre ${pillTxt(avg)} en moyenne. Le coefficient de brisage baisse peut-être, vérifie-le avant de relancer.`]); continue; } }
    const e = est.get(o.item); if (e != null && o.n >= 2 && e - o.roi > .4) A.push(["c-warn", "Écart", `${o.k} rapporte ${pillTxt(o.roi)} en réel contre ${pillTxt(e)} estimé. Mets à jour sa valeur de brisage.`]);
  }
  const old = new Set(); for (const s of S.suivi) for (const [rid] of recipeOf(s)) { const m = S.maj[rid]; if (!(S.prix[rid] > 0) || !m || days(m) > 7) old.add(rid); }
  const oldR = new Set(); for (const s of S.suivi) for (const [a] of D.fx?.[s.id] || []) { const m = S.rm[a]; if (!(S.rp[a] > 0) || !m || days(m) > 7) oldR.add(a); }
  if (oldR.size && !S.suivi.every(s => +s.brk > 0)) A.push(["c-info", "Runes", `${oldR.size} ${pl(oldR.size, "prix de rune manque ou date", "prix de runes manquent ou datent")} de plus de 7 jours : les brisages estimés en dépendent.`]);
  if (old.size) A.push(["c-info", "Prix", `${old.size} ${pl(old.size, "prix de ressource manque ou date", "prix de ressources manquent ou datent")} de plus de 7 jours. Les estimations en dépendent.`]);
  const recent = new Set(J.filter(e => days(e.achat) <= 14).map(e => e.item));
  const best = S.suivi.map(s => ({ s, ...statsOf(s) })).filter(x => x.ok && x.roi > 0 && !recent.has(x.s.id)).sort((a, b) => b.roi - a.roi)[0];
  if (best) A.push(["c-good", "Opportunité", `${ITEMS.get(best.s.id)?.n} est estimé à ${pillTxt(best.roi)} et n'a pas été crafté depuis 14 jours.`]);
  const dm = new Map(); for (const e of J) { const R = realize(e); if (!R || !R.date.startsWith(today().slice(0, 7))) continue; dm.set(R.date, (dm.get(R.date) || 0) + R.ventes - (coutT(e))); }
  const top = [...dm.entries()].sort((a, b) => b[1] - a[1])[0];
  if (top && top[1] > 0) A.push(["c-good", "Record", `Meilleur jour du mois : ${pD(top[0]).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric" })} avec ${fmt(top[1])} de bénéfice.`]);
  $("#alerts").innerHTML = A.length ? A.slice(0, 7).map(([c, l, t]) => `<li><span class="chip ${c}">${l}</span><span>${esc(t)}</span></li>`).join("") : `<li class="empty">Rien à signaler.</li>`;
}

// ---------------------------------------------------------------- le groupe
function renderGroup() {
  document.querySelectorAll("[data-gg]").forEach(b => b.setAttribute("aria-pressed", b.dataset.gg === ggran));
  const now = new Date();
  const from = ggran === "tout" ? null : GR[ggran].start(now);
  const lab = { semaine: "cette semaine", mois: "ce mois-ci", annee: "cette année", tout: "depuis le début" }[ggran];
  $("#hGrpBar").textContent = "Classement · " + lab;
  const M = membersSorted().filter(([uid]) => !isHidden(uid)).map(([uid, m]) => {
    let ven = 0, cout = 0, n = 0, last = "";
    for (const e of m.journal) {
      const R = realize(e); const dts = [e.achat, e.brisage, e.vente].filter(Boolean).sort(); if (dts.length && dts[dts.length - 1] > last) last = dts[dts.length - 1];
      if (!R) continue; const d = pD(R.date); if (from && (!d || d < from)) continue;
      ven += R.ventes; cout += coutT(e); n++;
    }
    const stock = m.journal.filter(e => !realize(e)).reduce((a, e) => a + (coutT(e)), 0);
    const per = m.journal.filter(e => { const R = realize(e); const d = R && pD(R.date); return R && (!from || (d && d >= from)); });
    const bi = byItem(per)[0];
    return { uid, m, ven, cout, ben: ven - cout, roi: cout ? (ven - cout) / cout : null, n, stock, best: bi, last };
  });
  // personne n'a encore rien vendu : on montre ce que chacun a en cours
  const anySold = membersSorted().some(([uid, m]) => !isHidden(uid) && m.journal.some(e => realize(e)));
  $("#grpEmpty").hidden = anySold; $("#grpBarP").hidden = !anySold; $("#grpChP").hidden = !anySold; document.querySelector("#v-grp .seg").hidden = !anySold;
  if (!anySold) $("#grpEmpty").innerHTML = `<div class="es-t">Personne n'a encore rien vendu</div>
    <p>Le classement et les courbes apparaîtront à la première vente notée. En attendant, voici ce que chacun a en cours :</p>
    <div class="es-m">${M.map(x => `<button type="button" class="es-card" data-gview="${x.uid}"><span class="avatar sm" style="background:${colorOf(x.uid)}">${esc(initials(x.m.p.pseudo))}</span><span><b>${esc(x.m.p.pseudo)}</b><small>${fmt(x.stock)} kamas · ${x.m.journal.filter(e => !realize(e)).length} en cours</small></span></button>`).join("")}</div>`;
  // barres
  const mx = Math.max(1, ...M.map(x => Math.abs(x.ben))); const hasNeg = M.some(x => x.ben < 0);
  const sorted = [...M].sort((a, b) => b.ben - a.ben);
  $("#grpBars").innerHTML = sorted.length ? sorted.map((x, rk) => {
    const w = Math.abs(x.ben) / mx * (hasNeg ? 50 : 100), left = hasNeg ? (x.ben >= 0 ? 50 : 50 - w) : 0;
    return `<div class="gbar" title="${esc(x.m.p.pseudo)} : ${fmt(x.ben)} de bénéfice ${lab}"><span class="rank">${rk + 1}</span><span class="nm">${esc(x.m.p.pseudo)}</span>
      <span class="track">${hasNeg ? '<span class="axis" style="left:50%"></span>' : ""}<span class="fill" style="left:${left}%;width:${Math.max(w, x.ben ? 1 : 0)}%;background:${colorOf(x.uid)}"></span></span>
      <span class="v ${x.ben < 0 ? "neg" : ""}">${fmt(x.ben)}</span></div>`; }).join("") : '<p class="empty">Aucun membre pour l\'instant.</p>';
  // tableau
  $("#grpRows").innerHTML = M.map(x => `<tr data-uid="${x.uid}">
    <td class="l"><div class="mname"><span class="avatar" style="background:${colorOf(x.uid)}">${esc(initials(x.m.p.pseudo))}</span><span>${esc(x.m.p.pseudo)}${x.uid === ME ? '<span class="you">moi</span>' : ""}<small>${esc(x.m.p.serveur || "")}</small></span></div></td>
    <td class="m">${fmt(x.stock)}</td>
    <td class="m ${x.ben < 0 ? "neg" : x.ben > 0 ? "pos" : ""}">${fmt(x.ben)}</td><td class="m">${fmt(x.ven)}</td>
    <td>${x.roi != null ? `<span class="pill ${pillCls(x.roi)}">${pillTxt(x.roi)}</span>` : "–"}</td>
    <td class="m">${x.n}</td>
    <td class="l">${x.best ? `${esc(x.best.k)} <span class="note">${pillTxt(x.best.roi)}</span>` : "–"}</td>
    <td class="l note">${x.last ? fdate(x.last) : "–"}</td></tr>`).join("");
  // courbes cumulées 12 semaines
  killChart("grp"); if (!window.Chart || !anySold) return;
  const G = GR.semaine, cur = G.start(now); const wk = []; for (let k = 11; k >= 0; k--) wk.push(G.add(cur, -k));
  const ds = membersSorted().map(([uid, m]) => {
    const per = wk.map(() => 0);
    for (const e of m.journal) { const R = realize(e); if (!R) continue; const d = pD(R.date); if (!d) continue; const i = wk.findIndex((w, j) => d >= w && (j === wk.length - 1 || d < wk[j + 1])); if (i >= 0) per[i] += R.ventes - (coutT(e)); }
    let s = 0; const c = colorHex(uid);
    return { label: m.p.pseudo, data: per.map(v => Math.round(s += v)), borderColor: c, backgroundColor: c, borderWidth: 2, pointRadius: 3, pointHoverRadius: 6, pointBorderColor: css("--surface"), pointBorderWidth: 1.5, tension: .2 };
  });
  $("#grpLegend").innerHTML = membersSorted().map(([uid, m]) => `<span><i style="background:${colorOf(uid)}"></i>${esc(m.p.pseudo)}</span>`).join("");
  const { tip, grid, anim } = chartBase();
  charts.grp = new Chart($("#chGrp"), { type: "line", data: { labels: wk.map(w => w.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })), datasets: ds },
    options: { responsive: true, maintainAspectRatio: false, animation: anim, interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: false }, tooltip: { ...tip, displayColors: true, boxPadding: 4, callbacks: { title: it => "Semaine du " + wk[it[0].dataIndex].toLocaleDateString("fr-FR", { day: "numeric", month: "long" }), label: it => `${it.dataset.label} : ${fmt(it.raw)}` } } },
      scales: { x: { grid: { display: false }, ticks: { maxRotation: 0 } }, y: { grid, suggestedMin: 0, suggestedMax: 1000, border: { display: false }, ticks: { padding: 8, precision: 0, callback: v => kfmt(v) } } } } });
}
$("#grpRows").addEventListener("click", e => { const tr = e.target.closest("[data-uid]"); if (!tr) return; setView(tr.dataset.uid); setTab("dash"); window.scrollTo({ top: 0, behavior: "smooth" }); });
document.querySelectorAll("[data-gg]").forEach(b => b.addEventListener("click", () => { ggran = b.dataset.gg; lsSet("ggran", ggran); renderGroup(); }));

// ---------------------------------------------------------------- recherche d'items
let hits = [], hl = 0;
function search(v) {
  const f = norm(v.trim()); const box = $("#qres");
  if (f.length < 2) { box.hidden = true; return; }
  const toks = f.split(/\s+/);
  hits = D.items.filter(it => toks.every(t => it.nt.includes(t))).slice(0, 14); hl = 0;
  box.innerHTML = hits.length ? hits.map((it, i) => `<li data-add="${it.id}" class="${i === 0 ? "hl" : ""}"><span>${esc(it.n)}${S.suivi.some(s => s.id === it.id) ? " ✓" : ""}</span><small>Niv. ${it.l} · ${esc(D.types[it.t] || "")}</small></li>`).join("") : `<li class="note">Aucun item craftable trouvé</li>`;
  box.hidden = false;
}
function addItem(id) {
  if (!isMe()) return;
  const it = ITEMS.get(id); $("#qres").hidden = true; $("#q").value = "";
  if (S.suivi.some(s => s.id === id)) { toast(`${it.n} est déjà suivi`); return; }
  S.suivi.push({ id, brk: 0 }); open.add(id); Store.saveSuivi(); render(); toast(`${it.n} ajouté`);
}
$("#q").addEventListener("input", e => search(e.target.value));
$("#q").addEventListener("keydown", e => {
  const box = $("#qres"); if (box.hidden || !hits.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); hl = (hl + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; [...box.children].forEach((li, i) => li.classList.toggle("hl", i === hl)); }
  if (e.key === "Enter") { e.preventDefault(); addItem(hits[hl].id); }
  if (e.key === "Escape") box.hidden = true;
});
$("#qres").addEventListener("mousedown", e => { const li = e.target.closest("[data-add]"); if (li) { e.preventDefault(); addItem(+li.dataset.add); } });
$("#q").addEventListener("blur", () => setTimeout(() => $("#qres").hidden = true, 120));

// ---------------------------------------------------------------- saisie
// Re-rendu après « change » : on attend que le focus soit arrivé dans la case cliquée,
// sinon la case serait reconstruite sous le curseur et la saisie partirait dans le vide.
let defT; function deferRender() { clearTimeout(defT); defT = setTimeout(() => { clearTimeout(softT); render(); }, 0); }
let softT; function softCrafts() { clearTimeout(softT); softT = setTimeout(() => { if (tab === "crafts") { renderCrafts(); applyRO(); } }, 450); }
// prix des ressources par lot : on stocke toujours le prix d'UNE unité, les autres colonnes en découlent
const LOTS = [1, 10, 100, 1000];
const lotFmt = v => (v >= 100 ? Math.round(v) : Math.round(v * 100) / 100).toLocaleString("fr-FR", { maximumFractionDigits: 2 }).replace(/\u202f/g, "\u00a0");
function lotParse(t) {
  t = String(t).replace(/[\s\u00a0\u202f]/g, "").replace(/,/g, ".").toLowerCase().replace(/(\d+(?:\.\d+)?)k/g, (m, a) => a * 1e3).replace(/(\d+(?:\.\d+)?)m/g, (m, a) => a * 1e6);
  if (!t) return 0; const m = t.match(/^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/); if (!m) return null;
  return m[2] ? (+m[2] > 0 ? +m[1] / +m[2] : null) : +m[1];
}
document.addEventListener("input", e => {
  const t = e.target; if (!t.dataset?.lot || !isMe()) return;
  const rid = t.dataset.lot, n = +t.dataset.mult, v = lotParse(t.value); if (v == null) return; // saisie en cours (ex. « 512000/ »)
  const unit = v / n; setPrice(rid, unit);
  document.querySelectorAll(`[data-lot="${rid}"]`).forEach(o => { if (o !== t) o.value = unit > 0 ? lotFmt(unit * +o.dataset.mult) : ""; o.classList.toggle("miss", !(unit > 0)); o.classList.remove("grp"); });
});
document.addEventListener("change", e => { const t = e.target; if (t.dataset?.lot && isMe()) deferRender(); });
function setPrice(rid, v) {
  pendingPrix.add("prix:" + rid); const n = +v || 0;
  // historique des prix (un prix par jour, les 30 derniers) : sert à prévenir quand j'achète plus cher que d'habitude
  if (!S.ph) S.ph = {};
  let h = (S.ph[rid] || []).slice(); const old = +S.prix[rid], oldD = S.maj[rid];
  if (!h.length && old > 0 && oldD && oldD !== today()) h.push([oldD, old]);
  h = h.filter(([d]) => d !== today()); if (n > 0) h.push([today(), n]);
  if (h.length) S.ph[rid] = h.slice(-30); else delete S.ph[rid];
  if (n > 0) S.prix[rid] = n; else delete S.prix[rid]; S.maj[rid] = today();
  later("prix", () => Store.savePrix());
}
function setRuneP(a, v) { pendingPrix.add("rp:" + a); const n = +v || 0; if (n > 0) S.rp[a] = n; else delete S.rp[a]; S.rm[a] = today(); later("prix", () => Store.savePrix()); }
function setRunePts(a, v) { pendingPrix.add("rpt:" + a); const n = Math.max(1, Math.round(+v || 0)); if (n !== D.stats[a]?.[2]) S.rpt[a] = n; else delete S.rpt[a]; later("prix", () => Store.savePrix()); }
function setCfg(k, v) { pendingPrix.add("cfg:"); S.cfg = { ...S.cfg, [k]: v }; later("prix", () => Store.savePrix()); }
document.addEventListener("input", e => {
  const t = e.target;
  if (t.id === "maxq" || t.id === "dropPct") { lsSet(t.id, t.value); return; }
  if (t.id === "rq") { rfilter = t.value; renderRes(); applyRO(); return; }
  if (!isMe()) return;
  if (t.dataset.price) { setPrice(t.dataset.price, t.value); t.classList.toggle("miss", !(+t.value > 0)); if (tab === "crafts") softCrafts(); return; }
  if (t.dataset.runep) { setRuneP(t.dataset.runep, t.value); t.classList.toggle("miss", !(+t.value > 0)); if (tab === "crafts") softCrafts(); return; }
  if (t.dataset.runepts) { setRunePts(t.dataset.runepts, t.value); return; }
  if (t.dataset.xp) { pendingPrix.add("xp:" + t.dataset.xp); const n = +t.value || 0; if (n > 0) S.xp[t.dataset.xp] = n; else delete S.xp[t.dataset.xp]; later("prix", () => Store.savePrix()); return; }
  if (t.dataset.ipa || t.dataset.ipv) { const k = t.dataset.ipa ? "pa" : "pv", s = S.suivi.find(x => x.id === +(t.dataset.ipa || t.dataset.ipv)); s[k] = +t.value || 0; s[k === "pa" ? "ma" : "mv"] = today(); saveSuiviLater(); softCrafts(); return; }
  if (t.dataset.coef) { const s = S.suivi.find(x => x.id === +t.dataset.coef); if (t.value === "") delete s.coef; else s.coef = Math.min(4000, Math.max(0, +t.value || 0)); t.classList.toggle("miss", t.value === ""); saveSuiviLater(); softCrafts(); return; }
  if (t.id === "cfgTaxe") { setCfg("taxe", Math.min(50, Math.max(0, +t.value || 0))); return; }
  if (t.dataset.brk) { const s = S.suivi.find(x => x.id === +t.dataset.brk); s.brk = +t.value || 0; saveSuiviLater(); softCrafts(); return; }
  if (t.dataset.rq) { const s = S.suivi.find(x => x.id === +t.dataset.rq); if (!s.r) s.r = recipeOf(s).map(([i, q]) => ({ i, q })); s.r[+t.dataset.k].q = Math.max(1, +t.value || 1); saveSuiviLater(); softCrafts(); return; }
  if (t.dataset.j) {
    const f = t.dataset.f; const v = (f === "achat" || f === "brisage" || f === "vente") ? t.value : (+t.value || 0);
    const e0 = S.journal.find(j => j._id === t.dataset.j); if (e0) e0[f] = v;
    Store.updJr(t.dataset.j, { [f]: v }); return;
  }
  if (t.id === "jQty" && !$("#jCost").dataset.touched) prefillCost();
  if (t.id === "jCost") t.dataset.touched = "1";
});
document.addEventListener("change", e => {
  const t = e.target;
  if (t.dataset.price || t.dataset.brk || t.dataset.rq || t.dataset.runep || t.dataset.runepts || t.dataset.coef || t.dataset.ipa || t.dataset.ipv || t.dataset.xp || t.id === "cfgTaxe") deferRender();
  if (t.dataset.rec && isMe()) { pendingPrix.add("rec:" + t.dataset.rec); if (t.checked) S.rec[t.dataset.rec] = true; else delete S.rec[t.dataset.rec]; Store.savePrix(); render(); }
  if (t.id === "cfgRecolte" && isMe()) { setCfg("recolte", t.value); Store.savePrix(); render(); }
  if (t.dataset.j) setTimeout(() => { renderJr(); applyRO(); }, 0);
  if (t.id === "jItem") { delete $("#jCost").dataset.touched; prefillStrat(); prefillCost(); }
  if (t.id === "jSrc") { delete $("#jCost").dataset.touched; prefillCost(); }
});
$("#crafts").addEventListener("click", e => {
  const t = e.target; if (t.closest("input")) return;
  const del = t.closest("[data-del]");
  if (del) { if (!isMe()) return; const id = +del.dataset.del; const it = ITEMS.get(id); S.suivi = S.suivi.filter(s => s.id !== id); open.delete(id); Store.saveSuivi(); render(); toast(`${it ? it.n : "Item"} retiré`); return; }
  const rd = t.closest("[data-rdel]");
  if (rd) { if (!isMe()) return; const s = S.suivi.find(x => x.id === +rd.dataset.rdel); if (!s.r) s.r = recipeOf(s).map(([i, q]) => ({ i, q })); s.r.splice(+rd.dataset.k, 1); Store.saveSuivi(); render(); return; }
  const rr = t.closest("[data-rreset]");
  if (rr) { if (!isMe()) return; const s = S.suivi.find(x => x.id === +rr.dataset.rreset); delete s.r; Store.saveSuivi(); render(); toast("Recette du jeu restaurée"); return; }
  const sb = t.closest("[data-serie]"); if (sb) { quickSerie(+sb.dataset.serie); return; }
  const fx = t.closest("[data-fix]"); if (fx) { openMarketFor(+fx.dataset.fix, fx.dataset.seg); return; }
  const tr = t.closest("tr.item"); if (tr) { const id = +tr.dataset.id; open.has(id) ? open.delete(id) : open.add(id); renderCrafts(); applyRO(); }
});
function jErr(m) { let el = $("#jErr"); if (!el) { el = document.createElement("p"); el.id = "jErr"; el.className = "err"; el.setAttribute("role", "alert"); $("#jform").after(el); } el.textContent = m; el.hidden = !m; }
$("#jform").addEventListener("submit", e => {
  e.preventDefault(); if (!isMe()) return; const id = +$("#jItem").value; if (!id) { jErr("Ajoute d'abord un item dans Crafts suivis : le journal ne liste que tes items suivis."); return; }
  const it = ITEMS.get(id); const qte = Math.max(1, +$("#jQty").value || 1); const cout = +$("#jCost").value || 0;
  if (!cout) { jErr("Indique le coût total de la série (les prix des ressources de cet item ne sont pas tous renseignés, donc il n'a pas pu être calculé)."); $("#jCost").classList.add("miss"); $("#jCost").focus(); return; }
  jErr(""); $("#jCost").classList.remove("miss");
  Store.addJr({ item: id, nom: it.n, qte, cout, achat: $("#jBuy").value || today(), brisage: "", runes: 0, vente: "", encaisse: 0, src: $("#jSrc").value, dest: $("#jDest").value });
  delete $("#jCost").dataset.touched; $("#jQty").value = 1; prefillCost(); toast("Série ajoutée au journal");
});
$("#jr").addEventListener("click", e => {
  const ed = e.target.closest("[data-jedit]"); if (ed) { const id = ed.dataset.jedit; openJ.has(id) ? openJ.delete(id) : openJ.add(id); renderJr(); applyRO(); return; }
  const q = e.target.closest("[data-quick]"); if (q && isMe()) { quickJr(q.dataset.jid, q.dataset.quick); return; }
  const b = e.target.closest("[data-jdel]"); if (!b || !isMe()) return;
  if (b.dataset.armed) { Store.delJr(b.dataset.jdel); toast("Ligne supprimée"); return; }
  b.dataset.armed = "1"; b.textContent = "Supprimer ?"; b.style.color = "var(--bad)";
  setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = "×"; b.style.color = ""; } }, 3000);
});
document.querySelectorAll("[data-g]").forEach(b => b.addEventListener("click", () => { gran = b.dataset.g; lsSet("gran", gran); renderDash(); }));
$("#demoToggle").addEventListener("click", () => { demoOn = false; renderDash(); });

// ---------------------------------------------------------------- export / import
$("#btnData").addEventListener("click", () => { $("#dataPanel").hidden = !$("#dataPanel").hidden; });
$("#btnDataClose").addEventListener("click", () => { $("#dataPanel").hidden = true; });
$("#btnExport").addEventListener("click", () => {
  const me = member(ME);
  const data = { format: "atelier-brisage", version: 1, exporte: new Date().toISOString(), pseudo: MYPROFILE.pseudo, suivi: me.suivi, prix: { p: me.prix, m: me.maj, rp: me.rp, rm: me.rm, rpt: me.rpt, r: me.rec, cfg: me.cfg }, journal: me.journal.map(({ _id, ...e }) => e), brisages: me.bris };
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }));
  a.download = `atelier-brisage-${MYPROFILE.pseudo}-${today()}.json`; document.body.appendChild(a); a.click(); a.remove();
  toast("Fichier exporté");
});
$("#fileImport").addEventListener("change", async e => {
  const f = e.target.files[0]; if (!f) return; e.target.value = "";
  try {
    await importData(JSON.parse(await f.text()));
  } catch (x) { console.error(x); toast("Fichier non reconnu : importe un fichier exporté par l'Atelier de brisage"); }
});
async function importData(d) {
    if (d.format !== "atelier-brisage") throw new Error("format");
    const me = member(ME); let ni = 0, nj = 0;
    for (const s of d.suivi || []) { if (!me.suivi.some(x => x.id === s.id)) { me.suivi.push({ ...s }); ni++; } }
    if (d.prix?.p) { Object.assign(me.prix, d.prix.p); Object.assign(me.maj, d.prix.m || {}); Object.assign(me.rp, d.prix.rp || {}); Object.assign(me.rm, d.prix.rm || {}); Object.assign(me.rpt, d.prix.rpt || {}); Object.assign(me.rec, d.prix.r || {}); if (d.prix.cfg) me.cfg = { ...me.cfg, ...d.prix.cfg }; }
    const wasView = VIEW; VIEW = ME; S = me;
    Store.saveSuivi(); Store.savePrix();
    for (const j of d.journal || []) { const { _id, ...x } = j; me.journal.push({ _id: db.collection("x").doc().id, ...x }); nj++; }
    if (nj) Store.saveJournal();
    const nb = (d.brisages || []).filter(b => !me.bris.some(x => x._id === b._id)); if (nb.length) { me.bris.push(...nb.map(b => ({ ...b }))); Store.saveBris(); }
    VIEW = wasView; S = member(VIEW); render();
    toast(`Import terminé : ${ni} item(s), ${nj} série(s)`);
}

// ---------------------------------------------------------------- saisie rapide
// « Lancer » : fenêtre pour dire « aujourd'hui je fais N exemplaires de cet item, de cette façon »
let launchId = null;
function quickSerie(id, qty) {
  if (!isMe()) return; const s = S.suivi.find(x => x.id === id) || { id, brk: 0 }; const it = ITEMS.get(id); if (!it) return;
  const st = statsOf(s), b = st.best || stratOf("craft", "brisage");
  launchId = id; $("#lItem").innerHTML = `<b>${esc(it.n)}</b><small>Niv. ${it.l} · ${esc(D.types[it.t] || "")}</small>`;
  $("#lQty").value = qty || 1; $("#lSrc").value = b.src; $("#lDest").value = b.dest; delete $("#lCost").dataset.touched;
  launchCalc(); $("#launchPanel").hidden = false; $("#lQty").focus(); $("#lQty").select();
}
function launchCalc() {
  const id = launchId, s = S.suivi.find(x => x.id === id) || { id, brk: 0 }, st = statsOf(s);
  const q = Math.max(1, Math.round(+$("#lQty").value || 1)), o = st.opts.find(x => x.src === $("#lSrc").value && x.dest === $("#lDest").value);
  if (!$("#lCost").dataset.touched) $("#lCost").value = o.in != null ? Math.round(o.in * q) : "";
  const cost = +$("#lCost").value || 0, back = o.out != null ? o.out * q : null;
  $("#lSum").innerHTML = `<div class="tot"><span>Tu paies</span><b>${cost ? fmt(cost) : "?"}</b>${o.in == null ? `<small class="note">${o.src === "achat" ? "prix d'achat inconnu" : "prix de ressources manquants"}</small>` : ""}</div>
    <div class="tot"><span>Tu devrais récupérer</span><b>${back != null ? fmt(back) : "?"}</b>${o.out == null ? `<small class="note">${o.dest === "revente" ? "prix de revente inconnu" : "prix des runes manquants"}</small>` : ""}</div>
    <div class="tot big"><span>Bénéfice attendu</span><b>${back != null && cost ? (back - cost > 0 ? "+" : "") + fmt(back - cost) : "?"}</b></div>
    ${st.best && st.best.k !== o.k ? `<p class="note" style="grid-column:1/-1">Le meilleur choix pour cet item est « ${stratTxt(st.best)} ».</p>` : ""}`;
}
["lQty", "lSrc", "lDest"].forEach(k => $("#" + k).addEventListener("input", launchCalc));
["lSrc", "lDest"].forEach(k => $("#" + k).addEventListener("change", () => { delete $("#lCost").dataset.touched; launchCalc(); }));
$("#lCost").addEventListener("input", () => { $("#lCost").dataset.touched = "1"; launchCalc(); });
$("#launchPanel").addEventListener("click", e => { if (e.target.id === "launchPanel" || e.target.closest("[data-close]")) $("#launchPanel").hidden = true; });
$("#lForm").addEventListener("submit", e => {
  e.preventDefault(); const id = launchId, it = ITEMS.get(id); const q = Math.max(1, Math.round(+$("#lQty").value || 1)); const cout = Math.round(+$("#lCost").value || 0);
  if (!S.suivi.some(x => x.id === id)) { S.suivi.push({ id, brk: 0 }); Store.saveSuivi(); }
  Store.addJr({ item: id, nom: it.n, qte: q, cout, achat: today(), brisage: "", runes: 0, vente: "", encaisse: 0, src: $("#lSrc").value, dest: $("#lDest").value });
  $("#launchPanel").hidden = true;
  toast(`${q} × ${it.n} lancé${q > 1 ? "s" : ""} : à retrouver dans Mes crafts`);
});
// ----- mise en vente (taxe payée à chaque fois) et ventes partielles
let sellJ = null, sellMode = "vente";
const nowDT = () => { const d = new Date(); return `${isoD(d)}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const fdt = d => d ? `${fdate(String(d).slice(0, 10))}${String(d).length > 10 ? " " + String(d).slice(11, 16) : ""}` : "";
function openSell(jid, mode) {
  const e = S.journal.find(j => j._id === jid); if (!e) return; sellJ = e; sellMode = mode;
  const rev = stratOf(e.src, e.dest).dest === "revente", s = S.suivi.find(x => x.id === e.item), left = Math.max(0, (e.qte || 1) - vendusQ(e));
  const lastP = [...(e.mev || [])].reverse().find(m => m.p)?.p || +s?.pv || "";
  $("#sT").textContent = mode === "mev" ? (+e.lv > 0 ? "Baisser le prix" : "Mettre en vente") : "J'ai vendu";
  $("#sItem").innerHTML = `<b>${esc(e.nom)}</b><small>${rev ? `${left} sur ${e.qte || 1} pas encore vendu${left > 1 ? "s" : ""}` : "Runes du brisage"}${+e.frais > 0 ? ` · ${fmt(+e.frais)} de taxes déjà payées` : ""}</small>`;
  $("#sRev").hidden = !rev; $("#sRun").hidden = rev; $("#sAllW").hidden = rev || mode === "mev";
  $("#sQ").value = left || 1; $("#sQ").max = left || 1; $("#sP").value = lastP ? lotFmt(lastP) : "";
  $("#sK").value = mode === "mev" ? (+e.runes > 0 ? lotFmt(+e.runes) : "") : (+e.lv > 0 ? lotFmt(+e.lv) : ""); $("#sAll").checked = false;
  $("#sD").value = nowDT(); $("#sDW").hidden = false;
  $("#sKl").textContent = mode === "mev" ? "Valeur mise en vente (toutes les runes)" : "Kamas reçus";
  $("#sPl").textContent = mode === "mev" ? "Nouveau prix unitaire" : "Prix de vente unitaire";
  $("#sQl").textContent = mode === "mev" ? "Combien en vente" : "Combien vendus";
  sellCalc(); $("#sellPanel").hidden = false; (rev ? (mode === "mev" ? $("#sP") : $("#sQ")) : $("#sK")).focus();
}
function sellVals() {
  const e = sellJ, rev = stratOf(e.src, e.dest).dest === "revente", t = taxe();
  const q = rev ? Math.max(1, Math.round(+$("#sQ").value || 1)) : 0, p = rev ? (lotParse($("#sP").value) || 0) : 0;
  const v = rev ? q * p : (lotParse($("#sK").value) || 0);
  if (sellMode === "mev") return { rev, q, p, v, fee: Math.round(v * t) };
  const covered = Math.min(v, +e.lv || 0), fee = Math.round((v - covered) * t); // vendu sans mise en vente enregistrée : on compte la taxe
  return { rev, q, p, v, fee, covered };
}
function sellCalc() {
  if (!sellJ) return; const x = sellVals(), e = sellJ;
  $("#sSum").innerHTML = sellMode === "mev"
    ? `<div class="tot"><span>Taxe à payer (${Math.round(taxe() * 1000) / 10} %)</span><b>${fmt(x.fee)}</b></div><div class="tot"><span>Taxes de cette série</span><b>${fmt((+e.frais || 0) + x.fee)}</b></div>`
    : `<div class="tot"><span>Encaissé</span><b>${fmt(x.v)}</b></div><div class="tot"><span>Taxe en plus</span><b>${x.fee ? fmt(x.fee) : "déjà payée"}</b></div><div class="tot big"><span>Total encaissé</span><b>${fmt((+e.encaisse || 0) + x.v)}</b></div>`;
}
["sQ", "sP", "sK"].forEach(k => $("#" + k).addEventListener("input", sellCalc));
$("#sellPanel").addEventListener("click", e => { if (e.target.id === "sellPanel" || e.target.closest("[data-close]")) $("#sellPanel").hidden = true; });
$("#sForm").addEventListener("submit", ev => {
  ev.preventDefault(); const e = sellJ; if (!e || !isMe()) return; const x = sellVals(); const d = $("#sD").value || nowDT();
  if (!(x.v > 0)) { $("#sSum").insertAdjacentHTML("afterbegin", `<p class="neg" style="grid-column:1/-1;margin:0">Indique un prix.</p>`); return; }
  const patch = {};
  if (sellMode === "mev") {
    patch.mev = [...(e.mev || []), { d, ...(x.rev ? { q: x.q, p: x.p } : {}), v: Math.round(x.v), f: x.fee }];
    patch.frais = (+e.frais || 0) + x.fee; patch.lv = Math.round(x.v);
    toast(`Mis en vente · taxe ${fmt(x.fee)}`);
  } else {
    const ventes = [...(e.ventes || []), { d, ...(x.rev ? { q: x.q, p: x.p } : {}), k: Math.round(x.v) }];
    patch.ventes = ventes; patch.encaisse = (+e.encaisse || 0) + Math.round(x.v); patch.vente = d.slice(0, 10);
    patch.frais = (+e.frais || 0) + x.fee; patch.lv = Math.max(0, Math.round((+e.lv || 0) - x.covered));
    const all = x.rev ? vendusQ({ ventes }) >= (e.qte || 1) : $("#sAll").checked;
    patch.fini = all;
    toast(all ? `Série terminée · ${fmt(patch.encaisse)} encaissés` : `Vente notée · ${x.rev ? `${vendusQ({ ventes })}/${e.qte || 1} vendus` : "il reste des runes"}`);
  }
  Object.assign(e, patch); Store.updJr(e._id, patch); $("#sellPanel").hidden = true; render();
});
function quickJr(jid, kind) {
  const e = S.journal.find(j => j._id === jid); if (!e) return;
  if (kind === "brise") {
    const s = S.suivi.find(x => x.id === e.item); const st = s ? statsOf(s) : null;
    const runes = st && st.gross ? Math.round(st.gross * (e.qte || 1)) : 0;
    const patch = { brisage: today(), ...(runes ? { runes } : {}) }; Object.assign(e, patch); Store.updJr(jid, patch); renderJr(); applyRO();
    if (!runes) { const el = document.getElementById("jruns-" + jid) || document.getElementById("jrunes-" + jid); el?.focus(); toast("Brisé aujourd'hui : saisis la valeur des runes"); }
    else toast(`Brisé aujourd'hui · runes estimées ${fmt(runes)}`);
  } else openSell(jid, kind === "mev" ? "mev" : "vente");
}

// ---------------------------------------------------------------- clavier façon tableur
// Tab / Entrée : case suivante dans la même colonne · Maj+Tab / Maj+Entrée : case précédente
// ↑ / ↓ : idem dans les cases numériques
function colCells(el) {
  const col = el.dataset.col; const scope = el.closest("table, .recipe") || document;
  return [...scope.querySelectorAll(`[data-col="${CSS.escape(col)}"]`)].filter(x => !x.disabled && x.offsetParent !== null);
}
document.addEventListener("keydown", e => {
  const el = e.target;
  if (el.matches?.("input[data-col]") && !e.altKey && !e.ctrlKey && !e.metaKey) {
    const isNum = el.type === "number";
    let dir = 0;
    if (e.key === "Tab" || e.key === "Enter") dir = e.shiftKey ? -1 : 1;
    else if (isNum && e.key === "ArrowDown") dir = 1; else if (isNum && e.key === "ArrowUp") dir = -1;
    if (dir) {
      const cells = colCells(el); const i = cells.indexOf(el); const nx = cells[i + dir];
      if (nx) { e.preventDefault(); el.dispatchEvent(new Event("change", { bubbles: true })); const target = document.getElementById(nx.id) || nx; target.focus(); try { target.select(); } catch (x) { } return; }
      if (e.key === "Enter") { e.preventDefault(); el.blur(); return; }
    }
  }
  // raccourcis globaux (hors saisie)
  if (el.matches?.("input,select,textarea") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!$("#app") || $("#app").hidden) return;
  const k = e.key;
  if (["0", "1", "2", "3", "4", "5"].includes(k)) { setTab(["home", "calc", "crafts", "hist", "dash", "grp"][+k]); e.preventDefault(); }
  else if (k === "/") { e.preventDefault(); if (!isMe()) setView(ME); setTab("crafts"); $("#q").focus(); }
  else if (k === "n" || k === "N") { e.preventDefault(); if (!isMe()) setView(ME); setTab("calc"); $("#cSearch").focus(); }
  else if (k === "?") { e.preventDefault(); $("#helpPanel").hidden = false; }
  else if (k === "Escape") { $("#helpPanel").hidden = true; }
  else if ((k === "b" || k === "v") && tab === "jr" && isMe()) {
    const btn = el.closest?.("tr")?.querySelector(`[data-quick="${k === "b" ? "brise" : "vendu"}"]`); if (btn) { e.preventDefault(); btn.click(); }
  }
});
document.querySelectorAll("[data-mk]").forEach(b => b.addEventListener("click", () => { missDirty(); mkSeg = b.dataset.mk; lsSet("mkSeg", mkSeg); renderRes(); applyRO(); }));
document.querySelectorAll("[data-jf]").forEach(b => b.addEventListener("click", () => { jFilter = b.dataset.jf; lsSet("jFilter", jFilter); renderJr(); applyRO(); }));
$("#mkItem").addEventListener("change", () => { missDirty(); renderRes(); applyRO(); });
$("#mkMissing").addEventListener("change", () => { missDirty(); renderRes(); applyRO(); });
$("#startHide").addEventListener("click", () => { lsSet("startHidden", "1"); $("#startCard").hidden = true; });
$("#v-home").addEventListener("click", e => {
  const g = e.target.closest("[data-goto]"); if (g) { const t = g.dataset.goto; if (t === "res") { missDirty(); $("#mkMissing").checked = true; } setTab(t); window.scrollTo({ top: 0 }); return; }
  const q = e.target.closest("[data-hquick]"); if (q && isMe()) { quickJr(q.dataset.jid, q.dataset.hquick); if (q.dataset.hquick === "brise") render(); return; }
  const l = e.target.closest("[data-launch-h]"); if (l && isMe()) { quickSerie(+l.dataset.launchH, +l.dataset.q || 1); return; }
});
["petFrom", "petTo"].forEach(k => { const v = lsGet(k); if (v) $("#" + k).value = v; $("#" + k).addEventListener("input", e => { lsSet(k, e.target.value); renderPet(); }); });
$("#pq").addEventListener("input", e => petSearch(e.target.value));
$("#pq").addEventListener("keydown", e => { if (e.key === "Enter" && phits.length) { e.preventDefault(); petAdd(phits[phl][0]); } if (e.key === "Escape") $("#pqres").hidden = true; });
$("#pqres").addEventListener("mousedown", e => { const li = e.target.closest("[data-padd]"); if (li) { e.preventDefault(); petAdd(li.dataset.padd); } });
$("#pq").addEventListener("blur", () => setTimeout(() => $("#pqres").hidden = true, 120));
$("#pet").addEventListener("click", e => { const d = e.target.closest("[data-pldel]"); if (!d || !isMe()) return; S.pl = S.pl.filter(x => String(x) !== d.dataset.pldel); pendingPrix.add("pl:"); Store.savePrix(); render(); });
// ----- import d'une table d'XP collée (wiki, tableur…) : « nom  nombre » par ligne
function parseXpTable(txt) {
  const fr = new Map(), en = new Map();
  for (const [id, n] of Object.entries(D.allres || {})) fr.set(norm(n).replace(/\s+/g, " "), id);
  for (const [id, n] of Object.entries(D.allres_en || {})) en.set(norm(n).replace(/\s+/g, " "), id);
  const idOf = t => { const k = norm(String(t)).replace(/\s+/g, " ").trim(); return fr.get(k) || en.get(k); };
  const numOf = t => { let x = String(t).replace(/ |\s|xp/gi, ""); if (!/^-?\d[\d.,]*$/.test(x)) return null; if (/,\d+$/.test(x) && !/\.\d+$/.test(x)) x = x.replace(/\./g, "").replace(",", "."); else x = x.replace(/,/g, ""); const v = parseFloat(x); return isFinite(v) ? v : null; };
  const ok = {}, miss = []; let xpCol = -1;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/ /g, " ").trim(); if (!line) continue;
    let cells = line.includes("\t") ? line.split("\t") : /[;|]/.test(line) ? line.split(/[;|]/) : line.split(/\s{2,}/);
    cells = cells.map(c => c.trim());
    // ligne d'en-tête : repérer la colonne de l'XP
    const h = cells.findIndex(c => /^(xp|exp|experience|expérience)\b/i.test(c) || /\bxp\b/i.test(c));
    if (h >= 0 && !cells.some(c => idOf(c))) { xpCol = h; continue; }
    // format « XP <tab> nom1, nom2, nom3 » (table du Dofus Wiki) : plusieurs ressources par ligne
    const multi = cells.length === 2 && numOf(cells[0]) != null && cells[1].includes(",") ? cells[1].split(/,\s*/).map(x => x.trim()).filter(Boolean) : null;
    if (multi) { const v0 = numOf(cells[0]); for (const n of multi) { const x = idOf(n); if (x && v0 > 0) ok[x] = v0; else if (!x) miss.push(n); } continue; }
    let id = null, ni = -1;
    for (let i = 0; i < cells.length && !id; i++) { const x = idOf(cells[i]); if (x) { id = x; ni = i; } }
    let v = null;
    if (id) {
      if (xpCol >= 0 && cells.length > xpCol) v = numOf(cells[xpCol]);
      if (v == null) for (let i = cells.length - 1; i > ni; i--) { const x = numOf(cells[i]); if (x != null) { v = x; break; } }
    } else if (cells.length === 1) {
      const m = line.match(/^(.*\S)\s+(-?\d[\d\s.,]*)\s*(xp)?$/i);
      if (m) { id = idOf(m[1]); v = numOf(m[2]); if (!id) { miss.push(m[1]); continue; } }
    } else { const nm0 = cells.find(c => c && numOf(c) == null); if (nm0 && cells.some(c => numOf(c) != null)) miss.push(nm0); continue; }
    if (id && v == null && ni > 0) for (let i = ni - 1; i >= 0; i--) { const x = numOf(cells[i]); if (x != null) { v = x; break; } }
    if (id && v > 0) ok[id] = v;
  }
  return { ok, miss };
}
$("#btnXpImport").addEventListener("click", () => { $("#xpReport").textContent = ""; $("#xpPanel").hidden = false; $("#xpText").focus(); });
$("#xpPanel").addEventListener("click", e => { if (e.target.id === "xpPanel" || e.target.closest("[data-close]")) $("#xpPanel").hidden = true; });
$("#xpDo").addEventListener("click", () => {
  if (!isMe()) return; const { ok, miss } = parseXpTable($("#xpText").value); const n = Object.keys(ok).length;
  if (!n) { $("#xpReport").innerHTML = `<span class="neg">Aucune ligne reconnue.</span> Chaque ligne doit contenir le nom d'une ressource puis son XP.`; return; }
  S.xw = { ...S.xw, ...ok }; S.xws = $("#xpSrc").value.trim().slice(0, 120); pendingPrix.add("xw:"); Store.savePrix(); render();
  $("#xpReport").innerHTML = `<b class="pos">${n} ressource${n > 1 ? "s" : ""} importée${n > 1 ? "s" : ""}.</b>${miss.length ? ` ${miss.length} ligne(s) non reconnue(s) : ${esc(miss.slice(0, 8).join(", "))}${miss.length > 8 ? "…" : ""}` : ""}`;
  toast(`${n} XP importées dans la table des familiers`);
});
$("#petAll").addEventListener("change", () => renderPet());
$("#pf").addEventListener("input", () => renderPet());
["maxq", "dropPct"].forEach(k => { const v = lsGet(k); if (v) $("#" + k).value = v; });
$("#advToggle").addEventListener("change", e => { document.body.classList.toggle("adv-on", e.target.checked); lsSet("adv", e.target.checked ? "1" : ""); });
if (lsGet("adv")) { document.body.classList.add("adv-on"); $("#advToggle").checked = true; }
$("#btnHelp").addEventListener("click", () => { $("#helpPanel").hidden = false; });
$("#helpPanel").addEventListener("click", e => { if (e.target.id === "helpPanel" || e.target.closest("[data-close]")) $("#helpPanel").hidden = true; });

// ---------------------------------------------------------------- divers
document.addEventListener("pointerover", e => {
  const c = e.target.closest?.("[data-tip]"); const t = $("#tip"); if (!c) { t.classList.remove("show"); return; }
  t.textContent = c.dataset.tip; const r = c.getBoundingClientRect();
  t.style.left = Math.max(8, Math.min(innerWidth - t.offsetWidth - 8, r.left + r.width / 2 - t.offsetWidth / 2)) + "px"; t.style.top = (r.top - 34) + "px"; t.classList.add("show");
});
const reTheme = () => { if (D && VIEW) { renderHeader(); render(); } };
const THEMES = ["system", "dark", "light"], THEME_LAB = { system: "Auto", dark: "Sombre", light: "Clair" };
let theme = lsGet("theme") || "system";
function applyTheme() {
  if (theme === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme;
  $("#themeLab").textContent = THEME_LAB[theme]; reTheme();
}
$("#btnPriv").addEventListener("click", () => {
  const priv = !MYPROFILE?.prive;
  db.doc(`profiles/${ME}`).update({ prive: priv }).then(() => toast(priv ? "Profil privé : le groupe ne voit plus tes séries ni tes bilans" : "Profil visible par le groupe")).catch(fail);
  MYPROFILE = { ...MYPROFILE, prive: priv }; member(ME).p.prive = priv; renderHeader();
});
$("#btnTheme").addEventListener("click", () => { theme = THEMES[(THEMES.indexOf(theme) + 1) % 3]; lsSet("theme", theme); applyTheme(); toast("Thème : " + THEME_LAB[theme].toLowerCase()); });
$("#themeLab").textContent = THEME_LAB[theme];
$("#dataPanel").addEventListener("click", e => { if (e.target.id === "dataPanel") $("#dataPanel").hidden = true; });
document.addEventListener("keydown", e => { if (e.key === "Escape") { $("#dataPanel").hidden = true; $("#launchPanel").hidden = true; $("#xpPanel").hidden = true; $("#sellPanel").hidden = true; } });
// ----- repartir de zéro : vide uniquement les données de l'utilisateur connecté
$("#resetTxt").addEventListener("input", e => { $("#btnReset").disabled = e.target.value.trim().toUpperCase() !== "VIDER"; });
$("#btnReset").addEventListener("click", async () => {
  if ($("#resetTxt").value.trim().toUpperCase() !== "VIDER") return;
  $("#btnReset").disabled = true;
  try {
    $("#btnExport").click();
    const me = member(ME);
    // anciennes séries rangées une par une (versions précédentes) : on les supprime aussi
    const old = await db.collection(`profiles/${ME}/journal`).get(), ids = old.docs.map(d => d.id);
    for (let i = 0; i < ids.length; i += 400) { const b = db.batch(); ids.slice(i, i + 400).forEach(id => b.delete(db.doc(`profiles/${ME}/journal/${id}`))); await b.commit(); }
    Object.assign(me, { prix: {}, maj: {}, ph: {}, rp: {}, rm: {}, rpt: {}, rec: {}, xp: {}, xw: {}, xws: "", pl: [], suivi: [], journal: [], bris: [] });
    const wasView = VIEW; VIEW = ME; S = me; pendingPrix.clear(); Store.savePrix(); Store.saveSuivi(); Store.saveJournal(); Store.saveBris(); cartSet([]); VIEW = wasView; S = member(VIEW);
    Object.keys(frozen).forEach(x => delete frozen[x]);
    $("#resetTxt").value = ""; $("#dataPanel").hidden = true; render(); toast("Tout est vidé : page vierge");
  } catch (x) { console.error(x); toast("Échec de la remise à zéro"); }
});
$("#btnStarter").addEventListener("click", async () => {
  try { const d = await (await fetch("data/depart-tanguy.json")).json(); await importData(d); $("#dataPanel").hidden = true; }
  catch (x) { console.error(x); toast("Impossible de charger les items de départ"); }
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", reTheme);

boot();
