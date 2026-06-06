# Grafana queries (Routers tab)

Two queries, **Format: Time series**, **Type: Range**, RefId **X** and **AI**.

## Nu folosi (ce ai acum) — nu merge Primary vs Internet

```promql
sum(router_status4) by (store) <= 1
sum(router_status4_projects) by (store) <= 1
```

`<= 1` dă doar 0/1: orice outage (Internet **și** Primary) = același semnal → raportul apare **Internet Down**.

---

## Query X (înlocuiește complet)

```promql
max by (store, ONT_Primary, ONT_Backup) (router_status4)
```

## Query AI (înlocuiește complet)

```promql
max by (store, ONT_Primary, ONT_Backup) (router_status4_projects)
```

| Valoare | ONT tipic | Status panel |
|--------|-----------|----------------|
| `0` | P Down, B Down | Internet Down (roșu) |
| `1` | P Down, B Up | Primary Down (portocaliu) |
| `2` | P Up | Up (nu se desenează) |

`ONT_Primary` și `ONT_Backup` în `by (...)` sunt obligatorii (altfel pierzi P Down / B UP).

## Doar magazine cu incidente (fără rânduri goale)

**Recomandat:** lasă query-urile **fără** `<= 1` / `< 2` — panelul ascunde automat magazinele fără downtime (sau fără raport) în intervalul Grafana.

```promql
max by (store, ONT_Primary, ONT_Backup) (router_status4)
max by (store, ONT_Primary, ONT_Backup) (router_status4_projects)
```

**Opțional în Prometheus** (mai puține serii trimise către Grafana; tot cu ONT în `by`):

```promql
max by (store, ONT_Primary, ONT_Backup) (router_status4) < 2
max by (store, ONT_Primary, ONT_Backup) (router_status4_projects) < 2
```

Echivalent cu `<= 1` pentru valorile 0/1/2. **Nu** folosi `sum(...) <= 1` fără ONT — acolo Primary și Internet se confundă.

## Query XX — Backup Down (opțional, RefId **XX**)

Păstrează **X** și **AI** ca mai sus. Adaugă al treilea query (nu înlocui X). Fără `<= 1` — seria există doar când P↑ B↓:

```promql
max by (store, ONT_Primary, ONT_Backup) (
  {__name__=~"router_status4(_projects)?", ONT_Backup=~"(?i)^down$", ONT_Primary=~"(?i)^up$"} * 0 + 1
)
```

| Valoare | Status panel |
|--------|----------------|
| `1` | Backup Down (galben) |

**Important:** `max by (store)` fără ONT în `by (...)` **șterge** etichetele → panelul vede doar `1` și desenează **Primary Down** (portocaliu). Păstrează `ONT_Primary` și `ONT_Backup` în `by`, sau folosește RefId **XX** (panel detectează modul Backup Down și pentru `max by (store)`).

## Panel options

| Option | Value |
|--------|--------|
| Min interval | 30s |
| Max data points | 3500 |

## Culori

| State | Color |
|-------|--------|
| Internet Down | Bright red |
| Primary Down | Orange |
| Backup Down | Yellow |
| Reported | White diagonal hatch |
| Power Outage | 3 horizontal white lines |
