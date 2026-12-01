package androidclient

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
)

type Status struct {
	State    string       `json:"state"`
	AuthURL  string       `json:"authURL,omitempty"`
	DNSName  string       `json:"dnsName,omitempty"`
	IPs      []netip.Addr `json:"ips,omitempty"`
	Hostname string       `json:"hostname,omitempty"`
}

type Node struct {
	mu        sync.Mutex
	server    *tsnet.Server
	local     *local.Client
	forwards  map[string]*forward
	directory string
	lastLogin time.Time
}

func (node *Node) Start(directory, hostname, control string) error {
	node.mu.Lock()
	defer node.mu.Unlock()
	if node.server != nil {
		return nil
	}
	if !filepath.IsAbs(directory) || filepath.Base(directory) != "faro-tailnet" {
		return errors.New("invalid private state directory")
	}
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	envknob.SetNoLogsNoSupport()
	logtail.Disable()
	// logpolicy needs an existing private directory even with uploads disabled.
	// An Android app has neither a writable working directory nor a Unix home.
	if err := os.Setenv("TS_LOGS_DIR", directory); err != nil {
		return err
	}
	if err := os.Setenv("XDG_DATA_HOME", filepath.Join(directory, "data")); err != nil {
		return err
	}
	server := &tsnet.Server{Dir: directory, Hostname: hostname, ControlURL: control,
		Logf: func(string, ...any) {}, UserLogf: func(string, ...any) {}}
	if err := server.Start(); err != nil {
		_ = server.Close()
		return err
	}
	lc, err := server.LocalClient()
	if err != nil {
		_ = server.Close()
		return err
	}
	node.server = server
	node.local = lc
	node.directory = directory
	node.forwards = make(map[string]*forward)
	node.lastLogin = time.Time{}
	return nil
}

func (node *Node) Status() (Status, error) {
	node.mu.Lock()
	defer node.mu.Unlock()
	if node.local == nil {
		return Status{State: "stopped"}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	info, err := node.local.StatusWithoutPeers(ctx)
	if err != nil {
		return Status{}, err
	}
	switch info.BackendState {
	case ipn.Running.String():
		s := Status{State: "running", IPs: info.TailscaleIPs}
		if info.Self != nil {
			s.Hostname = info.Self.HostName
			s.DNSName = strings.TrimSuffix(info.Self.DNSName, ".")
		}
		return s, nil
	case ipn.NeedsMachineAuth.String():
		return Status{State: "needsMachineAuth"}, nil
	case ipn.NeedsLogin.String():
		if info.AuthURL != "" {
			return Status{State: "needsLogin", AuthURL: info.AuthURL}, nil
		}
		if time.Since(node.lastLogin) > 10*time.Second {
			node.lastLogin = time.Now()
			_ = node.local.StartLoginInteractive(ctx)
		}
	}
	return Status{State: "starting"}, nil
}

func peerAddress(s *ipnstate.Status, host string) (netip.Addr, error) {
	if s.Self == nil || s.Self.UserID == 0 {
		return netip.Addr{}, errPeer
	}
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	ip, _ := netip.ParseAddr(name)
	var found netip.Addr
	for _, peer := range s.Peer {
		if peer == nil || peer.UserID != s.Self.UserID || (peer.Tags != nil && peer.Tags.Len() != 0) || len(peer.TailscaleIPs) == 0 {
			continue
		}
		matches := name != "" && (strings.EqualFold(name, strings.TrimSuffix(peer.DNSName, ".")) || strings.EqualFold(name, peer.HostName))
		for _, addr := range peer.TailscaleIPs {
			if addr == ip {
				matches = true
			}
		}
		if !matches {
			continue
		}
		if found.IsValid() {
			return netip.Addr{}, errPeer
		}
		found = peer.TailscaleIPs[0]
	}
	if !found.IsValid() {
		return found, errPeer
	}
	return found, nil
}

func (node *Node) Connect(host string, port int, reset bool) (map[string]any, error) {
	node.mu.Lock()
	defer node.mu.Unlock()
	if node.local == nil || port < 1 || port > 65535 || len(host) > 253 || host == "" {
		return nil, errPeer
	}
	key := net.JoinHostPort(host, strconv.Itoa(port))
	if f := node.forwards[key]; f != nil {
		if !reset {
			return f.result(), nil
		}
		f.close()
		delete(node.forwards, key)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	status, err := node.local.Status(ctx)
	if err != nil {
		return nil, err
	}
	if status.BackendState != ipn.Running.String() {
		return nil, errPeer
	}
	addr, err := peerAddress(status, host)
	if err != nil {
		return nil, err
	}
	if len(node.forwards) >= 8 {
		return nil, errors.New("too many mobile forwarders")
	}
	f, err := openForward(net.JoinHostPort(addr.String(), strconv.Itoa(port)), node.server.Dial)
	if err != nil {
		return nil, err
	}
	node.forwards[key] = f
	return f.result(), nil
}

func (node *Node) clearForwarders() {
	for key, f := range node.forwards {
		f.close()
		delete(node.forwards, key)
	}
}

func (node *Node) Wake() {
	node.mu.Lock()
	defer node.mu.Unlock()
	node.clearForwarders()
	if node.local == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for _, action := range []string{"rebind", "restun"} {
		_ = node.local.DebugAction(ctx, action)
	}
}

func (node *Node) Stop(directory string, logout bool) error {
	node.mu.Lock()
	defer node.mu.Unlock()
	if !filepath.IsAbs(directory) || filepath.Base(directory) != "faro-tailnet" || (node.directory != "" && node.directory != directory) {
		return errors.New("invalid private state directory")
	}
	node.clearForwarders()
	if node.local != nil && logout {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		_ = node.local.Logout(ctx)
		cancel()
	}
	if node.server != nil {
		if err := node.server.Close(); err != nil {
			return err
		}
	}
	node.local = nil
	node.server = nil
	node.directory = ""
	if logout {
		return os.RemoveAll(directory)
	}
	return nil
}
