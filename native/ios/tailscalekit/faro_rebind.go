// Added to libtailscale (package main of the c-archive) by
// native/ios/build-tailscalekit.sh before it builds TailscaleKit.framework.
//
// iOS suspends the app that embeds this node and may take its sockets while
// it sleeps. On iOS the node never finds out by itself: the check other
// systems make (netmon looking at the clock for a jump) is switched off on
// mobile. Until something tells it, everything dialed through it hangs: Faro
// on the iPhone looked stuck after coming back from the background until it
// was closed and opened again. FaroTsnetWoke lets the app say «I am back»:
// the node binds its sockets again and looks for its paths anew, at once.
//
// After a suspension or network switch (`slept` not 0), three traps in
// magicsock + wireguard-go + gvisor otherwise cause 5.4 s – 7.6 s stalls:
//
//  1. Unconditionally tearing down DERP (`break-derp-conns`) before probing
//     destroys a live DERP relay right when Disco needs DERP to send
//     CallMeMaybe and punch direct UDP, forcing a 300–500 ms TCP+TLS DERP
//     reconnect on every wake. Instead we rebind + restun first, probe
//     PingDisco (240 ms), and break DERP only when Disco fails to answer.
//  2. Go's monotonic clock freezes while iOS suspends the process, so past
//     ~3–5 min away the Mac has expired the WireGuard session while the iPhone
//     still believes `time.Since(keypair.created) < RejectAfterTime`. In
//     wireguard-go, `MarkDevicePeerForHandshake` (`ScheduleHandshakeOnUserSend`)
//     still encrypts the FIRST outbound packet under the dead pre-sleep keypair
//     and only sends HandshakeInitiation in `keepKeyFreshSending()` right
//     behind it. If gvisor's TCP SYN is that first packet, the Mac drops the
//     SYN and gvisor stalls 1 s / 2 s on TCP SYN RTO — or 5 s on RekeyTimeout
//     if the handshake fired before Disco had a working path.
//     Warming the peer inline with `PingTSMP` (a quick initial ping to trigger
//     the handshake on the verified Disco path, followed immediately by a
//     second `PingTSMP` that rides the new session key) finishes the WireGuard
//     rekey BEFORE `FaroTsnetWoke` returns, so `FaroTsnetDialTimeout`'s first
//     TCP SYN succeeds on try 1 in milliseconds.
//  3. `tailscale_dial` uses `context.Background()`, leaving stalled dials
//     alive across retries until they connect late as orphaned sockets (`whois:
//     context canceled` on the Mac). `FaroTsnetDialTimeout` bounds each dial.

package main

// #include <errno.h>
import "C"

import (
	"context"
	"net/netip"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

func pingOK(pr *ipnstate.PingResult, err error) bool {
	return err == nil && pr != nil && pr.Err == ""
}

// warmPeerTSMP sends a TSMP ping after MarkDevicePeerForHandshake: the first
// packet triggers WireGuard's HandshakeInitiation (and already answers when
// the pre-sleep keypair is still valid on the Mac); if the pre-sleep keypair
// expired on the Mac, the follow-up TSMP ping rides the freshly established
// session key as soon as the 1-RTT Noise handshake completes.
func warmPeerTSMP(lc *local.Client, ip netip.Addr) bool {
	budgets := []time.Duration{75 * time.Millisecond, 150 * time.Millisecond, 220 * time.Millisecond}
	for i, d := range budgets {
		if i > 0 {
			time.Sleep(20 * time.Millisecond)
		}
		pctx, cancel := context.WithTimeout(context.Background(), d)
		pr, err := lc.Ping(pctx, ip, tailcfg.PingTSMP)
		cancel()
		if pingOK(pr, err) {
			return true
		}
	}
	return false
}

//export FaroTsnetWoke
func FaroTsnetWoke(sd C.int, slept C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	lc, err := s.s.LocalClient()
	if err != nil {
		return s.recErr(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if slept != 0 {
		if mon, ok := s.s.Sys().NetMon.GetOK(); ok {
			mon.Poll()
		}
	}
	for _, action := range []string{"rebind", "restun"} {
		if err := lc.DebugAction(ctx, action); err != nil {
			return s.recErr(err)
		}
	}
	if slept == 0 {
		return 0
	}
	st, err := lc.Status(ctx)
	if err != nil {
		return s.recErr(err)
	}
	eng, hasEngine := s.s.Sys().Engine.GetOK()
	type target struct {
		nodeKey key.NodePublic
		ip      netip.Addr
	}
	var peers []target
	for k, p := range st.Peer {
		// Only the peers it has talked to: the others have no session to go stale.
		if p.LastHandshake.IsZero() {
			continue
		}
		if len(p.TailscaleIPs) == 0 {
			if hasEngine {
				eng.MarkDevicePeerForHandshake(k)
			}
			continue
		}
		peers = append(peers, target{nodeKey: k, ip: p.TailscaleIPs[0]})
	}
	if len(peers) == 0 {
		return 0
	}

	var resetDERPOnce sync.Once
	resetDeadDERP := func() {
		resetDERPOnce.Do(func() {
			bctx, bcancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer bcancel()
			_ = lc.DebugAction(bctx, "break-derp-conns")
			_ = lc.DebugAction(bctx, "restun")
		})
	}

	inlineDeadline := time.Now().Add(950 * time.Millisecond)
	var wg sync.WaitGroup
	for _, peer := range peers {
		wg.Add(1)
		go func(t target) {
			defer wg.Done()
			// Fast path: keep live DERP intact so Disco over UDP or DERP answers in ~5-50 ms.
			dctx, dcancel := context.WithTimeout(context.Background(), 240*time.Millisecond)
			pr, derr := lc.Ping(dctx, t.ip, tailcfg.PingDisco)
			dcancel()
			discoOK := pingOK(pr, derr)

			// Fallback: if neither direct UDP nor existing DERP answered in 240 ms, the DERP
			// TCP socket is likely half-open after sleep or a network switch — redial DERP now
			// and poll Disco until the fresh relay or woken radio answers.
			if !discoOK {
				resetDeadDERP()
				for time.Now().Before(inlineDeadline) {
					rctx, rcancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
					rpr, rerr := lc.Ping(rctx, t.ip, tailcfg.PingDisco)
					rcancel()
					if pingOK(rpr, rerr) {
						discoOK = true
						break
					}
					time.Sleep(35 * time.Millisecond)
				}
			}

			if discoOK {
				if hasEngine {
					eng.MarkDevicePeerForHandshake(t.nodeKey)
				}
				// Establish and verify the fresh WireGuard keypair inline before connect()
				// returns so gvisor's first TCP SYN is never dropped under an expired key.
				if !warmPeerTSMP(lc, t.ip) {
					go func() {
						pctx, done := context.WithTimeout(context.Background(), 2*time.Second)
						defer done()
						_, _ = lc.Ping(pctx, t.ip, tailcfg.PingTSMP)
					}()
				}
				return
			}

			// Radio still associating past inline budget: finish Disco + WireGuard warm-up
			// in the background before spending WireGuard's 5 s RekeyTimeout.
			go func() {
				bgDeadline := time.Now().Add(2500 * time.Millisecond)
				for time.Now().Before(bgDeadline) {
					rctx, rcancel := context.WithTimeout(context.Background(), 220*time.Millisecond)
					rpr, rerr := lc.Ping(rctx, t.ip, tailcfg.PingDisco)
					rcancel()
					if pingOK(rpr, rerr) {
						break
					}
					time.Sleep(50 * time.Millisecond)
				}
				if hasEngine {
					eng.MarkDevicePeerForHandshake(t.nodeKey)
				}
				warmPeerTSMP(lc, t.ip)
			}()
		}(peer)
	}
	wg.Wait()
	return 0
}

//export FaroTsnetDialTimeout
func FaroTsnetDialTimeout(sd C.int, network, addr *C.char, timeoutMs C.int, connOut *C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	ms := time.Duration(timeoutMs) * time.Millisecond
	if ms <= 0 {
		ms = 4000 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(context.Background(), ms)
	defer cancel()
	netConn, err := s.s.Dial(ctx, C.GoString(network), C.GoString(addr))
	if err != nil {
		return s.recErr(err)
	}
	s.started = true
	if err := newConn(s, netConn, connOut); err != nil {
		_ = netConn.Close()
		return s.recErr(err)
	}
	return 0
}

//export FaroTsnetPoll
func FaroTsnetPoll(sd C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	sys := s.s.Sys()
	if sys == nil {
		return 0
	}
	if mon, ok := sys.NetMon.GetOK(); ok {
		mon.Poll()
	}
	return 0
}
