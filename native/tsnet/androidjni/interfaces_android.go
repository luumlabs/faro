package main

import (
	"net"
	"sync/atomic"

	"tailscale.com/net/netmon"
)

// Android exposes interface addresses to apps through its SDK. The Go netlink enumeration is restricted.
type phoneInterface struct {
	Name      string   `json:"name"`
	Index     int      `json:"index"`
	MTU       int      `json:"mtu"`
	Up        bool     `json:"up"`
	Loopback  bool     `json:"loopback"`
	Multicast bool     `json:"multicast"`
	Addresses []string `json:"addresses"`
}

var currentInterfaces atomic.Value

func init() {
	currentInterfaces.Store([]netmon.Interface{})
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) { return currentInterfaces.Load().([]netmon.Interface), nil })
}

func updateInterfaces(raw []phoneInterface, defaultRoute string) {
	list := make([]netmon.Interface, 0, len(raw))
	for _, item := range raw {
		if item.Name == "" || item.Index < 1 {
			continue
		}
		iface := &net.Interface{Name: item.Name, Index: item.Index, MTU: item.MTU}
		if item.Up {
			iface.Flags |= net.FlagUp | net.FlagRunning
		}
		if item.Loopback {
			iface.Flags |= net.FlagLoopback
		}
		if item.Multicast {
			iface.Flags |= net.FlagMulticast
		}
		entry := netmon.Interface{Interface: iface, AltAddrs: []net.Addr{}}
		for _, cidr := range item.Addresses {
			address, prefix, err := net.ParseCIDR(cidr)
			if err == nil {
				prefix.IP = address
				entry.AltAddrs = append(entry.AltAddrs, prefix)
			}
		}
		list = append(list, entry)
	}
	currentInterfaces.Store(list)
	netmon.UpdateLastKnownDefaultRouteInterface(defaultRoute)
}
