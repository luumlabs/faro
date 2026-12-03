package main

import (
	"context"
	"io"
	"net"
	"net/http/httptest"
	"net/netip"
	"reflect"
	"sync"
	"sync/atomic"

	"os"
	"syscall"
	"tailscale.com/derp/derpserver"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/tstun"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
	"tailscale.com/util/eventbus"
	"tailscale.com/util/usermetric"
	"testing"
	"time"
)

// newConn returns the native descriptor through a pointer to a C integer.
func openStream[FD ~int32](open func(*server, net.Conn, *FD) error, peer net.Conn) (FD, error) {
	var fd FD
	err := open(&server{}, peer, &fd)
	return fd, err
}

func TestFaroStreamHalfClose(t *testing.T) {
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	sent := []byte("faro echo")
	for i := 0; i < 128; i++ {
		remote, err := net.DialTCP("tcp4", nil, listener.Addr().(*net.TCPAddr))
		if err != nil {
			t.Fatal(err)
		}
		peer, err := listener.AcceptTCP()
		if err != nil {
			remote.Close()
			t.Fatal(err)
		}
		fd, err := openStream(newConn, remote)
		if err != nil {
			peer.Close()
			remote.Close()
			t.Fatal(err)
		}
		func() {
			defer peer.Close()
			client := os.NewFile(uintptr(fd), "faro-test-client")
			defer client.Close()
			if err := syscall.SetsockoptTimeval(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Sec: 4}); err != nil {
				t.Fatal(err)
			}
			conns.mu.Lock()
			transport := conns.m[fd].r
			conns.mu.Unlock()
			deadline := time.Now().Add(3 * time.Second)
			if err := transport.SetDeadline(deadline); err != nil {
				t.Fatalf("transport must support runtime polling: %v", err)
			}
			if err := peer.SetDeadline(deadline); err != nil {
				t.Fatal(err)
			}
			if _, err := client.Write(sent); err != nil {
				t.Fatal(err)
			}
			if err := syscall.Shutdown(int(fd), syscall.SHUT_WR); err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(peer)
			if err != nil || string(data) != string(sent) {
				t.Fatalf("stream %d: request/EOF incomplete: %q, %v", i, data, err)
			}
			if _, err := peer.Write(data); err != nil {
				t.Fatal(err)
			}
			if err := peer.CloseWrite(); err != nil {
				t.Fatal(err)
			}
			data, err = io.ReadAll(client)
			if err != nil || string(data) != string(sent) {
				t.Fatalf("stream %d: response/EOF incomplete: %q, %v", i, data, err)
			}
		}()
	}
}

// Run against Faro's real wake coordinator. Only peer probes, the WireGuard
// handshake and relay control are simulated here; the iOS framework is not opened.
func TestFaroWakePeerPaths(t *testing.T) {
	base := netip.MustParseAddr("100.64.0.1")
	other := netip.MustParseAddr("100.64.0.2")
	peers := []wakeTarget{{ip: base}, {ip: other}}

	for _, tc := range []struct {
		name      string
		preferred netip.Addr
	}{
		{"known base", base}, {"cold process without known base", netip.Addr{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var resets, warmed atomic.Int32
			otherStarted := make(chan struct{})
			otherStopped := make(chan error, 1)
			ops := wakeOps{
				disco: func(ctx context.Context, peer wakeTarget) bool {
					if peer.ip == other {
						close(otherStarted)
						<-ctx.Done()
						otherStopped <- ctx.Err()
						return false
					}
					<-otherStarted // the unrelated probe is already outstanding
					return true
				},
				reset: func(context.Context) { resets.Add(1) },
				warm: func(ctx context.Context, peer wakeTarget) bool {
					if peer.ip != base {
						t.Errorf("warmed unverified peer %s", peer.ip)
					}
					warmed.Add(1)
					return true
				},
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			recoverWakePaths(ctx, ctx, peers, tc.preferred, true, ops)
			if err := <-otherStopped; tc.preferred.IsValid() && err != context.Canceled {
				t.Fatal("the preferred peer waited for the offline peer's timeout")
			}
			if resets.Load() != 0 || warmed.Load() != 1 {
				t.Fatalf("resets=%d warmed=%d", resets.Load(), warmed.Load())
			}
		})
	}

	t.Run("preferred peer lost but another path answered", func(t *testing.T) {
		var resets, baseAttempts, baseWarms atomic.Int32
		ops := wakeOps{
			disco: func(_ context.Context, peer wakeTarget) bool {
				return peer.ip == other || baseAttempts.Add(1) > 1
			},
			reset: func(context.Context) { resets.Add(1) },
			warm: func(_ context.Context, peer wakeTarget) bool {
				if peer.ip == base {
					baseWarms.Add(1)
				}
				return true
			},
		}
		ctx := context.Background()
		recoverWakePaths(ctx, ctx, peers, base, true, ops)
		if resets.Load() != 0 || baseWarms.Load() != 1 {
			t.Fatalf("reset=%d, warmed base=%d", resets.Load(), baseWarms.Load())
		}
	})

	t.Run("all failed then one global recovery warms base", func(t *testing.T) {
		var resets, warms atomic.Int32
		var probes sync.Map
		ops := wakeOps{
			disco: func(_ context.Context, peer wakeTarget) bool {
				probes.Store(peer.ip, true)
				return resets.Load() == 1 && peer.ip == base
			},
			reset: func(context.Context) {
				if _, ok := probes.Load(base); !ok {
					t.Error("reset before base probe")
				}
				if _, ok := probes.Load(other); !ok {
					t.Error("reset before second probe")
				}
				resets.Add(1)
			},
			warm: func(_ context.Context, peer wakeTarget) bool {
				if peer.ip == base {
					warms.Add(1)
				}
				return true
			},
		}
		ctx := context.Background()
		recoverWakePaths(ctx, ctx, peers, base, true, ops)
		if resets.Load() != 1 || warms.Load() != 1 {
			t.Fatalf("resets=%d warms=%d", resets.Load(), warms.Load())
		}
	})

	t.Run("two simultaneous wakes share one check", func(t *testing.T) {
		node := new(wakeNode)
		var starts, resets atomic.Int32
		started := make(chan struct{})
		release := make(chan struct{})
		ops := wakeOps{
			disco: func(_ context.Context, _ wakeTarget) bool {
				if starts.Add(1) == 1 {
					close(started)
					<-release
					return false
				}
				return true
			},
			reset: func(context.Context) { resets.Add(1) },
			warm:  func(context.Context, wakeTarget) bool { return true },
		}
		done := make(chan struct{})
		go func() { node.recover(context.Background(), peers[:1], base, true, ops); close(done) }()
		<-started
		// A second waiter registers for the still-live first wave and exhausts its own budget. It must neither abort that wave nor start another one.
		waiter, stop := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer stop()
		node.recover(waiter, peers[:1], base, true, ops)
		if waiter.Err() != context.DeadlineExceeded {
			t.Fatal("overlapping wake should wait for the node-wide decision")
		}
		close(release)
		<-done
		node.cancelBackground()
		if resets.Load() != 1 || starts.Load() != 2 {
			t.Fatalf("resets=%d attempts=%d", resets.Load(), starts.Load())
		}
	})

	t.Run("IPv6 destination and bounded historical fanout", func(t *testing.T) {
		pref6 := netip.MustParseAddr("fd7a:115c:a1e0::1")
		status := &ipnstate.Status{Peer: map[key.NodePublic]*ipnstate.PeerStatus{}}
		for i := 1; i <= 20; i++ {
			peer := &ipnstate.PeerStatus{TailscaleIPs: []netip.Addr{netip.AddrFrom4([4]byte{100, 64, 0, byte(i)})}, LastHandshake: time.Unix(int64(i), 0), Online: true}
			if i == 1 {
				peer.TailscaleIPs = append(peer.TailscaleIPs, pref6)
				peer.LastHandshake = time.Time{}
				peer.Online = false
			}
			status.Peer[key.NewNode().Public()] = peer
		}
		targets, complete := wakeCandidates(status, pref6)
		if complete || len(targets) != wakePeerLimit || targets[0].ip != pref6 {
			t.Fatalf("complete=%v count=%d first=%s", complete, len(targets), targets[0].ip)
		}
		if targets[1].handshake != time.Unix(20, 0) {
			t.Error("recent handshakes should be tried before stale peers")
		}
	})

	t.Run("a truncated sample cannot condemn all relays, even with a known base", func(t *testing.T) {
		for _, hint := range []netip.Addr{netip.Addr{}, base} {
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			var resets atomic.Int32
			ops := wakeOps{disco: func(context.Context, wakeTarget) bool { return false }, warm: func(context.Context, wakeTarget) bool { return false }, reset: func(context.Context) { resets.Add(1) }}
			recoverWakePaths(ctx, ctx, peers, hint, false, ops)
			cancel()
			if resets.Load() != 0 {
				t.Fatal("reset from an incomplete sample", hint)
			}
		}
	})
}

// Reconfiguration is performed by the same pinned tsnet implementation that runs on
// iOS. Keep all coordination and relay traffic in a synthetic loopback tailnet.
func TestFaroRefreshControl(t *testing.T) {
	relay := derpserver.New(key.NewNode(), logger.Discard)
	defer relay.Close()
	httpRelay := httptest.NewTLSServer(derpserver.Handler(relay))
	defer httpRelay.Close()
	control := &testcontrol.Server{
		Logf: logger.Discard, AllNodesSameUser: true, MagicDNSDomain: "faro-qa.ts.net",
		DNSConfig: &tailcfg.DNSConfig{Proxied: true},
		DERPMap: &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{1: {
			RegionID: 1, RegionCode: "qa", Nodes: []*tailcfg.DERPNode{{
				Name: "qa1", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none",
				DERPPort: httpRelay.Listener.Addr().(*net.TCPAddr).Port, STUNPort: -1, InsecureForTests: true,
			}},
		}}},
	}
	control.HTTPTestServer = httptest.NewServer(control)
	defer control.HTTPTestServer.Close()

	handle := TsnetNewServer()
	s := getServer(handle)
	s.s.Dir, s.s.Hostname, s.s.ControlURL = t.TempDir(), "recovery-test", control.HTTPTestServer.URL
	s.s.Logf, s.s.UserLogf = logger.Discard, logger.Discard
	if rc := TsnetStart(handle); rc != 0 {
		t.Fatalf("start returned %d", rc)
	}
	defer func() {
		FaroTsnetPrepareForClose(handle)
		if rc := TsnetClose(handle); rc != 0 {
			t.Errorf("prepared close returned %d", rc)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	before, err := s.s.Up(ctx)
	if err != nil {
		t.Fatal(err)
	}
	lc, err := s.s.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	prefs, err := lc.GetPrefs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if rc := FaroTsnetRefreshControl(handle); rc != 0 {
		t.Fatalf("refresh returned %d", rc)
	}
	after, err := s.s.Up(ctx)
	if err != nil {
		t.Fatal(err)
	}
	current, err := lc.GetPrefs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if before.Self.ID != after.Self.ID || before.Self.PublicKey != after.Self.PublicKey ||
		!reflect.DeepEqual(before.TailscaleIPs, after.TailscaleIPs) ||
		prefs.ControlURL != current.ControlURL || prefs.Hostname != current.Hostname ||
		prefs.WantRunning != current.WantRunning || prefs.LoggedOut != current.LoggedOut {
		t.Fatal("refresh changed the paired node or its persisted preferences")
	}
	// The second stage is a full engine renewal, without an enrollment key.
	// Persisted state must lead to the very same authenticated device.
	FaroTsnetPrepareForClose(handle)
	if rc := TsnetClose(handle); rc != 0 {
		t.Fatalf("first node did not close: %d", rc)
	}
	handle = TsnetNewServer()
	renewed := getServer(handle)
	renewed.s.Dir, renewed.s.Hostname, renewed.s.ControlURL = s.s.Dir, s.s.Hostname, s.s.ControlURL
	renewed.s.Logf, renewed.s.UserLogf = logger.Discard, logger.Discard
	if rc := TsnetStart(handle); rc != 0 {
		t.Fatalf("reopen returned %d", rc)
	}
	fresh, err := renewed.s.Up(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if before.Self.ID != fresh.Self.ID || before.Self.PublicKey != fresh.Self.PublicKey ||
		!reflect.DeepEqual(before.TailscaleIPs, fresh.TailscaleIPs) {
		t.Fatal("reopening the engine replaced the paired device")
	}
}

// A suspended WireGuard reader can leave gVisor parked in InjectOutbound.
func TestFaroCloseSilentVirtualReader(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	tun := tstun.Wrap(logger.Discard, tstun.NewFake(), new(usermetric.Registry), bus)
	done := make(chan struct{})
	started := make(chan struct{})
	go func() {
		defer close(done)
		_ = tun.InjectOutbound([]byte("qa1"))
		close(started)
		_ = tun.InjectOutbound([]byte("qa2"))
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("empty tunnel did not accept one datagram")
	}
	select {
	case <-done:
		t.Fatal("writer unexpectedly finished with no reader")
	case <-time.After(50 * time.Millisecond):
	}
	if err := tun.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("virtual writer did not release on shutdown")
	}
}
