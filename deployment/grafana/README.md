# Relay monitoring

- `dashboard.json`: Grafana 10+ dashboard. Import it from Dashboards, then New,
  then Import, and pick your Prometheus data source.
- `alerts.yml`: Prometheus alert rules, including lagging and stalled ledger sync.
- `prometheus.yml`: example scrape configuration that loads the rules.

"Active Escrows" counts events the relay is still processing. The relay does not
track how many escrows are funded on chain. The two anchor panels stay empty
until the SEP-24/SEP-38 clients are used by the running relay.

`go test ./internal/telemetry/` (in `services/relay`) checks that every metric
used by the dashboard and rules is one the relay actually registers.
