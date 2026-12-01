package androidclient

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
)

func TestOnlyAnUnambiguousPeerOfTheOwnerCanBeSelected(t *testing.T) {
	ip := netip.MustParseAddr("100.64.0.2")
	base := &ipnstate.PeerStatus{UserID: 7, HostName: "Faro", DNSName: "faro.home.test.", TailscaleIPs: []netip.Addr{ip}}
	s := &ipnstate.Status{Self: &ipnstate.PeerStatus{UserID: 7}, Peer: map[key.NodePublic]*ipnstate.PeerStatus{key.NewNode().Public(): base}}
	for _, name := range []string{"Faro", "faro.home.test.", ip.String()} {
		if actual, err := peerAddress(s, name); err != nil || actual != ip {
			t.Fatal("did not find paired peer")
		}
	}
	for _, name := range []string{"127.0.0.1", "example.com", "faro.home.test.example.com"} {
		if _, err := peerAddress(s, name); err == nil {
			t.Fatal("accepted external target", name)
		}
	}
	base.UserID = tailcfg.UserID(8)
	if _, err := peerAddress(s, "Faro"); err == nil {
		t.Fatal("accepted a different owner")
	}
	base.UserID = 7
	tags := views.SliceOf([]string{"tag:test"})
	base.Tags = &tags
	if _, err := peerAddress(s, "Faro"); err == nil {
		t.Fatal("accepted tagged infrastructure")
	}
	base.Tags = nil
	s.Peer[key.NewNode().Public()] = base
	if _, err := peerAddress(s, "Faro"); err == nil {
		t.Fatal("ambiguous name")
	}
}

func TestLoopbackSecretAndRotation(t *testing.T) {
	var hits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Query().Has("_ft") {
			t.Error("listener credential reached the upstream")
		}
		if r.URL.Path == "/upgrade" {
			conn, buf, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = buf.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
			_ = buf.Flush()
			_, _ = io.Copy(io.Discard, conn)
			return
		}
		fmt.Fprint(w, r.URL.Query().Get("keep"))
	}))
	defer up.Close()
	host := strings.TrimPrefix(up.URL, "http://")
	f, err := openForward(host, (&net.Dialer{}).DialContext)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.close)
	client := http.Client{Timeout: time.Second}
	base := "http://" + f.listener.Addr().String()
	for _, path := range []string{"/?keep=q", "/?_ft=wrong", "/?_ft=" + f.secret + "&_ft=other"} {
		r, err := client.Get(base + path)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != 403 || hits.Load() != 0 {
			t.Fatal("unverified request was forwarded")
		}
	}
	r, err := client.Get(base + "/?keep=valid&_ft=" + f.secret)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if string(b) != "valid" {
		t.Fatal("query was lost")
	}
	ws, err := net.DialTimeout("tcp", f.listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	fmt.Fprintf(ws, "GET /upgrade?_ft=%s HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n", f.secret)
	reader := bufio.NewReader(ws)
	status, err := http.ReadResponse(reader, nil)
	if err != nil || status.StatusCode != 101 {
		t.Fatal("upgrade failed", err)
	}
	f.close()
	_ = ws.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := reader.ReadByte(); err == nil {
		t.Fatal("rotated websocket remained open")
	} else if e, ok := err.(net.Error); ok && e.Timeout() {
		t.Fatal("upgraded socket did not close")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", base, nil)
	if closed, err := client.Do(req); err == nil {
		closed.Body.Close()
		t.Fatal("rotated listener accepted another connection")
	}
}
