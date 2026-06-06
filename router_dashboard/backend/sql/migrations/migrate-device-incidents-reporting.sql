-- Align existing DBs with init.sql reporting columns (device_incidents + crm_device_tickets).
-- Example:
--   docker exec -i gfn_postgres psql -U grafana_new_user -d grafana_new \
--     < backend/sql/migrate-device-incidents-reporting.sql

alter table crm_device_tickets add column if not exists report_tag text;

alter table device_incidents add column if not exists report_tag text;
alter table device_incidents add column if not exists reported_at timestamptz;
alter table device_incidents add column if not exists resolved_at timestamptz;
alter table device_incidents add column if not exists resolved_auto boolean not null default false;

create index if not exists idx_device_incidents_reported_at on device_incidents (reported_at desc);
create index if not exists idx_device_incidents_report_tag on device_incidents (report_tag);
