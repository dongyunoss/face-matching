// 화면 흐름: 시작 → ①사진(동물상) → ②기본 정보 → ③이상형·MBTI → ④자기소개 → AI 매칭 → 추천 카드(스와이프)
import {
  CLASSES, DECK_SIZE, DEFAULT_IMPORTANCE, DEMO_LIKE_BACK, FACTORS, FEEDBACK, FEEDBACK_REASONS, HOBBIES, IMPORTANCE_LEVELS,
  MBTI_TYPES, REGIONS,
} from "./config.js";
import { DEMO_CANDIDATES } from "./candidates.js";
import * as db from "./db.js";
import { argmax, bioTags, interestTags, learnedPref, matchScore, prefVector, reasons, recommend } from "./matching.js";
import { PREVIEW_MODE, classify, confidenceIssue, detectAndCrop, initVision } from "./vision.js";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const typeOf = p => CLASSES.find(c => c.id === p.faceType) ?? CLASSES[argmax(p.face)];

const STORE_KEY = "animal-match.v1";
const state = {
  me: {                       // 사진은 저장하지 않는다. 확률 벡터와 프로필만 보관.
    nickname: "", gender: null, age: 25, region: REGIONS[0], seek: null, ageMin: 20, ageMax: 32,
    hobbies: [], bio: "", mbti: null, prefMbti: [], prefRank: [], face: null, faceType: null,
    importance: { ...DEFAULT_IMPORTANCE },
    fbTypes: [],              // 만남 후 피드백으로 이상형에 더한 동물상 [{ id: 상대, type: 클래스 번호, w: 표 수 }]
    trainConsent: false,      // AI 개선용으로 잘라낸 얼굴 사진을 서버에 저장하는 데 동의했는지 (실제 회원 모드)
  },
  faceImg: null,              // 이번 세션에서만 쓰는 내 얼굴 썸네일 (저장 안 함)
  pool: [],                   // 이번 매칭에 쓴 후보 전체 (데모 40명 또는 실제 회원)
  matches: [], deckIndex: 0, decisions: {}, source: "", mode: "demo",
  matchedAt: {},              // 상대 id -> 매칭된 시각(ms). 만남 후 피드백을 언제 물을지 정하는 데 쓴다
  feedback: {},               // 상대 id -> { status, askAfter, laterCount, answers, applied }
  chats: {},                  // 상대 id -> [{ from: "me" | "them", text, ts }]
  chatRead: {},               // 상대 id -> 내가 마지막으로 읽은 메시지 시각
  chatId: null,               // 지금 열려 있는 채팅 상대
  fb: null,                   // 지금 답하고 있는 피드백 { id, step, met, again, reasons, verdict, actualType }
  history: [], editing: false, user: null, visionReady: null,
};

// ───────── 저장 (브라우저에만) ─────────
function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      me: state.me, decisions: state.decisions, matchedAt: state.matchedAt, feedback: state.feedback,
      chats: state.mode === "real" ? {} : state.chats, chatRead: state.chatRead }));   // 실제 회원의 대화는 서버에만 둔다
  } catch { /* 저장 불가 환경 */ }
}
function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (saved?.me?.face && saved.me.nickname && saved.me.prefRank?.length) {
      Object.assign(state.me, saved.me);
      state.decisions = saved.decisions ?? {}; state.matchedAt = saved.matchedAt ?? {}; state.feedback = saved.feedback ?? {};
      state.chats = saved.chats ?? {}; state.chatRead = saved.chatRead ?? {};
      return true;
    }
  } catch { /* 무시 */ }
  return false;
}

// ───────── 화면 전환 ─────────
let current = "s-welcome";
function go(id, { push = true } = {}) {
  if (push && current !== id) state.history.push(current);
  document.querySelectorAll(".screen").forEach(s => (s.hidden = s.id !== id));
  current = id;
  if (id === "s-basic") fillBasic();
  if (id === "s-pref") renderPref();
  if (id === "s-bio") fillBio();
  if (id !== "s-photo") stopCamera();
  if (id !== "s-chat") stopChatPolling();
}
document.querySelectorAll("[data-back]").forEach(b => b.addEventListener("click", () => {
  if (state.editing) { state.editing = false; state.history = []; go("s-app", { push: false }); return; }
  go(state.history.pop() ?? "s-welcome", { push: false });
}));
function banner(msg) { $("banner").hidden = !msg; $("banner").textContent = msg || ""; }

function toast(msg) {
  const t = Object.assign(document.createElement("div"), { textContent: msg });
  Object.assign(t.style, { position: "fixed", left: "50%", bottom: "96px", transform: "translateX(-50%)", background: "rgba(20,15,25,.88)",
    color: "#fff", padding: "10px 16px", borderRadius: "999px", fontSize: "14px", zIndex: 50, maxWidth: "90vw", textAlign: "center" });
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}

// ───────── 시작 ─────────
$("btn-start").addEventListener("click", () => go("s-photo"));
$("btn-resume").addEventListener("click", () => runMatching("demo"));

// ───────── ① 사진 → 동물상 ─────────
function status(msg, retake = false) {
  $("vision-status").textContent = msg;
  $("vision-status").classList.toggle("retake", retake);
}

$("consent").addEventListener("change", e => {
  const ok = e.target.checked;
  $("btn-camera").disabled = !ok;
  $("file").disabled = !ok;
  $("lbl-upload").setAttribute("aria-disabled", String(!ok));
  if (ok && !state.visionReady) {
    state.visionReady = initVision(msg => status(msg))
      .then(({ mockModel }) => {
        if (PREVIEW_MODE) banner("🧪 체험판 · 얼굴 검출·AI 모델 없이 임시 동물상 결과가 나와요");
        else if (mockModel) banner("⚠️ 모델 학습 중 · 지금은 임시(가짜) 동물상 결과가 나와요");
      })
      .catch(err => {
        console.error(err);
        status("모델을 불러오지 못했습니다: " + err.message, true);
        state.visionReady = null;
        throw err;
      });
  }
});

let stream = null;
function stopCamera() {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  $("video").hidden = true; $("face-guide").hidden = true; $("btn-shot").hidden = true;
  $("btn-camera").hidden = PREVIEW_MODE;
}

$("btn-camera").addEventListener("click", async () => {
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 1280 } }, audio: false });
    $("video").srcObject = stream;
    await $("video").play();
    $("video").hidden = false; $("face-guide").hidden = false;
    $("cam-placeholder").hidden = true; $("face").hidden = true;
    $("btn-camera").hidden = true; $("btn-shot").hidden = false;
    status("얼굴을 점선 안에 맞추고 촬영하기를 눌러 주세요.");
  } catch (err) {
    status("카메라를 열 수 없어요 (" + err.name + "). 사진 올리기를 이용해 주세요.", true);
  }
});

$("btn-shot").addEventListener("click", () => {
  const v = $("video"), c = $("frame");
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext("2d").drawImage(v, 0, 0);
  analyze(c);
});

$("file").addEventListener("change", e => {
  const f = e.target.files[0];
  if (!f) return;
  const img = new Image();
  img.onload = () => {
    const c = $("frame");
    const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(img.src);
    analyze(c);
  };
  img.src = URL.createObjectURL(f);
  e.target.value = "";
});

async function analyze(frameCanvas) {
  const retakeTitle = stream ? "📷 다시 찍어 주세요" : "🖼️ 다른 사진을 올려 주세요";
  $("scan").hidden = false;
  try {
    status("AI가 얼굴을 분석하는 중…");
    await state.visionReady;
    const { face, issue } = detectAndCrop(frameCanvas, $("face"));
    if (issue) { status(`${retakeTitle} · ${issue}`, true); return; }   // 구분이 불가능한 사진 -> 재촬영 요청
    const probs = await classify(face);
    const lowConf = confidenceIssue(probs);
    if (lowConf) { status(`${retakeTitle} · ${lowConf}`, true); return; }
    await sleep(500);   // 스캔 연출
    state.me.face = probs;
    state.me.faceType = CLASSES[argmax(probs)].id;
    state.faceImg = face.toDataURL("image/jpeg", 0.95);
    stopCamera();
    $("face").hidden = false; $("cam-placeholder").hidden = true;
    $("btn-camera").textContent = "📷 다시 찍기";
    renderFaceResult(probs);
    status("");
    $("btn-photo-next").disabled = false;
  } catch (err) {
    console.error(err);
    status("분석 중 오류: " + err.message, true);
  } finally {
    $("scan").hidden = true;
  }
}

function renderFaceResult(probs) {
  const top = CLASSES[argmax(probs)];
  $("type-emoji").textContent = top.emoji;
  $("type-name").textContent = top.ko;
  $("type-desc").textContent = top.desc;
  $("prob-list").innerHTML = CLASSES
    .map((c, i) => ({ c, p: probs[i] }))
    .sort((a, b) => b.p - a.p)
    .map(({ c, p }) => `<li><span>${c.emoji} ${c.ko}</span><span class="bar"><i style="width:${(p * 100).toFixed(1)}%"></i></span><span>${(p * 100).toFixed(1)}%</span></li>`)
    .join("");
  $("face-result").hidden = false;
}

$("btn-photo-next").addEventListener("click", () => nextStep("s-basic"));

/** 다음 단계로. 프로필 탭에서 수정 중이면 바로 다시 매칭한다. */
function nextStep(id) {
  persist();
  if (state.editing) { state.editing = false; state.history = []; runMatching(state.mode); return; }
  go(id);
}

// ───────── ② 기본 정보 ─────────
$("region-select").innerHTML = REGIONS.map(r => `<option>${r}</option>`).join("");
const basicForm = $("basic-form");
basicForm.addEventListener("change", e => {
  if (e.target.name === "gender" && !basicForm.querySelector("input[name=seek]:checked")) {
    basicForm.querySelector(`input[name=seek][value=${e.target.value === "M" ? "F" : "M"}]`).checked = true;
  }
});
function fillBasic() {
  const m = state.me, f = basicForm.elements;
  f.nickname.value = m.nickname; f.age.value = m.age; f.region.value = m.region;
  $("age-min-range").value = m.ageMin; $("age-max-range").value = m.ageMax;
  syncAge();
  basicForm.querySelectorAll("input[name=gender]").forEach(r => (r.checked = r.value === m.gender));
  basicForm.querySelectorAll("input[name=seek]").forEach(r => (r.checked = r.value === m.seek));
}
// 선호 나이 듀얼 슬라이더: 두 손잡이를 같은 값으로 맞춰 주고, 숨은 입력(ageMin/ageMax)과 라벨, 막대 위치를 갱신
const AGE_MIN = 19, AGE_MAX = 99;
function syncAge(src) {
  const minR = $("age-min-range"), maxR = $("age-max-range");
  let a = Number(minR.value), b = Number(maxR.value);
  if (a > b) {                              // 손잡이가 서로 넘어가면 밀어낸다
    if (src === minR) { maxR.value = a; b = a; } else { minR.value = b; a = b; }
  }
  basicForm.elements.ageMin.value = a;
  basicForm.elements.ageMax.value = b;
  $("age-label").textContent = `${a} ~ ${b}세`;
  $("age-fill").style.left = ((a - AGE_MIN) / (AGE_MAX - AGE_MIN) * 100) + "%";
  $("age-fill").style.width = ((b - a) / (AGE_MAX - AGE_MIN) * 100) + "%";
}
$("age-min-range").addEventListener("input", e => syncAge(e.target));
$("age-max-range").addEventListener("input", e => syncAge(e.target));
syncAge();

$("btn-basic-next").addEventListener("click", () => {
  const f = new FormData(basicForm);
  const v = {
    nickname: String(f.get("nickname") || "").trim(), gender: f.get("gender"), age: Number(f.get("age")),
    region: f.get("region"), seek: f.get("seek"), ageMin: Number(f.get("ageMin")), ageMax: Number(f.get("ageMax")),
  };
  const err = !v.nickname ? "닉네임을 입력해 주세요."
    : !v.gender ? "성별을 골라 주세요."
    : !(v.age >= 19 && v.age <= 99) ? "나이는 19~99세로 입력해 주세요."
    : !v.seek ? "만나고 싶은 상대를 골라 주세요."
    : !(v.ageMin >= 19 && v.ageMax <= 99 && v.ageMin <= v.ageMax) ? "선호 나이 범위를 확인해 주세요." : "";
  $("basic-msg").textContent = err;
  if (err) return;
  Object.assign(state.me, v);
  nextStep("s-pref");
});

// ───────── ③ 이상형 · MBTI ─────────
const AXES = [["E", "외향"], ["I", "내향"], ["S", "감각"], ["N", "직관"], ["T", "사고"], ["F", "감정"], ["J", "판단"], ["P", "인식"]];
let mbtiDraft = ["", "", "", ""];

function renderPref() {
  const m = state.me;
  $("pref-grid").innerHTML = "";
  CLASSES.forEach((c, i) => {
    const r = m.prefRank.indexOf(i);
    const b = Object.assign(document.createElement("button"), { type: "button", className: "animal" + (r >= 0 ? " on" : "") });
    b.innerHTML = (r >= 0 ? `<span class="rank">${r + 1}</span>` : "") + `<span class="e">${c.emoji}</span>${c.ko}`;
    b.onclick = () => {
      if (r >= 0) m.prefRank.splice(r, 1);
      else if (m.prefRank.length < 3) m.prefRank.push(i);
      else toast("이상형은 최대 3개까지 고를 수 있어요");
      renderPref();
    };
    $("pref-grid").appendChild(b);
  });

  if (m.mbti) mbtiDraft = [...m.mbti];
  $("mbti-picker").innerHTML = [0, 1, 2, 3].map(ax => `<div class="mbti-axis">${AXES.slice(ax * 2, ax * 2 + 2)
    .map(([l, ko]) => `<button type="button" data-ax="${ax}" data-l="${l}" class="${mbtiDraft[ax] === l ? "on" : ""}">${l}<small>${ko}</small></button>`).join("")}</div>`).join("");
  $("mbti-picker").classList.toggle("disabled", $("mbti-unknown").checked);

  $("pref-mbti").innerHTML = MBTI_TYPES.map(t => `<button type="button" class="chip${m.prefMbti.includes(t) ? " on" : ""}" data-t="${t}">${t}</button>`).join("");

  const note = { mbti: m.prefMbti.length ? "" : "선호 MBTI를 고르지 않으면 계산에서 빠져요", distance: "같은 시·도 > 같은 권역 > 그 외" };
  $("importance").innerHTML = FACTORS.map(f => `<div class="imp-row">
      <div class="imp-head"><span>${f.ko}</span><span class="imp-note">${note[f.id] ?? ""}</span></div>
      <div class="imp-seg">${IMPORTANCE_LEVELS.map(l => `<button type="button" data-f="${f.id}" data-w="${l.w}" class="${m.importance[f.id] === l.w ? "on" : ""}">${l.ko}</button>`).join("")}</div>
    </div>`).join("");
}
$("importance").addEventListener("click", e => {
  const b = e.target.closest("button[data-f]");
  if (!b) return;
  state.me.importance[b.dataset.f] = Number(b.dataset.w);
  renderPref();
});
$("mbti-picker").addEventListener("click", e => {
  const b = e.target.closest("button[data-ax]");
  if (!b) return;
  mbtiDraft[b.dataset.ax] = b.dataset.l;
  if (mbtiDraft.every(Boolean)) state.me.mbti = mbtiDraft.join("");
  renderPref();
});
$("mbti-unknown").addEventListener("change", e => {
  if (e.target.checked) { state.me.mbti = null; mbtiDraft = ["", "", "", ""]; }
  renderPref();
});
$("pref-mbti").addEventListener("click", e => {
  const t = e.target.closest("[data-t]")?.dataset.t;
  if (!t) return;
  const list = state.me.prefMbti, i = list.indexOf(t);
  if (i >= 0) list.splice(i, 1);
  else if (list.length < 3) list.push(t);
  else toast("선호 MBTI는 최대 3개까지예요");
  renderPref();
});
$("btn-pref-next").addEventListener("click", () => {
  const unknown = $("mbti-unknown").checked;
  const err = state.me.prefRank.length === 0 ? "이상형 동물상을 1개 이상 골라 주세요."
    : !unknown && !mbtiDraft.every(Boolean) ? "MBTI 네 글자를 모두 골라 주세요. (모르면 '잘 몰라요' 체크)" : "";
  $("pref-msg").textContent = err;
  if (err) return;
  state.me.mbti = unknown ? null : mbtiDraft.join("");
  nextStep("s-bio");
});

// ───────── ④ 자기소개 · 관심사 ─────────
function renderBioTags() {
  const text = $("bio").value;
  $("bio-count").textContent = `${text.length}/300`;
  const tags = bioTags(text);
  $("bio-tags").innerHTML = tags.length
    ? tags.map(t => `<span class="tag">#${t}</span>`).join(" ") + ` <span class="muted small">을(를) 찾았어요</span>`
    : `<span class="muted small">${text.trim() ? "아직 찾은 관심사가 없어요. 취미를 조금 더 적어 볼까요?" : "자기소개에서 관심사를 찾아 드려요"}</span>`;
}
function fillBio() {
  $("bio").value = state.me.bio;
  renderBioTags();
  $("hobby-chips").innerHTML = HOBBIES.map(h => `<button type="button" class="chip${state.me.hobbies.includes(h) ? " on" : ""}" data-h="${h}">${h}</button>`).join("");
  $("btn-find-real").hidden = !(db.dbEnabled && state.user);
}
$("bio").addEventListener("input", () => { state.me.bio = $("bio").value; renderBioTags(); });
$("hobby-chips").addEventListener("click", e => {
  const b = e.target.closest("[data-h]");
  if (!b) return;
  const h = b.dataset.h, list = state.me.hobbies, i = list.indexOf(h);
  i >= 0 ? list.splice(i, 1) : list.push(h);
  b.classList.toggle("on");
});
const onFind = e => {
  if (!state.me.face) { $("bio-msg").textContent = "먼저 사진으로 동물상을 분석해 주세요."; return; }
  if (state.me.bio.trim().length < 10) { $("bio-msg").textContent = "자기소개를 10자 이상 적어 주세요."; return; }
  $("bio-msg").textContent = "";
  persist();
  state.editing = false;
  runMatching(e.currentTarget.dataset.mode);
};
$("btn-find").addEventListener("click", onFind);
$("btn-find-real").addEventListener("click", onFind);

// ───────── AI 매칭 ─────────
const decidedIds = kinds => Object.keys(state.decisions).filter(id => kinds.includes(state.decisions[id]));
const findCandidate = id => state.pool.find(c => c.id === id);
/** 만남 후 피드백에서 '또 보고 싶다'고 한 상대의 동물상 -> 취향 학습에 쓰는 벡터 (표 하나 = 벡터 하나) */
const feedbackVotes = () => (state.me.fbTypes ?? []).flatMap(e =>
  Array.from({ length: e.w }, () => CLASSES.map((_, i) => (i === e.type ? 1 : 0))));

/** 매칭 계산용 내 프로필. 이상형 벡터는 고른 이상형 + 만남 후 피드백으로 학습한 값 */
function profileForMatch() {
  const m = state.me;
  return { ...m, id: state.user?.id ?? "me", pref: learnedPref(prefVector(m.prefRank, CLASSES.length), feedbackVotes()) };
}

/** 아직 좋아요/넘기기 하지 않은 후보 중 매칭 점수 상위 DECK_SIZE 명 */
function nextBatch() {
  state.matches = recommend(profileForMatch(), state.pool, DECK_SIZE, new Set(Object.keys(state.decisions)));
  state.deckIndex = 0;
  const n = (state.me.fbTypes ?? []).length;
  $("match-source").textContent = `${state.source}${n ? ` · 피드백 ${n}건 반영` : ""}`;
}

async function runMatching(mode = "demo") {
  state.history = [];
  go("s-loading", { push: false });
  $("loading-emoji").textContent = typeOf(state.me).emoji;
  const steps = [...$("loading-steps").children];
  steps.forEach(li => li.classList.remove("on", "done"));
  let pool, source;
  try {
    const work = (async () => {
      if (mode === "real") {
        await db.saveProfile(profileForMatch());
        const p = await db.fetchOtherProfiles();
        // 서버의 좋아요 기록으로 상태를 맞춘다: 내가 좋아요 + 상대도 나를 좋아요 = 매칭
        const { liked, likedMe } = await db.fetchLikeState();
        liked.forEach(id => { state.decisions[id] = likedMe.has(id) ? "match" : "like"; });
        decidedIds(["match"]).forEach(id => { state.matchedAt[id] ??= Date.now(); });
        state.chats = await db.fetchChats();
        // AI 개선용 사진: 동의했고 이번에 찍은 사진이 있으면 올리고, 동의하지 않았으면 서버에 남은 사진을 지운다
        try {
          if (state.me.trainConsent && state.faceImg) await db.uploadTrainFace(state.faceImg);
          else if (!state.me.trainConsent) await db.deleteTrainFace();
        } catch (err) { console.error(err); toast("AI 개선용 사진을 처리하지 못했어요: " + err.message); }
        return [p, `실제 회원 ${p.length}명 중`];
      }
      return [DEMO_CANDIDATES, `데모 후보 ${DEMO_CANDIDATES.length}명 중`];
    })();
    for (const li of steps) { li.classList.add("on"); await sleep(420); li.classList.add("done"); }
    [pool, source] = await work;
  } catch (err) {
    console.error(err);
    toast("오류: " + err.message);
    go("s-bio", { push: false });
    return;
  }
  state.mode = mode;
  state.pool = pool;
  state.source = source;
  nextBatch();
  persist();
  go("s-app", { push: false });
  switchTab("tab-discover");
  renderDeck();
  renderMatchesTab();
  renderProfileTab();
}

// ───────── 추천 카드 (스와이프) ─────────
const pct = x => Math.round(x * 100);

function cardHTML(m, rank) {
  const c = m.candidate, t = typeOf(c);
  const me = profileForMatch();
  const tags = interestTags(c);
  return `
    <div class="stamp like">LIKE</div><div class="stamp nope">NOPE</div>
    <div class="hero g-${t.id}">
      <span class="rank-pill">추천 ${rank}/${state.matches.length}</span>
      <div class="big">${t.emoji}</div>
      <div class="who"><b>${esc(c.nickname)}</b> <span>${c.age}</span><div>${esc(c.region ?? "")}${c.region ? " · " : ""}${t.ko}</div></div>
      <div class="score-ring" style="--p:${pct(m.total)}"><div>${pct(m.total)}<small>매칭점수</small></div></div>
    </div>
    <div class="body">
      <div class="badges">
        <span class="badge">${t.emoji} ${t.ko}</span>
        ${c.mbti ? `<span class="badge mbti">${esc(c.mbti)}</span>` : ""}
        ${tags.slice(0, 4).map(x => `<span class="badge">#${esc(x)}</span>`).join("")}
      </div>
      ${c.bio ? `<p class="bio">${esc(c.bio)}</p>` : ""}
      <div class="report">
        <div class="ai-tags" style="margin:0"><span class="ai-badge">AI</span><b>매칭 리포트</b></div>
        <ul>${reasons(me, m).map(r => `<li>${esc(r)}</li>`).join("")}</ul>
      </div>
      ${breakdownHTML(m)}
    </div>`;
}

function breakdownHTML(m) {
  const row = (label, v, off = false) => `<div class="row${off ? " off" : ""}"><span>${label}</span><span class="bar"><i style="width:${off ? 0 : pct(v)}%"></i></span><span>${off ? "-" : pct(v) + "%"}</span></div>`;
  const imp = state.me.importance;
  const lvl = w => IMPORTANCE_LEVELS.find(l => l.w === w)?.ko ?? "";
  return `<div class="breakdown">
    ${row("내 만족도", m.satAB)}
    ${row("상대 만족도", m.satBA)}
    <div class="sub-title">내 기준 항목별 점수 (중요도)</div>
    ${FACTORS.map(f => {
      const v = m.partsAB[f.id], off = v === null || !imp[f.id];
      return row(`${f.ko.replace(/\(.*\)/, "")} <small class="muted">${lvl(imp[f.id])}</small>`, v ?? 0, off);
    }).join("")}
  </div>`;
}

function renderDeck() {
  const deck = $("deck");
  deck.innerHTML = "";
  const rest = state.matches.slice(state.deckIndex, state.deckIndex + 3);
  const empty = rest.length === 0;
  $("deck-empty").hidden = !empty;
  $("deck-actions").hidden = empty;
  deck.hidden = empty;
  const seenAny = Object.keys(state.decisions).length > 0;
  $("btn-next-batch").hidden = state.matches.length === 0;
  if (state.matches.length === 0) {
    $("deck-empty").querySelector("h3").textContent = seenAny ? "추천할 상대를 모두 봤어요" : "조건에 맞는 상대가 아직 없어요";
    $("deck-empty").querySelector("p").textContent = seenAny
      ? "새 회원이 들어오면 다시 추천해 드려요. 선호 나이나 상대 성별을 넓혀 봐도 좋아요."
      : "선호 나이나 상대 성별 조건을 넓혀 보세요.";
    return;
  }
  $("deck-empty").querySelector("h3").textContent = `추천 ${state.matches.length}명을 다 봤어요`;
  $("deck-empty").querySelector("p").textContent = "좋아요를 반영해 취향을 다시 계산한 다음 추천을 받을 수 있어요.";
  rest.slice().reverse().forEach((m, k) => {
    const depth = rest.length - 1 - k;              // 0 = 맨 위 카드
    const card = Object.assign(document.createElement("article"), { className: "card" });
    card.innerHTML = cardHTML(m, state.deckIndex + depth + 1);
    card.style.transform = `translateY(${depth * 10}px) scale(${1 - depth * 0.04})`;
    card.style.zIndex = 10 - depth;
    if (depth === 0) attachSwipe(card);
    else card.setAttribute("aria-hidden", "true");
    deck.appendChild(card);
  });
}

function setDrag(card, dx) {
  card.style.transform = `translateX(${dx}px) rotate(${dx / 18}deg)`;
  card.querySelector(".stamp.like").style.opacity = Math.max(0, Math.min(1, dx / 100));
  card.querySelector(".stamp.nope").style.opacity = Math.max(0, Math.min(1, -dx / 100));
}

function attachSwipe(card) {
  let id = null, sx = 0, sy = 0, dx = 0, dragging = false;
  card.addEventListener("pointerdown", e => { if (e.button) return; id = e.pointerId; sx = e.clientX; sy = e.clientY; dx = 0; dragging = false; });
  card.addEventListener("pointermove", e => {
    if (e.pointerId !== id) return;
    const mx = e.clientX - sx, my = e.clientY - sy;
    if (!dragging) {
      if (Math.abs(mx) > 8 && Math.abs(mx) > Math.abs(my)) { dragging = true; card.setPointerCapture(id); card.classList.add("dragging"); }
      else return;
    }
    dx = mx;
    setDrag(card, dx);
  });
  const end = e => {
    if (e.pointerId !== id) return;
    id = null;
    if (!dragging) return;
    dragging = false;
    card.classList.remove("dragging");
    if (Math.abs(dx) > 100) decide(dx > 0 ? "like" : "pass");
    else setDrag(card, 0);
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
}

let deciding = false;
async function decide(kind) {
  const m = state.matches[state.deckIndex];
  if (!m || deciding) return;
  deciding = true;
  const card = $("deck").lastElementChild;
  card.classList.remove("dragging");
  setDrag(card, kind === "like" ? 160 : -160);
  card.style.transform = `translateX(${kind === "like" ? 150 : -150}%) rotate(${kind === "like" ? 22 : -22}deg)`;
  card.style.opacity = "0";
  let matched = false;
  if (kind === "like") {
    if (state.mode === "demo") matched = m.satBA >= DEMO_LIKE_BACK;   // 데모: 상대의 가상 응답
    else {
      try { matched = await db.sendLike(m.candidate.id); }             // 실제: 서버에 좋아요 저장 후 상대의 좋아요 확인
      catch (err) { console.error(err); toast("좋아요를 저장하지 못했어요: " + err.message); }
    }
  }
  state.decisions[m.candidate.id] = matched ? "match" : kind;
  if (matched) state.matchedAt[m.candidate.id] = Date.now();
  persist();
  await sleep(260);
  state.deckIndex++;
  renderDeck();
  renderMatchesTab();
  deciding = false;
  if (matched) showItsAMatch(m);
  else if (kind === "like") toast("좋아요를 보냈어요 💌 상대도 좋아요를 누르면 매칭돼요");
}

$("btn-like").addEventListener("click", () => decide("like"));
$("btn-pass").addEventListener("click", () => decide("pass"));
$("btn-next-batch").addEventListener("click", () => { nextBatch(); renderDeck(); });
$("btn-goto-matches").addEventListener("click", () => switchTab("tab-matches"));
document.addEventListener("keydown", e => {
  if (current !== "s-app" || $("tab-discover").hidden || document.querySelector("dialog[open]")) return;
  if (e.key === "ArrowRight") decide("like");
  if (e.key === "ArrowLeft") decide("pass");
});

// ───────── 매칭 성공 · 상세 ─────────
const ICEBREAKERS = {
  여행: "최근에 다녀온 여행지 중에 제일 좋았던 곳 어디예요? ✈️", 카페: "요즘 가장 자주 가는 카페 어디예요? 추천받고 싶어요 ☕",
  맛집: "인생 맛집 하나만 공유해 주실 수 있나요? 🍜", 영화: "최근에 재밌게 본 영화나 드라마 있어요? 🎬",
  음악: "요즘 플레이리스트에 제일 많이 나오는 노래 뭐예요? 🎧", 운동: "운동 루틴 궁금해요! 어떤 운동 하세요? 💪",
  게임: "요즘 하는 게임 뭐예요? 같이 하면 재밌을 것 같아요 🎮", 독서: "최근에 읽은 책 중에 추천할 만한 거 있어요? 📚",
  사진: "인생샷 건지는 비법 좀 알려 주세요 📸", 요리: "제일 자신 있는 요리가 뭐예요? 🍳",
  반려동물: "혹시 반려동물 사진 보여 주실 수 있나요? 🐾", 등산: "가 본 산 중에 제일 좋았던 곳 어디예요? ⛰️",
  술: "와인파예요, 맥주파예요? 🍷", 전시: "요즘 볼 만한 전시 있으면 같이 가요! 🖼️", 집콕: "집에서 쉴 때 주로 뭐 하세요? 🛋️",
};
function icebreaker(m) {
  const tag = m.commonTags.find(t => ICEBREAKERS[t]);
  if (tag) return ICEBREAKERS[tag];
  return `저 ${typeOf(state.me).ko}래요 ㅎㅎ ${m.candidate.nickname}님은 ${typeOf(m.candidate).ko} 결과 인정하세요? 😆`;
}

function avatarHTML(el, p, img) {
  el.className = "pair-avatar g-" + typeOf(p).id;
  el.innerHTML = img ? `<img src="${img}" alt="" style="width:100%;height:100%;border-radius:50%;object-fit:cover">` : typeOf(p).emoji;
}
function showItsAMatch(m) {
  $("match-text").textContent = `${m.candidate.nickname}님도 당신을 좋아해요! (매칭 점수 ${pct(m.total)}점)`;
  avatarHTML($("pair-me"), state.me, state.faceImg);
  avatarHTML($("pair-them"), m.candidate);
  $("icebreaker-text").textContent = icebreaker(m);
  $("match-dialog").dataset.id = m.candidate.id;
  $("match-dialog").showModal();
}
$("match-form").addEventListener("submit", e => {
  if (e.submitter?.value === "chat") openChat($("match-dialog").dataset.id);
});

function showDetail(m) {
  const c = m.candidate, t = typeOf(c), d = state.decisions[c.id];
  $("detail-body").innerHTML = `
    <div class="d-hero g-${t.id}">${t.emoji}</div>
    <div><h3 style="margin:0">${esc(c.nickname)}, ${c.age}</h3>
      <div class="muted small">${esc(c.region ?? "")} · ${t.ko}${c.mbti ? " · " + esc(c.mbti) : ""}</div></div>
    ${c.bio ? `<p class="bio">${esc(c.bio)}</p>` : ""}
    <div class="badges">${interestTags(c).map(x => `<span class="badge">#${esc(x)}</span>`).join("")}</div>
    <div class="report"><div class="ai-tags" style="margin:0"><span class="ai-badge">AI</span><b>매칭 리포트 · ${pct(m.total)}점</b></div>
      <ul>${reasons(profileForMatch(), m).map(r => `<li>${esc(r)}</li>`).join("")}</ul></div>
    ${breakdownHTML(m)}
    ${d === "match" ? `<div class="report"><div class="ai-tags" style="margin:0"><span class="ai-badge">AI</span><b>추천 첫 마디</b></div><div>${esc(icebreaker(m))}</div></div>` : ""}
    <p class="muted small" style="margin:0">매칭 점수 = √(내 만족도 × 상대 만족도). 만족도는 각자 정한 중요도로 외모·성격·관심사·거리를 가중평균한 값이에요.</p>`;
  $("detail-dialog").showModal();
}

// ───────── 탭 ─────────
function switchTab(id) {
  document.querySelectorAll("#s-app .tab").forEach(t => (t.hidden = t.id !== id));
  document.querySelectorAll(".tabbar button").forEach(b => b.classList.toggle("on", b.dataset.tab === id));
  if (id === "tab-matches") $("match-dot").hidden = true;
}
document.querySelectorAll(".tabbar button").forEach(b => b.addEventListener("click", () => switchTab(b.dataset.tab)));

const lastMsg = id => (state.chats[id] ?? []).at(-1);
const isUnread = id => { const m = lastMsg(id); return Boolean(m && m.from === "them" && m.ts > (state.chatRead[id] ?? 0)); };

/** 대화 탭: 매칭된 상대(대화 목록) + 보낸 좋아요 */
function renderMatchesTab() {
  const matched = decidedIds(["match"]).map(findCandidate).filter(Boolean)
    .sort((x, y) => (lastMsg(y.id)?.ts ?? state.matchedAt[y.id] ?? 0) - (lastMsg(x.id)?.ts ?? state.matchedAt[x.id] ?? 0));
  $("chat-list").innerHTML = matched.length ? matched.map(c => {
    const t = typeOf(c), m = lastMsg(c.id);
    return `<li><button class="chat-row" data-chat="${esc(c.id)}">
      <span class="av g-${t.id}">${t.emoji}</span>
      <span><b>${esc(c.nickname)}<small>${c.age}세 · ${t.ko}</small></b>
        <span class="prev">${m ? (m.from === "me" ? "나: " : "") + esc(m.text) : "매칭됐어요! 먼저 인사해 보세요"}</span></span>
      ${isUnread(c.id) ? '<i class="dot" aria-label="새 메시지"></i>' : "<i></i>"}
    </button></li>`;
  }).join("") : `<li class="empty">아직 매칭된 상대가 없어요. 서로 좋아요를 누르면 여기에서 대화할 수 있어요.</li>`;

  const waiting = decidedIds(["like"]).map(findCandidate).filter(Boolean);
  $("match-strip").innerHTML = waiting.length ? waiting.map(c => {
    const t = typeOf(c);
    return `<button class="strip-item" data-id="${esc(c.id)}"><span class="av g-${t.id}">${t.emoji}</span>${esc(c.nickname)}</button>`;
  }).join("") : `<div class="empty">추천 탭에서 오른쪽으로 넘기면 좋아요가 보내져요 →</div>`;
  if (matched.some(c => isUnread(c.id) || !lastMsg(c.id)) && $("tab-matches").hidden) $("match-dot").hidden = false;
  renderFeedbackCard();
}
const openById = e => {
  const c = findCandidate(e.target.closest("[data-id]")?.dataset.id);
  if (c) showDetail({ candidate: c, ...matchScore(profileForMatch(), c) });
};
$("match-strip").addEventListener("click", openById);
$("chat-list").addEventListener("click", e => {
  const id = e.target.closest("[data-chat]")?.dataset.chat;
  if (id) openChat(id);
});

// ───────── 채팅 ─────────
// 데모: 메시지를 이 기기에만 저장하고, 가상 상대가 정해진 문장으로 자동 응답한다.
// 실제 회원: Supabase messages 표에 저장하고, 채팅 화면이 열려 있는 동안 몇 초마다 새 메시지를 확인한다.
const CHAT_POLL_MS = 4000;
let chatTimer = null;
function stopChatPolling() { clearInterval(chatTimer); chatTimer = null; }

async function syncChats() {                    // 실제 회원 모드: 서버의 대화를 불러온다
  if (state.mode !== "real") return;
  state.chats = await db.fetchChats();
}

function openChat(id) {
  if (!findCandidate(id)) return;
  state.chatId = id;
  go("s-chat", { push: false });
  renderChat();
  if (state.mode === "real") {
    stopChatPolling();
    const refresh = async () => {
      try {
        const before = (state.chats[id] ?? []).length;
        await syncChats();
        if (state.chatId === id && (state.chats[id] ?? []).length !== before) renderChat();
      } catch (err) { console.error(err); }
    };
    refresh();
    chatTimer = setInterval(refresh, CHAT_POLL_MS);
  }
}

function closeChat() {
  stopChatPolling();
  state.chatId = null;
  go("s-app", { push: false });
  switchTab("tab-matches");
  renderMatchesTab();
}

function renderChat() {
  const id = state.chatId, c = findCandidate(id), t = typeOf(c), msgs = state.chats[id] ?? [];
  $("chat-who").innerHTML = `<span class="av g-${t.id}">${t.emoji}</span>
    <span><b>${esc(c.nickname)}, ${c.age}</b><span class="muted small">${esc(c.region ?? "")} · ${t.ko}${c.mbti ? " · " + esc(c.mbti) : ""}</span></span>`;
  $("chat-body").innerHTML =
    `<div class="chat-pill">매칭됐어요. 대화를 시작해 보세요${state.mode === "demo" ? "<br>데모 상대는 자동으로 답해요" : ""}</div>` +
    msgs.map(m => `<div class="bubble ${m.from === "me" ? "me" : "them"}">${esc(m.text)}</div>`).join("");
  $("chat-body").scrollTop = $("chat-body").scrollHeight;
  const first = msgs.length === 0;                 // 첫 마디 추천은 대화가 비어 있을 때만
  $("chat-suggest").hidden = !first;
  if (first) {
    const line = icebreaker({ candidate: c, ...matchScore(profileForMatch(), c) });
    $("chat-suggest").innerHTML = `<button type="button" data-line="${esc(line)}"><small>AI 추천 첫 마디 · 눌러서 입력</small>${esc(line)}</button>`;
  }
  const m = msgs.at(-1);
  if (m) { state.chatRead[id] = m.ts; persist(); }
}

/** 데모 상대의 자동 응답 (n = 지금까지 상대가 보낸 메시지 수) */
function demoReply(c, n) {
  const tag = interestTags(c)[0], me = state.me.nickname;
  const lines = [
    `안녕하세요, ${me}님! 반가워요 :)`,
    tag ? `저는 요즘 ${tag}에 빠져 있어요. ${me}님은 쉬는 날에 뭐 하세요?` : `${me}님은 쉬는 날에 주로 뭐 하세요?`,
    "오, 좋네요! 저도 해 보고 싶어요",
    "이번 주말에 시간 괜찮으세요?",
    "좋아요 :)",
  ];
  return lines[Math.min(n, lines.length - 1)];
}

$("chat-suggest").addEventListener("click", e => {
  const line = e.target.closest("[data-line]")?.dataset.line;
  if (line) { $("chat-text").value = line; $("chat-text").focus(); }
});
$("chat-form").addEventListener("submit", async e => {
  e.preventDefault();
  const id = state.chatId, text = $("chat-text").value.trim();
  if (!id || !text) return;
  $("chat-text").value = "";
  if (state.mode === "real") {
    try { await db.sendMessage(id, text); await syncChats(); }
    catch (err) { console.error(err); $("chat-text").value = text; toast("메시지를 보내지 못했어요: " + err.message); return; }
    if (state.chatId === id) renderChat();
    return;
  }
  const list = (state.chats[id] ??= []);
  list.push({ from: "me", text, ts: Date.now() });
  persist(); renderChat();
  setTimeout(() => {                                // 가상 상대의 자동 응답
    const c = findCandidate(id);
    if (!c) return;
    list.push({ from: "them", text: demoReply(c, list.filter(m => m.from === "them").length), ts: Date.now() });
    persist();
    if (state.chatId === id) renderChat(); else renderMatchesTab();
  }, 900);
});
$("chat-back").addEventListener("click", closeChat);
$("chat-who").addEventListener("click", () => {
  const c = findCandidate(state.chatId);
  if (c) showDetail({ candidate: c, ...matchScore(profileForMatch(), c) });
});

// ───────── 만남 후 피드백 ─────────
// 매칭 탭 맨 위에서 묻기 → ① 만났는지 → ② 다시 보고 싶은지 → ③ 동물상이 맞았는지 → 반영 결과
const DAY = 24 * 60 * 60 * 1000;
const FB_CLOSED = ["done", "declined", "skipped"];

/** 지금 물어볼 상대 (매칭된 뒤 정해진 날이 지났고 아직 답하지 않은 첫 번째 상대) */
function feedbackDue() {
  const now = Date.now();
  const delay = (state.mode === "demo" ? FEEDBACK.delayDaysDemo : FEEDBACK.delayDays) * DAY;
  return decidedIds(["match"]).map(findCandidate).filter(Boolean).find(c => {
    const f = state.feedback[c.id];
    if (f && FB_CLOSED.includes(f.status)) return false;
    return now >= Math.max((state.matchedAt[c.id] ?? now) + delay, f?.askAfter ?? 0);
  });
}

function renderFeedbackCard() {
  const c = feedbackDue(), box = $("fb-card");
  box.hidden = !c;
  if (!c) return;
  const t = typeOf(c), days = Math.floor((Date.now() - (state.matchedAt[c.id] ?? Date.now())) / DAY);
  box.dataset.id = c.id;
  box.innerHTML = `
    <div class="who"><span class="av g-${t.id}">${t.emoji}</span>
      <div><div class="q">${esc(c.nickname)}님과 만나 보셨나요?</div>
        <div class="muted small">${days >= 1 ? `매칭된 지 ${days}일 됐어요. ` : ""}질문은 3개예요.</div></div></div>
    <div class="btn-row"><button class="btn primary" data-fb="start">답하기</button><button class="btn" data-fb="later">나중에</button></div>
    <div class="fb-lock">🔒 답변은 상대에게 공개되지 않아요</div>`;
  if ($("tab-matches").hidden) $("match-dot").hidden = false;
}
$("fb-card").addEventListener("click", e => {
  const act = e.target.closest("[data-fb]")?.dataset.fb, id = $("fb-card").dataset.id;
  if (!act) return;
  if (act === "later") {                       // 하루 뒤에 한 번만 더 묻는다
    const f = state.feedback[id] ?? {};
    const laterCount = (f.laterCount ?? 0) + 1;
    state.feedback[id] = laterCount > 1 ? { ...f, status: "skipped", laterCount }
      : { ...f, status: "later", laterCount, askAfter: Date.now() + FEEDBACK.laterDays * DAY };
    persist(); renderFeedbackCard();
    toast(laterCount > 1 ? "이 상대에 대해서는 더 묻지 않을게요" : "내일 다시 물어볼게요");
    return;
  }
  const prev = state.feedback[id]?.answers;
  state.fb = { id, step: 1, met: null, again: null, reasons: [], verdict: null, actualType: null, ...(prev ?? {}) };
  go("s-feedback", { push: false });
  renderFeedback();
});

function renderFeedback() {
  const fb = state.fb, c = findCandidate(fb.id), t = typeOf(c);
  const partner = `<div class="fb-partner"><span class="av g-${t.id}">${t.emoji}</span>
    <div><b>${esc(c.nickname)}, ${c.age}</b><span class="muted small">${esc(c.region ?? "")} · ${t.ko}${c.mbti ? " · " + esc(c.mbti) : ""}</span></div></div>`;
  const lock = `<p class="fb-lock">🔒 답변은 ${esc(c.nickname)}님에게 공개되지 않아요</p>`;
  const opt = (k, v, label) =>
    `<button type="button" class="fb-opt${fb[k] === v ? " on" : ""}" data-k="${k}" data-v="${v}" aria-pressed="${fb[k] === v}">${label}</button>`;
  let html = "";
  if (fb.step === 1) {
    html = `${partner}<h2>실제로 만나 보셨나요?</h2><p class="sub">만나지 않았어도 괜찮아요. 있는 그대로 알려 주세요.</p>
      <div class="fb-opts">${opt("met", "met", "만났어요")}${opt("met", "notyet", "아직이요, 곧 만날 예정이에요")}${opt("met", "no", "만나지 않기로 했어요")}</div>${lock}`;
  } else if (fb.step === 2) {
    html = `<h2>다시 보고 싶은 분인가요?</h2><p class="sub">이런 분을 더 추천할지 정하는 데 써요.</p>
      <div class="fb-opts">${opt("again", "yes", "네, 또 보고 싶어요")}${opt("again", "unsure", "잘 모르겠어요")}${opt("again", "no", "아니요")}</div>
      ${fb.again === "no" ? "" : `<div class="fb-sub">어떤 점이 좋았나요?<small>여러 개 고를 수 있어요</small></div>
      <div class="chips">${FEEDBACK_REASONS.map(r => `<button type="button" class="chip${fb.reasons.includes(r.id) ? " on" : ""}" data-k="reasons" data-v="${r.id}" aria-pressed="${fb.reasons.includes(r.id)}">${r.ko}</button>`).join("")}</div>`}`;
  } else if (fb.step === 3) {
    const top = c.face.map((p, i) => ({ p, i })).sort((a, b) => b.p - a.p).slice(0, 2)
      .map(x => `${CLASSES[x.i].ko} ${Math.round(x.p * 100)}%`).join(" · ");
    const seg = (v, label) => `<button type="button" class="${fb.verdict === v ? "on" : ""}" data-k="verdict" data-v="${v}" aria-pressed="${fb.verdict === v}">${label}</button>`;
    html = `<div class="fb-ai"><span class="av g-${t.id}">${t.emoji}</span>
        <div><span class="muted small">AI가 본 ${esc(c.nickname)}님</span><b>${t.ko}</b><span class="muted small">${top}</span></div></div>
      <h2>동물상이 실제와 맞았나요?</h2><p class="sub">사진을 보여 주지 않는 대신, 만난 분의 답으로 AI 판정을 고쳐요.</p>
      <div class="imp-seg fb-seg">${seg("match", "맞아요")}${seg("similar", "비슷해요")}${seg("different", "달랐어요")}</div>
      ${fb.verdict !== "different" ? "" : `<div class="fb-sub">실제로는 어떤 동물상에 가까웠나요?</div>
      <div class="animal-grid">${CLASSES.map((x, i) => `<button type="button" class="animal${fb.actualType === i ? " on" : ""}" data-k="actualType" data-v="${i}" aria-pressed="${fb.actualType === i}"><span class="e">${x.emoji}</span>${x.ko}</button>`).join("")}</div>`}`;
  } else {
    html = `<div class="fb-done"><div class="check">✓</div><h2>고마워요!</h2><p class="muted">다음 추천부터 이렇게 반영돼요.</p></div>
      <div class="fb-changes">${fb.changes.map(([k, v]) => `<div><small>${k}</small>${esc(v)}</div>`).join("")}</div>${lock}`;
  }
  $("fb-body").innerHTML = html + `<div class="form-msg" id="fb-msg"></div>`;
  const done = fb.step === 4;
  $("fb-progress").style.width = done ? "100%" : `${Math.round(fb.step / 3 * 100)}%`;
  $("fb-step-no").textContent = done ? "" : `${fb.step}/3`;
  $("fb-next").textContent = done ? "매칭 탭으로" : fb.step === 3 ? "보내기" : "다음";
  $("fb-edit").hidden = !done;
}

$("fb-body").addEventListener("click", e => {
  const b = e.target.closest("[data-k]");
  if (!b) return;
  const fb = state.fb, k = b.dataset.k, v = b.dataset.v;
  if (k === "reasons") fb.reasons = fb.reasons.includes(v) ? fb.reasons.filter(x => x !== v) : [...fb.reasons, v];
  else if (k === "actualType") fb.actualType = Number(v);
  else fb[k] = v;
  renderFeedback();
});

function closeFeedback() {
  state.fb = null;
  go("s-app", { push: false });
  switchTab("tab-matches");
  renderMatchesTab(); renderProfileTab();
}

/** 이 상대에 대해 전에 반영한 내용을 되돌린다 (답변을 고칠 때 두 번 반영되지 않게) */
function revertFeedback(id) {
  const m = state.me;
  m.fbTypes = (m.fbTypes ?? []).filter(e => e.id !== id);
  for (const b of state.feedback[id]?.applied?.bumps ?? []) {
    if (m.importance[b.factor] === b.to) m.importance[b.factor] = b.from;
  }
}

/** 답을 내 추천 기준에 반영하고, 실제 회원 모드에서는 서버에도 저장한다 */
async function applyFeedback() {
  const fb = state.fb, c = findCandidate(fb.id), m = state.me;
  revertFeedback(fb.id);
  const changes = [], bumps = [];
  const aiType = CLASSES.findIndex(x => x.id === typeOf(c).id);
  const seenType = fb.verdict === "different" ? fb.actualType : aiType;     // 내가 실제로 본 동물상
  if (fb.again === "yes") {
    m.fbTypes.push({ id: fb.id, type: seenType, w: fb.reasons.includes("look") ? FEEDBACK.lookWeight : 1 });
    changes.push(["이상형", `${CLASSES[seenType].ko}을 내 이상형에 조금 더 반영해요.`]);
    const levels = IMPORTANCE_LEVELS.map(l => l.w);
    for (const r of FEEDBACK_REASONS.filter(r => r.factor && fb.reasons.includes(r.id))) {
      const cur = levels.indexOf(m.importance[r.factor]);
      if (cur < 0 || cur >= levels.length - 1) continue;
      bumps.push({ factor: r.factor, from: levels[cur], to: levels[cur + 1] });
      m.importance[r.factor] = levels[cur + 1];
      const name = FACTORS.find(f => f.id === r.factor).ko;
      changes.push(["중요도", `${name} 중요도를 한 단계 올려요 (${IMPORTANCE_LEVELS[cur].ko} → ${IMPORTANCE_LEVELS[cur + 1].ko}).`]);
    }
  }
  const verdictText = {
    match: `${c.nickname}님의 동물상 판정이 맞았다고 기록해요.`,
    similar: `${c.nickname}님의 동물상 판정이 비슷했다고 기록해요.`,
    different: `${c.nickname}님이 ${CLASSES[seenType].ko}에 가깝다는 의견으로 기록해요. 같은 의견이 모이면 판정을 고쳐요.`,
  }[fb.verdict];
  changes.push(["AI 판정", verdictText + (state.mode === "demo" ? " (데모에서는 이 기기에만 저장돼요.)" : "")]);
  const answers = { met: fb.met, again: fb.again, reasons: fb.reasons, verdict: fb.verdict, actualType: fb.actualType };
  state.feedback[fb.id] = { ...(state.feedback[fb.id] ?? {}), status: "done", answers, applied: { bumps } };
  persist();
  if (state.mode === "real") {
    try {
      await db.sendTypeFeedback(fb.id, {
        ...answers, aiType: CLASSES[aiType].id, actualType: fb.verdict === "different" ? CLASSES[fb.actualType].id : null });
      await db.saveProfile(profileForMatch());       // 바뀐 이상형·중요도를 서버 프로필에도 반영
    } catch (err) { console.error(err); toast("피드백을 서버에 저장하지 못했어요: " + err.message); }
  }
  fb.changes = changes;
}

$("fb-next").addEventListener("click", async () => {
  const fb = state.fb, msg = t => ($("fb-msg").textContent = t);
  if (fb.step === 1) {
    if (!fb.met) return msg("하나를 골라 주세요.");
    if (fb.met === "met") { fb.step = 2; return renderFeedback(); }
    const f = state.feedback[fb.id] ?? {};
    state.feedback[fb.id] = fb.met === "notyet"
      ? { ...f, status: "notyet", askAfter: Date.now() + FEEDBACK.notYetDays * DAY }      // 일주일 뒤 다시 묻기
      : { ...f, status: "declined" };                                                    // 추천에는 반영하지 않음
    persist();
    toast(fb.met === "notyet" ? "일주일 뒤에 다시 물어볼게요" : "알려 주셔서 고마워요");
    return closeFeedback();
  }
  if (fb.step === 2) {
    if (!fb.again) return msg("하나를 골라 주세요.");
    if (fb.again === "no") fb.reasons = [];
    fb.step = 3; return renderFeedback();
  }
  if (fb.step === 3) {
    if (!fb.verdict) return msg("하나를 골라 주세요.");
    if (fb.verdict === "different" && fb.actualType === null) return msg("가까웠던 동물상을 골라 주세요.");
    $("fb-next").disabled = true;
    try { await applyFeedback(); } finally { $("fb-next").disabled = false; }
    fb.step = 4; return renderFeedback();
  }
  closeFeedback();
});
$("fb-back").addEventListener("click", () => {
  const fb = state.fb;
  if (fb.step === 2 || fb.step === 3) { fb.step--; renderFeedback(); } else closeFeedback();
});
$("fb-edit").addEventListener("click", () => { state.fb.step = 1; renderFeedback(); });

function renderProfileTab() {
  const m = state.me, t = typeOf(m);
  const prefs = m.prefRank.map((i, r) => `${r + 1}. ${CLASSES[i].emoji} ${CLASSES[i].ko}`).join("  ");
  const seek = { M: "남자", F: "여자", any: "상관없음" }[m.seek] ?? "";
  $("me-card").innerHTML = `
    <div class="hero g-${t.id}">
      <div class="me-av">${state.faceImg ? `<img src="${state.faceImg}" alt="" style="width:100%;height:100%;border-radius:24px;object-fit:cover">` : t.emoji}</div>
      <div><b>${esc(m.nickname)}</b>, ${m.age}<div>${esc(m.region)} · ${t.emoji} ${t.ko}${m.mbti ? " · " + m.mbti : ""}</div></div>
    </div>
    <div class="info">
      <div><b>자기소개</b><div class="muted">${esc(m.bio)}</div></div>
      <div><b>관심사</b><div class="badges" style="margin-top:4px">${interestTags(m).map(x => `<span class="badge">#${esc(x)}</span>`).join("") || '<span class="muted">-</span>'}</div></div>
      <div><b>이상형 동물상</b><div class="muted">${prefs}</div></div>
      <div><b>찾는 상대</b><div class="muted">${seek} · ${m.ageMin}~${m.ageMax}세${m.prefMbti.length ? " · 선호 MBTI " + m.prefMbti.join(", ") : ""}</div></div>
      <div><b>중요도</b><div class="muted">${FACTORS.map(f => `${f.ko} ${IMPORTANCE_LEVELS.find(l => l.w === m.importance[f.id])?.ko ?? ""}`).join(" · ")}</div></div>
    </div>`;
}
document.querySelectorAll("[data-edit]").forEach(b => b.addEventListener("click", () => {
  state.editing = true;
  go(b.dataset.edit, { push: false });
}));
// AI 개선용 사진 동의 (실제 회원 모드에서만 보인다)
$("train-consent").addEventListener("change", e => { state.me.trainConsent = e.target.checked; persist(); });
$("btn-train-delete").addEventListener("click", async () => {
  try {
    await db.deleteTrainFace();
    state.me.trainConsent = false; $("train-consent").checked = false; persist();
    renderAuth();
    toast("저장된 사진을 지우고 동의를 철회했어요");
  } catch (err) { console.error(err); toast("지우지 못했어요: " + err.message); }
});

let resetArmed = false;
$("btn-reset").addEventListener("click", () => {
  if (!resetArmed) {                       // confirm() 대신 한 번 더 눌러 확인
    resetArmed = true;
    $("btn-reset").textContent = "⚠️ 한 번 더 누르면 내 정보가 지워져요";
    setTimeout(() => { resetArmed = false; $("btn-reset").textContent = "🗑️ 내 정보 지우고 처음부터"; }, 4000);
    return;
  }
  try { localStorage.removeItem(STORE_KEY); } catch { /* 무시 */ }
  location.reload();
});

// ───────── 로그인 (Supabase 설정 시에만) ─────────
function renderAuth() {
  const html = !db.dbEnabled
    ? `<span>데모 모드 · 가상 후보 40명과 매칭해요</span>`
    : state.user
      ? `<span>${esc(state.user.email)}</span> <button class="btn" data-logout>로그아웃</button>`
      : `<button class="btn" data-login>로그인하고 실제 회원과 매칭</button>`;
  ["auth-area", "auth-area-2"].forEach(id => ($(id).innerHTML = html));
  document.querySelectorAll("[data-logout]").forEach(b => (b.onclick = () => db.signOut()));
  document.querySelectorAll("[data-login]").forEach(b => (b.onclick = () => { $("auth-msg").textContent = ""; $("auth-dialog").showModal(); }));
  $("btn-find-real").hidden = !(db.dbEnabled && state.user);
  const member = Boolean(db.dbEnabled && state.user);
  $("train-consent-row").hidden = !member;
  $("train-consent").checked = Boolean(state.me.trainConsent);
  $("btn-train-delete").hidden = !(member && state.me.trainConsent);
}

$("auth-form").addEventListener("submit", async e => {
  const action = e.submitter?.value;
  if (action === "cancel") return;
  e.preventDefault();
  const f = new FormData(e.target);
  const email = String(f.get("email")), pw = String(f.get("password"));
  try {
    if (action === "signup") {
      const { session } = await db.signUp(email, pw);
      $("auth-msg").textContent = session ? "가입 완료! 로그인되었습니다." : "가입 완료! 메일함에서 인증 후 로그인해 주세요.";
      if (session) $("auth-dialog").close();
    } else {
      await db.signIn(email, pw);
      $("auth-dialog").close();
    }
  } catch (err) {
    $("auth-msg").textContent = "오류: " + err.message;
  }
});

// ───────── 안드로이드 앱(Capacitor): 기기의 뒤로 가기 버튼 ─────────
// 웹 브라우저에서는 Capacitor 가 없으므로 아무 일도 하지 않는다.
const CapApp = globalThis.Capacitor?.Plugins?.App;
CapApp?.addListener("backButton", () => {
  const dlg = document.querySelector("dialog[open]");
  if (dlg) { dlg.close(); return; }                                   // 열린 창 닫기
  if (["s-photo", "s-basic", "s-pref", "s-bio"].includes(current)) {  // 입력 단계: 이전 단계로
    document.querySelector(`#${current} [data-back]`).click();
    return;
  }
  if (current === "s-chat") { closeChat(); return; }                  // 채팅: 대화 목록으로
  if (current === "s-feedback") { $("fb-back").click(); return; }     // 피드백: 이전 질문으로
  if (current === "s-app" && $("tab-discover").hidden) { switchTab("tab-discover"); return; }   // 다른 탭: 추천 탭으로
  CapApp.minimizeApp();                                               // 그 외: 앱을 내려놓기 (종료하지 않음)
});

// ───────── 초기화 ─────────
if (PREVIEW_MODE) {                        // 체험판: 카메라 없이 사진 올리기만
  $("btn-camera").hidden = true;
  $("cam-placeholder").lastElementChild.textContent = "사진을 올려 주세요 (체험판은 카메라를 쓰지 않아요)";
}
(async () => {
  if (restore()) {
    $("btn-resume").hidden = false;
    $("btn-resume").textContent = `${typeOf(state.me).emoji} ${state.me.nickname}(으)로 이어하기`;
  }
  renderAuth();
  if (!db.dbEnabled) return;
  try {
    state.user = await db.currentUser();
    renderAuth();
    await db.onAuthChange(u => { state.user = u; renderAuth(); });
  } catch (err) {
    console.error(err);
  }
})();
