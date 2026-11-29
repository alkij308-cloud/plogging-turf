-- ─────────────────────────────────────────────────────────────
-- 줍깅 땅따먹기 · 허위 인증 신고 테이블 (선택 확장)
-- Supabase 대시보드 → SQL Editor 에 붙여넣고 한 번 실행하면 끝. (다시 실행해도 안전)
--
-- 왜 따로 만들었나:
--   claims.action 은 check (action in ('claim','steal','defend')) 제약이 있어
--   action='report' 행을 넣으면 400(CHECK 위반)이 납니다. 그래서 신고는
--   별도 reports 테이블에 쌓습니다. 기존 claims·turfs 테이블과 정책은 그대로 둡니다.
--
-- 실행한 뒤 config.js 의 SERVER_REPORTS 를 true 로 바꾸면
-- 신고가 이 기기(localStorage)와 서버 양쪽에 남습니다.
-- (false 여도 신고한 인증은 그 기기에서 바로 블러 처리됩니다.)
-- ─────────────────────────────────────────────────────────────

create table if not exists public.reports (
  id                uuid primary key default gen_random_uuid(),
  turf_key          text not null,                 -- 신고한 인증이 올라온 칸
  nick              text not null,                 -- 신고된 인증의 닉네임
  claim_created_at  timestamptz,                   -- 신고된 인증의 시각(같은 인증 중복 판단용)
  reporter          text,                          -- 신고한 사람 닉네임
  reason            text,                          -- (선택) 사유
  created_at        timestamptz not null default now()
);

create index if not exists reports_created_idx on public.reports (created_at desc);
create index if not exists reports_turf_idx on public.reports (turf_key);

-- RLS: 읽기는 로그인 사용자만, 쓰기는 로그인 사용자만, 삭제는 아무도 못 한다.
alter table public.reports enable row level security;

drop policy if exists "reports_read_authed"   on public.reports;
drop policy if exists "reports_insert_authed" on public.reports;

create policy "reports_read_authed" on public.reports
  for select to authenticated using (true);

create policy "reports_insert_authed" on public.reports
  for insert to authenticated with check (true);

grant select, insert on public.reports to authenticated;

-- 삭제 정책은 만들지 않는다 → 앱에서는 신고 기록을 지울 수 없다.
-- (신고 누적 확인은 대시보드 Table Editor 또는 service_role에서.)
