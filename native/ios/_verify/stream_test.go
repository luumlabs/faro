package main

import (
	"context"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"

	"os"
	"syscall"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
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
