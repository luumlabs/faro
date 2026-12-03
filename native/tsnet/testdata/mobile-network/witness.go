package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"time"

	"tailscale.com/envknob"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

// Join only the disposable coordinator. This third, independent peer tests the
// restarted base's TCP port and serves a synthetic health route to the iOS client.
func witness(dir, base string) error {
	ip, err := netip.ParseAddr(base)
	allowed := netip.MustParsePrefix("100.64.0.0/10")
	if err != nil || !allowed.Contains(ip) {
		return fmt.Errorf("invalid test peer")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "network.json"))
	if err != nil {
		return err
	}
	var ports struct{ Control int }
	if err := json.Unmarshal(raw, &ports); err != nil || ports.Control < 1 || ports.Control > 65535 {
		return fmt.Errorf("invalid test coordinator")
	}
	envknob.SetNoLogsNoSupport()
	logtail.Disable()
	scratch, err := os.MkdirTemp(dir, "witness-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	s := &tsnet.Server{Dir: scratch, Hostname: "qa-witness", ControlURL: fmt.Sprintf("http://127.0.0.1:%d", ports.Control), Logf: logger.Discard, UserLogf: logger.Discard}
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	st, err := s.Up(ctx)
	if err != nil {
		return err
	}
	var address netip.Addr
	for _, addr := range st.TailscaleIPs {
		if allowed.Contains(addr) {
			address = addr
			break
		}
	}
	if !address.IsValid() {
		return fmt.Errorf("witness has no private test address")
	}
	listener, err := s.Listen("tcp", ":80")
	if err != nil {
		return err
	}
	httpServer := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" || r.URL.Path != "/api/health" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"name":"Faro","ok":true}`))
		}), ReadHeaderTimeout: 2 * time.Second, IdleTimeout: 2 * time.Second,
	}
	go httpServer.Serve(listener)
	defer httpServer.Close()
	dialCtx, done := context.WithTimeout(context.Background(), 6*time.Second)
	conn, dialErr := s.Dial(dialCtx, "tcp", net.JoinHostPort(ip.String(), "80"))
	done()
	if conn != nil {
		conn.Close()
	}
	if err = json.NewEncoder(os.Stdout).Encode(struct {
		Address string `json:"address"`
		BaseTCP bool   `json:"baseTCP"`
	}{address.String(), dialErr == nil}); err != nil {
		return err
	}
	// The fixture owns the process. A closed stdin or a deadline ends the server.
	closed := make(chan struct{})
	go func() { var b [1]byte; _, _ = os.Stdin.Read(b[:]); close(closed) }()
	select {
	case <-closed:
	case <-time.After(20 * time.Second):
	}
	return nil
}
