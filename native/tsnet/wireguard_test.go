package main

import (
	"fmt"
	"testing"

	"github.com/tailscale/wireguard-go/device"
)

// Both values come from the unmodified pinned implementation. Peers from older
// Faro releases must start the handshake with the same chain key and transcript.
func TestWireGuardInitialization(t *testing.T) {
	if got := fmt.Sprintf("%x", device.InitialChainKey); got != "60e26daef327efc02ec335e2a025d2d016eb4206f87277f52d38d1988b78cd36" {
		t.Fatal("initial chain key differs from the upstream protocol vector")
	}
	if got := fmt.Sprintf("%x", device.InitialHash); got != "2211b361081ac566691243db458ad5322d9c6c662293e8b70ee19c65ba079ef3" {
		t.Fatal("initial handshake hash differs from the upstream protocol vector")
	}
}
