-- Supabase 대시보드 → SQL Editor 에 붙여넣고 Run.
-- 사진은 저장하지 않고 얼굴상 확률 벡터(face_vec)와 이상형 벡터(pref_vec)만 저장한다.

create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  nickname    text not null check (char_length(nickname) between 1 and 20),
  gender      text not null check (gender in ('M', 'F')),
  age         int  not null check (age between 19 and 99),
  seek        text not null check (seek in ('M', 'F', 'any')),
  age_min     int  not null check (age_min >= 19),
  age_max     int  not null check (age_max >= age_min),
  hobbies     text[] not null default '{}',
  face_vec    float8[] not null check (array_length(face_vec, 1) = 10),
  pref_vec    float8[] not null check (array_length(pref_vec, 1) = 10),
  face_type   text not null,
  mbti        text check (mbti ~ '^[EI][SN][TF][JP]$'),
  pref_mbti   text[] not null default '{}',
  bio         text not null default '' check (char_length(bio) <= 300),
  region      text,
  importance  jsonb,       -- 항목별 중요도 {"face":3,"mbti":1,"interest":3,"distance":1}
  train_consent boolean not null default false,   -- AI 개선용 얼굴 사진 저장에 동의했는지
  updated_at  timestamptz not null default now()
);

-- 이미 테이블을 만든 경우: 새 컬럼(MBTI·자기소개·지역)만 추가
alter table public.profiles add column if not exists mbti text check (mbti ~ '^[EI][SN][TF][JP]$');
alter table public.profiles add column if not exists pref_mbti text[] not null default '{}';
alter table public.profiles add column if not exists bio text not null default '' check (char_length(bio) <= 300);
alter table public.profiles add column if not exists region text;
alter table public.profiles add column if not exists importance jsonb;
alter table public.profiles add column if not exists train_consent boolean not null default false;

alter table public.profiles enable row level security;

-- 로그인한 사용자는 다른 회원 프로필을 읽을 수 있음 (매칭 계산용)
drop policy if exists "read profiles" on public.profiles;
create policy "read profiles" on public.profiles
  for select to authenticated using (true);

-- 자기 프로필만 생성/수정/삭제 가능
drop policy if exists "insert own" on public.profiles;
create policy "insert own" on public.profiles
  for insert to authenticated with check ((select auth.uid()) = id);

drop policy if exists "update own" on public.profiles;
create policy "update own" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

drop policy if exists "delete own" on public.profiles;
create policy "delete own" on public.profiles
  for delete to authenticated using ((select auth.uid()) = id);

-- ───────── 좋아요 · 매칭 ─────────
-- 한 줄 = from_id 가 to_id 에게 좋아요. 양방향 두 줄이 모두 있으면 매칭.
create table if not exists public.likes (
  from_id    uuid not null references public.profiles(id) on delete cascade,
  to_id      uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (from_id, to_id),
  check (from_id <> to_id)
);

alter table public.likes enable row level security;

-- 내가 보냈거나 받은 좋아요만 볼 수 있음 (다른 사람끼리의 좋아요는 안 보임)
drop policy if exists "read own likes" on public.likes;
create policy "read own likes" on public.likes
  for select to authenticated using ((select auth.uid()) in (from_id, to_id));

-- 좋아요는 내 이름으로만 보낼 수 있음
drop policy if exists "send like" on public.likes;
create policy "send like" on public.likes
  for insert to authenticated with check ((select auth.uid()) = from_id);

drop policy if exists "cancel like" on public.likes;
create policy "cancel like" on public.likes
  for delete to authenticated using ((select auth.uid()) = from_id);

-- ───────── 채팅 ─────────
-- 한 줄 = from_id 가 to_id 에게 보낸 메시지. 서로 좋아요를 누른(매칭된) 사이에서만 보낼 수 있다.
create table if not exists public.messages (
  id         bigint generated always as identity primary key,
  from_id    uuid not null references public.profiles(id) on delete cascade,
  to_id      uuid not null references public.profiles(id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 500),
  created_at timestamptz not null default now(),
  check (from_id <> to_id)
);
create index if not exists messages_from_idx on public.messages (from_id, created_at);
create index if not exists messages_to_idx on public.messages (to_id, created_at);

alter table public.messages enable row level security;

-- 내가 보냈거나 받은 메시지만 볼 수 있음
drop policy if exists "read own messages" on public.messages;
create policy "read own messages" on public.messages
  for select to authenticated using ((select auth.uid()) in (from_id, to_id));

-- 내 이름으로, 매칭된 상대에게만 보낼 수 있음
drop policy if exists "send message on match" on public.messages;
create policy "send message on match" on public.messages
  for insert to authenticated with check (
    (select auth.uid()) = from_id
    and exists (select 1 from public.likes a where a.from_id = messages.from_id and a.to_id = messages.to_id)
    and exists (select 1 from public.likes b where b.from_id = messages.to_id and b.to_id = messages.from_id)
  );

-- ───────── 만남 후 피드백 ─────────
-- 한 줄 = rater 가 매칭된 상대(target)에 대해 남긴 답. training/export_feedback.py 가 재학습 라벨로 바꾼다.
create table if not exists public.type_feedback (
  rater_id    uuid not null references public.profiles(id) on delete cascade,
  target_id   uuid not null references public.profiles(id) on delete cascade,
  met         boolean not null,
  again       text check (again in ('yes', 'unsure', 'no')),
  reasons     text[] not null default '{}',
  verdict     text check (verdict in ('match', 'similar', 'different')),   -- AI 동물상 판정이 실제와 맞았는지
  ai_type     text,          -- 답할 때 AI 가 보여 준 동물상
  actual_type text,          -- verdict = 'different' 일 때 실제로 가까웠던 동물상
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (rater_id, target_id),
  check (rater_id <> target_id)
);

alter table public.type_feedback enable row level security;

-- 내가 쓴 답만 볼 수 있음. 상대(target)는 자기에 대한 답을 볼 수 없음
drop policy if exists "read own feedback" on public.type_feedback;
create policy "read own feedback" on public.type_feedback
  for select to authenticated using ((select auth.uid()) = rater_id);

-- 서로 좋아요를 누른(매칭된) 상대에 대해서만 답할 수 있음
drop policy if exists "write feedback on match" on public.type_feedback;
create policy "write feedback on match" on public.type_feedback
  for insert to authenticated with check (
    (select auth.uid()) = rater_id
    and exists (select 1 from public.likes a where a.from_id = type_feedback.rater_id and a.to_id = type_feedback.target_id)
    and exists (select 1 from public.likes b where b.from_id = type_feedback.target_id and b.to_id = type_feedback.rater_id)
  );

drop policy if exists "update own feedback" on public.type_feedback;
create policy "update own feedback" on public.type_feedback
  for update to authenticated using ((select auth.uid()) = rater_id) with check ((select auth.uid()) = rater_id);

drop policy if exists "delete own feedback" on public.type_feedback;
create policy "delete own feedback" on public.type_feedback
  for delete to authenticated using ((select auth.uid()) = rater_id);

-- ───────── AI 개선용 얼굴 사진 (동의한 사람만) ─────────
-- 비공개 저장소. 파일 이름은 '<내 id>.jpg' 하나뿐이고, 본인만 올리고 지울 수 있다.
-- 다른 회원은 읽을 수 없다. 재학습 때는 service_role 키로만 내려받는다 (웹에는 절대 넣지 않는다).
insert into storage.buckets (id, name, public) values ('train-faces', 'train-faces', false)
  on conflict (id) do nothing;

drop policy if exists "train face: read own" on storage.objects;
create policy "train face: read own" on storage.objects
  for select to authenticated using (bucket_id = 'train-faces' and name = (select auth.uid())::text || '.jpg');

drop policy if exists "train face: upload own" on storage.objects;
create policy "train face: upload own" on storage.objects
  for insert to authenticated with check (bucket_id = 'train-faces' and name = (select auth.uid())::text || '.jpg');

drop policy if exists "train face: replace own" on storage.objects;
create policy "train face: replace own" on storage.objects
  for update to authenticated using (bucket_id = 'train-faces' and name = (select auth.uid())::text || '.jpg')
  with check (bucket_id = 'train-faces' and name = (select auth.uid())::text || '.jpg');

drop policy if exists "train face: delete own" on storage.objects;
create policy "train face: delete own" on storage.objects
  for delete to authenticated using (bucket_id = 'train-faces' and name = (select auth.uid())::text || '.jpg');
