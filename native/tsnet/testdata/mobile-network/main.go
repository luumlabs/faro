// Loopback-only tailnet for the disposable Linux/mobile integration test.
package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http/httptest"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"tailscale.com/derp/derpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func run(dir string) error {
	derp := derpserver.New(key.NewNode(), logger.Discard)
	defer derp.Close()
	relay := httptest.NewTLSServer(derpserver.Handler(derp))
	defer relay.Close()
	relayPort := relay.Listener.Addr().(*net.TCPAddr).Port
	// Both peers belong to the same synthetic owner. Each still registers its own node key.
	control := &testcontrol.Server{
		AllNodesSameUser: true,
		MagicDNSDomain:   "faro-qa.ts.net",
		DNSConfig:        &tailcfg.DNSConfig{Proxied: true},
		Logf:             logger.Discard,
		DERPMap: &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
			1: {RegionID: 1, RegionCode: "qa", Nodes: []*tailcfg.DERPNode{{
				Name: "qa1", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none",
				STUNPort: -1, DERPPort: relayPort, InsecureForTests: true,
			}}},
		}},
	}
	control.HTTPTestServer = httptest.NewServer(control)
	defer control.HTTPTestServer.Close()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(stop)
	ports, err := json.Marshal(map[string]int{
		"control": control.HTTPTestServer.Listener.Addr().(*net.TCPAddr).Port,
		"relay":   relayPort,
	})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "network.tmp"), ports, 0600); err != nil {
		return err
	}
	if err := os.Rename(filepath.Join(dir, "network.tmp"), filepath.Join(dir, "network.json")); err != nil {
		return err
	}
	<-stop
	return nil
}

func main() {
	if len(os.Args) == 4 && os.Args[1] == "witness" {
		if err := witness(os.Args[2], os.Args[3]); err != nil {
			fmt.Fprintln(os.Stderr, "witness failed")
			os.Exit(1)
		}
		return
	}
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: mobile-network TEST_DIRECTORY")
		os.Exit(2)
	}
	if err := run(os.Args[1]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
