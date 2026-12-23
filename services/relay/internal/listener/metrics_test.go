package listener

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/soroban-anchor-gate/relay/internal/store"
	"github.com/soroban-anchor-gate/relay/internal/telemetry"
)

func TestPollEventsPublishesLedgerHeights(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"events":[],"latestLedger":150}}`))
	}))
	defer server.Close()

	metrics := telemetry.NewMetrics()
	sub := NewEventSubscriber(server.URL, "C", store.NewMemoryStore(100), slog.New(slog.NewTextHandler(io.Discard, nil)))
	sub.SetMetrics(metrics)
	sub.SetPollInterval(time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	_ = sub.PollEvents(ctx, make(chan EventPayload, 1))

	families, err := metrics.Registry().Gather()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]float64{}
	for _, f := range families {
		if g := f.GetMetric()[0].GetGauge(); g != nil {
			got[f.GetName()] = g.GetValue()
		}
	}
	for _, name := range []string{"relay_last_processed_ledger", "relay_latest_network_ledger"} {
		if got[name] != 150 {
			t.Errorf("%s = %v, want 150", name, got[name])
		}
	}
}
