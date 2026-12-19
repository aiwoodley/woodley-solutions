-- Admin + invoicing schema for woodleysolutions.tech
-- Additive only: creates new tables and functions, does not touch
-- leads / newsletter_subscribers / bookings / orders.
-- Run once in the Supabase SQL editor (or `supabase db push`).

-- ---------------------------------------------------------------
-- Intake: every form submission that passes Turnstile + honeypot
-- ---------------------------------------------------------------
create table if not exists public.inquiries (
  id uuid primary key default gen_random_uuid(),
  form_name text not null check (form_name in ('inquiry', 'client-onboarding')),
  name text,
  email text not null,
  business text,
  phone text,
  need text,
  data jsonb not null default '{}'::jsonb,       -- every submitted field
  status text not null default 'new'
    check (status in ('new', 'contacted', 'won', 'closed')),
  admin_notes text,
  client_id uuid,
  user_agent text,
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists inquiries_status_idx on public.inquiries (status, submitted_at desc);

-- ---------------------------------------------------------------
-- Issuer: the company on the invoice (Woodley Web Services LLC)
-- ---------------------------------------------------------------
create table if not exists public.issuers (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  address text,
  email text,
  phone text,
  zelle_contact text,          -- Zelle email or phone shown on invoices. Never a bank account number.
  payment_note text,           -- extra payment instructions shown on invoices
  invoice_prefix text not null,
  next_number integer not null default 1,
  default_terms_days integer not null default 14,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);

insert into public.issuers (name, invoice_prefix, is_default)
values ('Woodley Web Services LLC', 'WWS', true)
on conflict (name) do nothing;

-- ---------------------------------------------------------------
-- Clients, their sites, and the service catalog
-- ---------------------------------------------------------------
create table if not exists public.clients (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  business text,
  email text,
  phone text,
  billing_address text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.inquiries
  drop constraint if exists inquiries_client_id_fkey,
  add constraint inquiries_client_id_fkey foreign key (client_id) references public.clients (id) on delete set null;

create table if not exists public.sites (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  domain text not null,
  status text not null default 'active' check (status in ('building', 'active', 'paused', 'cancelled')),
  notes text,
  created_at timestamptz not null default now()
);

create table if not exists public.services (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text,
  default_price_cents integer not null default 0 check (default_price_cents >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------
-- Invoices
-- ---------------------------------------------------------------
create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  issuer_id uuid not null references public.issuers (id),
  client_id uuid not null references public.clients (id),
  number text not null unique,
  status text not null default 'draft' check (status in ('draft', 'sent', 'paid', 'void')),
  issue_date date not null default current_date,
  due_date date not null,
  subtotal_cents integer not null default 0,
  discount_cents integer not null default 0 check (discount_cents >= 0),
  total_cents integer not null default 0,
  paid_cents integer not null default 0,
  notes text,
  public_token text not null unique,
  sent_at timestamptz,
  paid_at timestamptz,
  voided_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists invoices_status_idx on public.invoices (status, due_date);
create index if not exists invoices_client_idx on public.invoices (client_id);

create table if not exists public.invoice_items (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  position integer not null default 0,
  description text not null,
  quantity numeric(10, 2) not null default 1 check (quantity > 0),
  unit_price_cents integer not null check (unit_price_cents >= 0),
  line_total_cents integer not null,
  site_id uuid references public.sites (id) on delete set null
);
create index if not exists invoice_items_invoice_idx on public.invoice_items (invoice_id, position);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  amount_cents integer not null check (amount_cents > 0),
  method text not null check (method in ('stripe', 'zelle', 'other')),
  reference text,                         -- Zelle confirmation # or note
  stripe_checkout_session_id text unique, -- set for Stripe payments (idempotency)
  paid_on date not null default current_date,
  recorded_by text,
  created_at timestamptz not null default now()
);
create index if not exists payments_invoice_idx on public.payments (invoice_id);

create table if not exists public.audit_log (
  id bigserial primary key,
  actor text not null,          -- admin email, or 'stripe' / 'public'
  action text not null,         -- e.g. invoice.create, invoice.void
  record_type text,
  record_id text,
  detail jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_log_created_idx on public.audit_log (created_at desc);

-- ---------------------------------------------------------------
-- Invoice numbering: WWS-2026-0001. Row lock keeps numbers unique
-- even if two invoices are created at the same moment.
-- ---------------------------------------------------------------
create or replace function public.next_invoice_number(p_issuer uuid, p_year integer)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prefix text;
  v_n integer;
begin
  update public.issuers
     set next_number = next_number + 1
   where id = p_issuer
   returning invoice_prefix, next_number - 1 into v_prefix, v_n;
  if v_prefix is null then
    raise exception 'issuer % not found', p_issuer;
  end if;
  return v_prefix || '-' || p_year::text || '-' || lpad(v_n::text, 4, '0');
end;
$$;

revoke all on function public.next_invoice_number(uuid, integer) from public, anon, authenticated;
grant execute on function public.next_invoice_number(uuid, integer) to service_role;

-- ---------------------------------------------------------------
-- Lock everything down: RLS on, no anon/authenticated policies.
-- Only Netlify Functions (service role key) can read or write.
-- ---------------------------------------------------------------
alter table public.inquiries     enable row level security;
alter table public.issuers       enable row level security;
alter table public.clients       enable row level security;
alter table public.sites         enable row level security;
alter table public.services      enable row level security;
alter table public.invoices      enable row level security;
alter table public.invoice_items enable row level security;
alter table public.payments      enable row level security;
alter table public.audit_log     enable row level security;
