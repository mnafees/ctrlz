-- Demo data: a users table with the kind of mess a real one collects.
--   1,000,000 normal accounts
--   2,000 duplicate accounts whose email differs only by letter case
--   500 accounts with no email
-- plus orders that reference all three kinds, so duplicates cannot simply be deleted.

create table users (
  id         bigint generated always as identity primary key,
  email      text,
  full_name  text not null,
  created_at timestamptz not null
);

create table orders (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references users (id),
  total_cents int not null
);

insert into users (email, full_name, created_at)
select 'user' || g || '@example.com', 'User ' || g, timestamptz '2020-01-01' + g * interval '1 minute'
from generate_series(1, 1000000) g;

-- Later sign-ups with the same address in a different case.
insert into users (email, full_name, created_at)
select 'User' || (g * 400) || '@Example.COM', 'User ' || (g * 400) || ' (again)', timestamptz '2024-01-01' + g * interval '1 minute'
from generate_series(1, 2000) g;

insert into users (email, full_name, created_at)
select null, 'Legacy import ' || g, timestamptz '2019-01-01' + g * interval '1 hour'
from generate_series(1, 500) g;

insert into orders (user_id, total_cents)
select id, 1000 + (id % 9000)::int from users where id % 5 = 0 or id > 1000000;

create index on orders (user_id);
analyze;
