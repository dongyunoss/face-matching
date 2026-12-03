// Supabase 연동 (2단계). config.js 에 URL/KEY 가 없으면 비활성화되고 데모 모드만 동작한다.
// 사진은 저장하지 않는다. 얼굴상 확률 벡터와 프로필 정보만 저장한다.
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "./config.js";

export const dbEnabled = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
let sb = null;

async function client() {
  if (!dbEnabled) throw new Error("Supabase 설정이 없습니다 (web/js/config.js).");
  if (!sb) {
    const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm");
    sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  }
  return sb;
}

export async function currentUser() {
  if (!dbEnabled) return null;
  const { data } = await (await client()).auth.getUser();
  return data.user ?? null;
}

export async function onAuthChange(cb) {
  if (!dbEnabled) return;
  (await client()).auth.onAuthStateChange((_e, session) => cb(session?.user ?? null));
}

export async function signUp(email, password) {
  const { data, error } = await (await client()).auth.signUp({ email, password });
  if (error) throw error;
  return data;
}

export async function signIn(email, password) {
  const { data, error } = await (await client()).auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data;
}

export async function signOut() {
  await (await client()).auth.signOut();
}

const toRow = (p, uid) => ({
  id: uid, nickname: p.nickname, gender: p.gender, age: p.age, seek: p.seek,
  age_min: p.ageMin, age_max: p.ageMax, hobbies: p.hobbies,
  face_vec: p.face, pref_vec: p.pref, face_type: p.faceType,
  mbti: p.mbti || null, pref_mbti: p.prefMbti ?? [], bio: p.bio ?? "", region: p.region || null,
  importance: p.importance ?? null, train_consent: Boolean(p.trainConsent), updated_at: new Date().toISOString(),
});
const fromRow = r => ({
  id: r.id, nickname: r.nickname, gender: r.gender, age: r.age, seek: r.seek,
  ageMin: r.age_min, ageMax: r.age_max, hobbies: r.hobbies ?? [],
  face: r.face_vec, pref: r.pref_vec, faceType: r.face_type,
  mbti: r.mbti, prefMbti: r.pref_mbti ?? [], bio: r.bio ?? "", region: r.region,
  importance: r.importance ?? undefined,
});

export async function saveProfile(profile) {
  const c = await client();
  const user = await currentUser();
  if (!user) throw new Error("로그인이 필요합니다.");
  const { error } = await c.from("profiles").upsert(toRow(profile, user.id));
  if (error) throw error;
  return user.id;
}

export async function loadMyProfile() {
  const user = await currentUser();
  if (!user) return null;
  const { data, error } = await (await client()).from("profiles").select("*").eq("id", user.id).maybeSingle();
  if (error) throw error;
  return data ? fromRow(data) : null;
}

export async function fetchOtherProfiles() {
  const user = await currentUser();
  const { data, error } = await (await client()).from("profiles").select("*").neq("id", user?.id ?? "");
  if (error) throw error;
  return data.map(fromRow);
}

// ───────── 좋아요 · 매칭 ─────────
// likes(from_id, to_id) 한 줄 = from 이 to 에게 좋아요. 양방향 두 줄이 모두 있으면 매칭.

/** 좋아요 보내기. 상대도 이미 나를 좋아요 했으면 true (= 매칭 성사) */
export async function sendLike(toId) {
  const c = await client();
  const user = await currentUser();
  if (!user) throw new Error("로그인이 필요합니다.");
  const { error } = await c.from("likes").upsert({ from_id: user.id, to_id: toId }, { onConflict: "from_id,to_id", ignoreDuplicates: true });
  if (error) throw error;
  const { data, error: e2 } = await c.from("likes").select("from_id").eq("from_id", toId).eq("to_id", user.id).maybeSingle();
  if (e2) throw e2;
  return Boolean(data);
}

/** 내가 보낸 좋아요(liked)와 나에게 온 좋아요(likedMe) */
export async function fetchLikeState() {
  const c = await client();
  const user = await currentUser();
  if (!user) return { liked: new Set(), likedMe: new Set() };
  const { data, error } = await c.from("likes").select("from_id,to_id").or(`from_id.eq.${user.id},to_id.eq.${user.id}`);
  if (error) throw error;
  return {
    liked: new Set(data.filter(r => r.from_id === user.id).map(r => r.to_id)),
    likedMe: new Set(data.filter(r => r.to_id === user.id).map(r => r.from_id)),
  };
}

// ───────── 만남 후 피드백 · AI 개선용 사진 ─────────
// type_feedback 한 줄 = 내가(rater) 매칭된 상대(target)에 대해 남긴 답. 상대에게는 보이지 않는다.
// 모인 답은 training/export_feedback.py 가 투표로 합쳐 재학습용 라벨로 만든다.

/** 만남 후 피드백 저장 (같은 상대에 다시 답하면 덮어쓴다) */
export async function sendTypeFeedback(targetId, fb) {
  const c = await client();
  const user = await currentUser();
  if (!user) throw new Error("로그인이 필요합니다.");
  const { error } = await c.from("type_feedback").upsert({
    rater_id: user.id, target_id: targetId, met: fb.met === "met", again: fb.again, reasons: fb.reasons ?? [],
    verdict: fb.verdict, ai_type: fb.aiType, actual_type: fb.actualType ?? null, updated_at: new Date().toISOString(),
  }, { onConflict: "rater_id,target_id" });
  if (error) throw error;
}

const TRAIN_BUCKET = "train-faces";

/** 동의한 사용자의 잘라낸 얼굴 사진(224x224 JPEG) 1장을 비공개 저장소에 올린다. 파일 이름 = 내 id */
export async function uploadTrainFace(dataUrl) {
  const c = await client();
  const user = await currentUser();
  if (!user) throw new Error("로그인이 필요합니다.");
  const blob = await (await fetch(dataUrl)).blob();
  const { error } = await c.storage.from(TRAIN_BUCKET).upload(`${user.id}.jpg`, blob, { upsert: true, contentType: "image/jpeg" });
  if (error) throw error;
}

/** 저장된 내 사진을 지우고 동의를 철회한다 */
export async function deleteTrainFace() {
  const c = await client();
  const user = await currentUser();
  if (!user) return;
  const { error } = await c.storage.from(TRAIN_BUCKET).remove([`${user.id}.jpg`]);
  if (error) throw error;
  const { error: e2 } = await c.from("profiles").update({ train_consent: false }).eq("id", user.id);
  if (e2) throw e2;
}

// ───────── 채팅 ─────────
// messages 한 줄 = from 이 to 에게 보낸 메시지. 서로 좋아요를 누른(매칭된) 사이에서만 보낼 수 있다.

export async function sendMessage(toId, body) {
  const c = await client();
  const user = await currentUser();
  if (!user) throw new Error("로그인이 필요합니다.");
  const { error } = await c.from("messages").insert({ from_id: user.id, to_id: toId, body });
  if (error) throw error;
}

/** 내가 주고받은 모든 메시지를 상대별로 묶어 돌려준다: { 상대 id: [{ from: "me" | "them", text, ts }] } */
export async function fetchChats() {
  const c = await client();
  const user = await currentUser();
  if (!user) return {};
  const { data, error } = await c.from("messages").select("from_id,to_id,body,created_at")
    .or(`from_id.eq.${user.id},to_id.eq.${user.id}`).order("created_at", { ascending: true }).limit(2000);
  if (error) throw error;
  const chats = {};
  for (const r of data) {
    const mine = r.from_id === user.id;
    (chats[mine ? r.to_id : r.from_id] ??= []).push({ from: mine ? "me" : "them", text: r.body, ts: Date.parse(r.created_at) });
  }
  return chats;
}
