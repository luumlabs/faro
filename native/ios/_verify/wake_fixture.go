//go:build faro_simulator_qa

package main

// #include <stdlib.h>
import "C"

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"time"

	"tailscale.com/tailcfg"
)

func fixtureNode() *server {
	var node *server
	servers.mu.Lock()
	for _, candidate := range servers.m {
		u, e := url.Parse(candidate.s.ControlURL)
		if e == nil && u.Scheme == "http" && u.Hostname() == "127.0.0.1" && candidate.s.Hostname == "faro-mobile-qa" {
			node = candidate
			break
		}
	}
	servers.mu.Unlock()
	return node
}

// Kept inside the disposable test process. XCTest receives only a pass/fail bit.
var interruptedFixture struct {
	sync.Mutex
	node      *server
	id        string
	publicKey string
	address   netip.Addr
}

func fixtureIdentity(s *server) (string, string, netip.Addr) {
	ctx, done := context.WithTimeout(context.Background(), time.Second)
	defer done()
	lc, err := s.s.LocalClient()
	if err != nil {
		return "", "", netip.Addr{}
	}
	st, err := lc.StatusWithoutPeers(ctx)
	if err != nil || st.Self == nil || len(st.TailscaleIPs) == 0 {
		return "", "", netip.Addr{}
	}
	return string(st.Self.ID), st.Self.PublicKey.String(), st.TailscaleIPs[0]
}

// Disconnect the actual virtual packet interface of this QA node. The control
// session, registration, application server and physical network stay available.
//
//export FaroTsnetFixtureInterrupt
func FaroTsnetFixtureInterrupt() C.int {
	s := fixtureNode()
	if s == nil {
		return 0
	}
	id, pk, address := fixtureIdentity(s)
	if id == "" || !address.IsValid() {
		return 0
	}
	tun, ok := s.s.Sys().Tun.GetOK()
	if !ok {
		return 0
	}
	interruptedFixture.Lock()
	interruptedFixture.node, interruptedFixture.id, interruptedFixture.publicKey, interruptedFixture.address = s, id, pk, address
	interruptedFixture.Unlock()
	if err := tun.Close(); err != nil {
		return 0
	}
	return 1
}

//export FaroTsnetFixtureRestored
func FaroTsnetFixtureRestored() C.int {
	s := fixtureNode()
	if s == nil {
		return 0
	}
	id, pk, address := fixtureIdentity(s)
	interruptedFixture.Lock()
	defer interruptedFixture.Unlock()
	if interruptedFixture.node != nil && s != interruptedFixture.node && id == interruptedFixture.id &&
		pk == interruptedFixture.publicKey && address == interruptedFixture.address {
		return 1
	}
	return 0
}

// XCTest can inspect only its disposable coordinator and an existing private peer.
// This symbol is excluded from iPhone/iPad device builds and has no WebView bridge.
//
//export FaroTsnetFixtureMetrics
func FaroTsnetFixtureMetrics(address *C.char) *C.char {
	out := map[string]any{}
	ip, err := netip.ParseAddr(C.GoString(address))
	if err != nil || !netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
		return nil
	}
	node := fixtureNode()
	if node == nil {
		return nil
	}
	lc, err := node.s.LocalClient()
	if err != nil {
		return nil
	}
	ctx, done := context.WithTimeout(context.Background(), 3200*time.Millisecond)
	defer done()
	st, err := lc.Status(ctx)
	if err != nil {
		return nil
	}
	for _, p := range st.Peer {
		for _, a := range p.TailscaleIPs {
			if a == ip {
				out["inMap"], out["inEngine"], out["inMagicSock"], out["peerOnline"] = p.InNetworkMap, p.InEngine, p.InMagicSock, p.Online
				break
			}
		}
	}
	if _, ok := out["inMap"]; !ok {
		return nil
	}
	d, ok := node.s.Sys().Dialer.GetOK()
	if !ok || d.UseNetstackForIP == nil || d.NetstackDialTCP == nil {
		return nil
	}
	out["usesNetstack"] = d.UseNetstackForIP(ip)
	var wg sync.WaitGroup
	var disco, tsmp, nativeTCP bool
	ping := func(kind tailcfg.PingType) bool {
		p, e := lc.Ping(ctx, ip, kind)
		return pingOK(p, e)
	}
	wg.Add(3)
	go func() { defer wg.Done(); disco = ping(tailcfg.PingDisco) }()
	go func() { defer wg.Done(); tsmp = ping(tailcfg.PingTSMP) }()
	go func() {
		defer wg.Done()
		var c net.Conn
		c, err := d.NetstackDialTCP(ctx, netip.AddrPortFrom(ip, 80))
		if err == nil {
			nativeTCP = true
			c.Close()
		}
	}()
	// Retain only counts of known frames in the local network stack. Addresses,
	// payloads, argument values, goroutine IDs and raw traces never leave this scope.
	time.Sleep(350 * time.Millisecond)
	buf := make([]byte, 1024*1024)
	dump := string(buf[:runtime.Stack(buf, true)])
	waits := map[string]int{}
	for _, key := range []string{"gonet.DialTCPWithBind", "(*Impl).injectToWireGuard", "(*Wrapper).injectOutbound", "(*Wrapper).sendVectorOutbound", "(*Impl).injectInbound", "(*Impl).injectOutbound", "(*Impl).Close", "(*channelEndpoint).ReadContext", "(*endpoint).Read", "(*endpoint).Write", "(*Dispatcher).Start", "(*LocalBackend).Shutdown", "(*Conn).Rebind", "(*Server).awaitRunning", "(*Device).RoutineTUNEventReader", "(*Device).RoutineReadFromTUN", "(*Device).RoutineSequentialReceiver", "(*tunWrapper).Read", "(*Wrapper).Read", "(*Wrapper).Write", "(*NIC).WritePacket"} {
		if n := strings.Count(dump, key); n > 0 {
			waits[key] = n
		}
	}
	wg.Wait()
	out["disco"], out["tsmp"], out["directTCP"], out["waits"] = disco, tsmp, nativeTCP, waits
	raw, _ := json.Marshal(out)
	return C.CString(string(raw))
}
