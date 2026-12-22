package telemetry

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
)

const monitoringDir = "../../../../docs/devops/grafana/"

// metricNames returns the metric names referenced by a PromQL expression.
func metricNames(expr string) []string {
	// Drop label matchers, range selectors and grouping label lists.
	expr = regexp.MustCompile(`\{[^}]*\}|\[[^\]]*\]|\b(by|without|on|ignoring)\s*\([^)]*\)`).ReplaceAllString(expr, "")
	var names []string
	for _, loc := range regexp.MustCompile(`\b[a-z_][a-z0-9_]*\b`).FindAllStringIndex(expr, -1) {
		word := expr[loc[0]:loc[1]]
		isFunction := strings.HasPrefix(strings.TrimSpace(expr[loc[1]:]), "(")
		if isFunction || word == "or" || word == "and" || word == "unless" {
			continue
		}
		names = append(names, word)
	}
	return names
}

func registeredNames(t *testing.T) map[string]bool {
	t.Helper()
	m := NewMetrics()
	// Labelled collectors are only gathered once a series exists.
	m.RecordEscrowEvent("received")
	m.RecordRPCError("getEvents")
	m.RecordAnchorRequest("anchor", "op", "ok")
	m.ObserveLedgerProcessing(time.Second)
	m.ObserveAnchorPayout("anchor", time.Second)

	families, err := m.Registry().Gather()
	if err != nil {
		t.Fatalf("gather: %v", err)
	}
	names := map[string]bool{"up": true} // added by Prometheus on scrape
	for _, f := range families {
		names[f.GetName()] = true
		if f.GetType().String() == "HISTOGRAM" {
			names[f.GetName()+"_bucket"] = true
		}
	}
	return names
}

func assertKnownMetrics(t *testing.T, known map[string]bool, source, expr string) {
	t.Helper()
	names := metricNames(expr)
	if len(names) == 0 {
		t.Errorf("%s: no metric found in %q", source, expr)
	}
	for _, name := range names {
		if !known[name] {
			t.Errorf("%s: metric %q is not exposed by the relay", source, name)
		}
	}
}

func TestDashboardUsesExposedMetrics(t *testing.T) {
	raw, err := os.ReadFile(monitoringDir + "dashboard.json")
	if err != nil {
		t.Fatal(err)
	}
	var dashboard struct {
		Panels []struct {
			Title   string `json:"title"`
			Targets []struct {
				Expr string `json:"expr"`
			} `json:"targets"`
		} `json:"panels"`
	}
	if err := json.Unmarshal(raw, &dashboard); err != nil {
		t.Fatalf("dashboard.json is not valid JSON: %v", err)
	}

	known := registeredNames(t)
	titles := ""
	for _, panel := range dashboard.Panels {
		titles += panel.Title + "\n"
		if len(panel.Targets) == 0 {
			t.Errorf("panel %q has no queries", panel.Title)
		}
		for _, target := range panel.Targets {
			assertKnownMetrics(t, known, panel.Title, target.Expr)
		}
	}
	for _, required := range []string{"Event Ingestion Rate", "RPC Lag", "Active Escrows", "Error Rates"} {
		if !strings.Contains(titles, required) {
			t.Errorf("missing required panel %q", required)
		}
	}
}

func TestAlertRulesUseExposedMetrics(t *testing.T) {
	raw, err := os.ReadFile(monitoringDir + "alerts.yml")
	if err != nil {
		t.Fatal(err)
	}
	known := registeredNames(t)
	exprs := regexp.MustCompile(`(?m)^\s+expr: (.+)$`).FindAllStringSubmatch(string(raw), -1)
	if len(exprs) == 0 {
		t.Fatal("no alert expressions found")
	}
	for _, match := range exprs {
		// String comparisons such as job="..." are removed with the matchers.
		assertKnownMetrics(t, known, "alerts.yml", match[1])
	}
}

func TestMetricNamesDetectsUnknownMetric(t *testing.T) {
	got := metricNames(`sum by (le) (rate(made_up_total{job="x"}[5m])) or vector(0)`)
	if len(got) != 1 || got[0] != "made_up_total" {
		t.Fatalf("metricNames = %v", got)
	}
}

func TestLedgerGaugesAreNilSafeAndIgnoreUnknownTip(t *testing.T) {
	var none *Metrics
	none.SetProcessedLedger(1)
	none.SetNetworkLedger(1)

	m := NewMetrics()
	m.SetProcessedLedger(10)
	m.SetNetworkLedger(12)
	m.SetNetworkLedger(0) // an RPC reply without a tip must not reset the gauge
	families, err := m.Registry().Gather()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]float64{"relay_last_processed_ledger": 10, "relay_latest_network_ledger": 12}
	for _, f := range families {
		if expected, ok := want[f.GetName()]; ok {
			if got := f.GetMetric()[0].GetGauge().GetValue(); got != expected {
				t.Errorf("%s = %v, want %v", f.GetName(), got, expected)
			}
			delete(want, f.GetName())
		}
	}
	if len(want) != 0 {
		t.Errorf("gauges not exposed: %v", want)
	}
}
